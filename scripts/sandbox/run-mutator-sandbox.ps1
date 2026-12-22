<#
  ミューテーションテスト（@mizchi/mutator）を Windows Sandbox の中で実行する（ホスト側）。

  - ホストの node / Git / リポジトリは読み取り専用で Sandbox へ見せ、Sandbox 内のコピーで実行する。
  - Sandbox はネットワーク・クリップボード・プリンタ等を無効にし、終了時に破棄される。
  - ホストへ書き戻すのは .sandbox/io/（ログ・レポート・mutator キャッシュ・結果）だけ。
  - mutator キャッシュは実行中も定期的に書き戻すため、途中で止めても次回は続きから再開する。
  - プロジェクト固有の設定は、このスクリプトと同じフォルダの mutation-sandbox.json に置く。

  使い方（npm スクリプト test:mutation から呼ぶ想定）:
    npm run test:mutation                              # 全パートを defaultMutatorArgs（既定 --since HEAD）で実行
    npm run test:mutation -- --part <名前>             # パート単位で全変異
    npm run test:mutation -- --part <A> --part <B>     # 複数パートを1回の Sandbox 起動で順に実行
    npm run test:mutation -- --part all                # 全パートを順に実行
    npm run test:mutation -- --part <名前> --since main  # パート内の差分だけ
    npm run test:mutation -- --list-parts              # パートの一覧
    npm run test:mutation -- --prepare-only            # 準備（tar・request.json・.wsb）だけ行い、Sandbox は起動しない
  --part / --list-parts / --prepare-only 以外の引数はそのまま mutator へ渡す（範囲は --part で決めるため --include は使えない）。

  環境変数:
    MUTATION_SANDBOX_KEEP_OPEN=1      実行後に Sandbox を閉じない（調査用）
    MUTATION_SANDBOX_TIMEOUT_MIN=<n>  完了を待つ上限（分）。超えたら Sandbox を終了する（キャッシュは残る）
    MUTATION_SANDBOX_MEMORY_MB=<n>    Sandbox のメモリ（MB）
    MUTATION_SANDBOX_REFRESH_NM=1     node_modules の tar を必ず作り直す

  終了コード: mutator の終了コード（0 / 1 / 2 / 4。複数パートでは最大値）。
             Sandbox を開始できない・途中で閉じられた・タイムアウトは 10 以上。
#>
# 引数は mutator の --since 等をそのまま受けるため param ブロックを置かず $args で受け取る。
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$SandboxExe = Join-Path $env:SystemRoot 'System32\WindowsSandbox.exe'
$SandboxProcessNames = @('WindowsSandbox', 'WindowsSandboxClient', 'WindowsSandboxRemoteSession', 'WindowsSandboxServer')
# Sandbox 内での配置（.wsb の MappedFolder と sandbox-entry.ps1 の既定値が対応する）。
$SandboxRoot = 'C:\sbx'

function Write-Step([string]$Message) { Write-Host "[sandbox] $Message" }

function Get-SandboxProcess {
  Get-Process -Name $SandboxProcessNames -ErrorAction SilentlyContinue
}

function Exit-WithError([int]$Code, [string]$Message) {
  Write-Host "[sandbox] エラー: $Message" -ForegroundColor Red
  exit $Code
}

function Get-Setting($Config, [string]$Name, $Default) {
  if ($Config.PSObject.Properties.Name -contains $Name -and $null -ne $Config.$Name) { return $Config.$Name }
  return $Default
}

# --- リポジトリと設定 -------------------------------------------------------
# PowerShell 5.1 は Stop 指定下で native の stderr を例外にするため、失敗は catch で受ける。
try { $RepoRoot = (& git -C $PSScriptRoot rev-parse --show-toplevel 2>$null) } catch { $RepoRoot = $null }
if ($LASTEXITCODE -ne 0 -or -not $RepoRoot) { Exit-WithError 12 "Git リポジトリの中に置いてください: $PSScriptRoot" }
$RepoRoot = (Resolve-Path $RepoRoot.Trim()).Path
$ScriptRel = $PSScriptRoot.Substring($RepoRoot.Length).TrimStart('\', '/')
$StateDir = Join-Path $RepoRoot '.sandbox'
$IoDir = Join-Path $StateDir 'io'
$WsbPath = Join-Path $StateDir 'mutator.wsb'
$ConfigFile = Join-Path $PSScriptRoot 'mutation-sandbox.json'
if (-not (Test-Path $ConfigFile)) { Exit-WithError 12 "設定ファイルがありません: $ConfigFile" }
$Config = Get-Content $ConfigFile -Raw -Encoding UTF8 | ConvertFrom-Json

$TimeoutMin = if ($env:MUTATION_SANDBOX_TIMEOUT_MIN) { [int]$env:MUTATION_SANDBOX_TIMEOUT_MIN } else { [int](Get-Setting $Config 'timeoutMin' 720) }
$MemoryMb = if ($env:MUTATION_SANDBOX_MEMORY_MB) { [int]$env:MUTATION_SANDBOX_MEMORY_MB } else { [int](Get-Setting $Config 'memoryMB' 16384) }
$MutatorCli = [string](Get-Setting $Config 'mutatorCli' 'node_modules/@mizchi/mutator/dist/cli.js')

# --- 引数の解釈（--part / --list-parts だけをここで扱い、残りは mutator へ） ---
$partsDefinition = $Config.parts
$partNames = @($partsDefinition.PSObject.Properties.Name)
if ($partNames.Count -eq 0) { Exit-WithError 12 "$ConfigFile に parts がありません。" }
$selected = New-Object System.Collections.Generic.List[string]
$mutatorArgs = New-Object System.Collections.Generic.List[string]
$listParts = $false
$prepareOnly = $false
$rawArgs = @($args | ForEach-Object { [string]$_ })
for ($i = 0; $i -lt $rawArgs.Count; $i++) {
  $arg = $rawArgs[$i]
  if ($arg -eq '--list-parts') { $listParts = $true; continue }
  if ($arg -eq '--prepare-only') { $prepareOnly = $true; continue }
  if ($arg -eq '--part') {
    if ($i + 1 -ge $rawArgs.Count) { Exit-WithError 1 '--part の後ろにパート名がありません。' }
    $i++
    $selected.Add($rawArgs[$i])
    continue
  }
  if ($arg.StartsWith('--part=')) { $selected.Add($arg.Substring(7)); continue }
  $mutatorArgs.Add($arg)
}

if ($listParts) {
  foreach ($name in $partNames) {
    $part = $partsDefinition.$name
    $tsconfig = [string](Get-Setting $part 'tsconfig' '')
    Write-Host ("{0,-16} {1}  ({2})" -f $name, (@($part.include) -join ', '), $(if ($tsconfig) { $tsconfig } else { 'tsconfig 指定なし' }))
  }
  exit 0
}

# パートごとに型チェックの tsconfig を変えられるよう、--part を省いた場合も全パートを順に実行する。
# mutator 引数も省いた場合は defaultMutatorArgs（既定 --since HEAD）を使う。
if ($mutatorArgs | Where-Object { $_ -eq '--include' -or $_.StartsWith('--include=') }) {
  Exit-WithError 1 "--include は使えません。範囲は --part（$ConfigFile の parts）で指定してください。"
}
if ($selected.Count -eq 0) {
  $selected.Add('all')
  if ($mutatorArgs.Count -eq 0) {
    foreach ($a in @(Get-Setting $Config 'defaultMutatorArgs' @('--since', 'HEAD'))) { $mutatorArgs.Add([string]$a) }
  }
}
$names = if ($selected -contains 'all') { $partNames } else { @($selected | Select-Object -Unique) }
$parts = @()
foreach ($name in $names) {
  if ($partNames -notcontains $name) {
    Exit-WithError 1 "不明なパートです: $name（一覧は --list-parts、定義は $ConfigFile）"
  }
  $part = $partsDefinition.$name
  $parts += [ordered]@{ name = $name; include = @($part.include); tsconfig = [string](Get-Setting $part 'tsconfig' '') }
}

# --- 前提の確認 ------------------------------------------------------------
if (-not $prepareOnly -and -not (Test-Path $SandboxExe)) {
  Exit-WithError 10 ("Windows Sandbox が有効ではありません。管理者 PowerShell で " +
    "'Enable-WindowsOptionalFeature -Online -FeatureName Containers-DisposableClientVM -All' を実行し、再起動してください。")
}
if (-not $prepareOnly -and (Get-SandboxProcess)) {
  Exit-WithError 11 'Windows Sandbox がすでに起動しています（同時に1つしか起動できません）。閉じてから再実行してください。'
}

# nodist / nvm などのシムではなく、実体の node.exe があるフォルダを見せる。
$NodeExe = (& node -p 'process.execPath').Trim()
if (-not (Test-Path $NodeExe)) { Exit-WithError 12 "node の実体が見つかりません: $NodeExe" }
$NodeDir = Split-Path $NodeExe -Parent

$GitCmd = (Get-Command git -ErrorAction Stop).Source
$GitRoot = Split-Path (Split-Path $GitCmd -Parent) -Parent
if (-not (Test-Path (Join-Path $GitRoot 'cmd\git.exe'))) {
  Exit-WithError 12 "Git for Windows のインストール先を特定できません: $GitCmd"
}
if (-not (Test-Path (Join-Path $RepoRoot $MutatorCli))) {
  Exit-WithError 12 "mutator が見つかりません: $MutatorCli（先に npm install を実行してください）"
}

# --- node_modules の持ち込み用 tar（共有フォルダ越しの小ファイル大量コピーは遅いため） ---
# インストール結果（node_modules/.package-lock.json。無ければロックファイル）が変わったときだけ作り直す。
$NmDir = Join-Path $StateDir 'node_modules'
$NmTar = Join-Path $NmDir 'node_modules.tar'
$NmKeyFile = Join-Path $NmDir 'key.txt'
$keySources = @('node_modules\.package-lock.json', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'package.json') |
  ForEach-Object { Join-Path $RepoRoot $_ } | Where-Object { Test-Path $_ }
$nmKey = (@($keySources | ForEach-Object { (Get-FileHash $_ -Algorithm SHA256).Hash }) + @(Get-Setting $Config 'nodeModulesExclude' @())) -join ';'
$nmFresh = (Test-Path $NmTar) -and (Test-Path $NmKeyFile) -and ((Get-Content $NmKeyFile -Raw).Trim() -eq $nmKey)
if ($env:MUTATION_SANDBOX_REFRESH_NM -eq '1' -or -not $nmFresh) {
  Write-Step 'node_modules の tar を作成しています（依存関係が変わったときだけ）...'
  New-Item -ItemType Directory -Force $NmDir | Out-Null
  $partialTar = "$NmTar.partial"
  Remove-Item $partialTar, $NmKeyFile -Force -ErrorAction SilentlyContinue
  $tarArgs = @('-cf', $partialTar, '-C', $RepoRoot)
  foreach ($pattern in @(Get-Setting $Config 'nodeModulesExclude' @())) { $tarArgs += @('--exclude', [string]$pattern) }
  $tarArgs += 'node_modules'
  & "$env:SystemRoot\System32\tar.exe" @tarArgs
  if ($LASTEXITCODE -ne 0) { Exit-WithError 12 "node_modules の tar の作成に失敗しました（exit $LASTEXITCODE）" }
  Move-Item $partialTar $NmTar -Force
  Set-Content $NmKeyFile $nmKey -Encoding ascii
} else {
  Write-Step 'node_modules の tar は前回のものを使います。'
}

# --- 受け渡しフォルダの準備（mutator キャッシュだけは前回分を残す） --------
New-Item -ItemType Directory -Force $IoDir | Out-Null
Get-ChildItem $IoDir -Force | Where-Object { $_.Name -ne 'mutator-cache' } |
  Remove-Item -Recurse -Force -Confirm:$false

$request = [ordered]@{
  mutatorArgs      = @($mutatorArgs)
  parts            = @($parts)
  mutatorCli       = $MutatorCli
  copyExcludeDirs  = @(Get-Setting $Config 'copyExcludeDirs' @())
  isolatedGitConfig = @(Get-Setting $Config 'isolatedGitConfig' @())
  testEnv          = (Get-Setting $Config 'testEnv' ([pscustomobject]@{ CI = '1' }))
  syncIntervalSec  = [int](Get-Setting $Config 'syncIntervalSec' 60)
  keepOpen         = ($env:MUTATION_SANDBOX_KEEP_OPEN -eq '1')
  hostNode         = $NodeExe
  requestedAt      = (Get-Date).ToString('o')
}
[IO.File]::WriteAllText((Join-Path $IoDir 'request.json'), ($request | ConvertTo-Json -Depth 6), (New-Object Text.UTF8Encoding $false))

# --- .wsb の生成 ------------------------------------------------------------
function ConvertTo-XmlText([string]$Text) { [Security.SecurityElement]::Escape($Text) }
function New-MappedFolder([string]$HostPath, [string]$SandboxPath, [bool]$ReadOnly) {
  @"
    <MappedFolder>
      <HostFolder>$(ConvertTo-XmlText $HostPath)</HostFolder>
      <SandboxFolder>$(ConvertTo-XmlText $SandboxPath)</SandboxFolder>
      <ReadOnly>$($ReadOnly.ToString().ToLower())</ReadOnly>
    </MappedFolder>
"@
}

$entryInSandbox = Join-Path (Join-Path "$SandboxRoot\src" $ScriptRel) 'sandbox-entry.ps1'
$wsb = @"
<Configuration>
  <Networking>Disable</Networking>
  <vGPU>Disable</vGPU>
  <ClipboardRedirection>Disable</ClipboardRedirection>
  <PrinterRedirection>Disable</PrinterRedirection>
  <AudioInput>Disable</AudioInput>
  <VideoInput>Disable</VideoInput>
  <MemoryInMB>$MemoryMb</MemoryInMB>
  <MappedFolders>
$(New-MappedFolder $RepoRoot "$SandboxRoot\src" $true)
$(New-MappedFolder $NodeDir "$SandboxRoot\node" $true)
$(New-MappedFolder $GitRoot "$SandboxRoot\git" $true)
$(New-MappedFolder $IoDir "$SandboxRoot\io" $false)
  </MappedFolders>
  <LogonCommand>
    <Command>powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$(ConvertTo-XmlText $entryInSandbox)"</Command>
  </LogonCommand>
</Configuration>
"@
[IO.File]::WriteAllText($WsbPath, $wsb, (New-Object Text.UTF8Encoding $false))

if ($prepareOnly) {
  Write-Step "準備だけ行いました: $IoDir\request.json / $WsbPath"
  exit 0
}

# --- 起動と完了待ち ---------------------------------------------------------
Write-Step "リポジトリ: $RepoRoot"
Write-Step "node: $NodeDir / Git: $GitRoot（いずれも読み取り専用）"
Write-Step "パート: $(($parts | ForEach-Object { $_.name }) -join ', ')"
Write-Step "mutator 引数: $(if ($mutatorArgs.Count) { $mutatorArgs -join ' ' } else { '（なし）' })"
Write-Step 'Windows Sandbox を起動します（ネットワーク無効）...'
Start-Process -FilePath $SandboxExe -ArgumentList "`"$WsbPath`""

$resultPath = Join-Path $IoDir 'result.json'
$logPath = Join-Path $IoDir 'mutator.out.log'
$deadline = (Get-Date).AddMinutes($TimeoutMin)
$startupDeadline = (Get-Date).AddMinutes(5)
$seenSandbox = $false
$printedLines = 0

function Show-NewLog {
  if (-not (Test-Path $logPath)) { return }
  $lines = @(Get-Content $logPath -Encoding UTF8 -ErrorAction SilentlyContinue)
  if ($lines.Count -gt $script:printedLines) {
    $lines[$script:printedLines..($lines.Count - 1)] | ForEach-Object { Write-Host $_ }
    $script:printedLines = $lines.Count
  }
}

while ($true) {
  Start-Sleep -Seconds 5
  Show-NewLog
  if (Test-Path $resultPath) { break }

  $running = [bool](Get-SandboxProcess)
  if ($running) { $seenSandbox = $true }
  if ($seenSandbox -and -not $running -and -not (Test-Path $resultPath)) {
    Exit-WithError 13 "完了前に Sandbox が閉じられました。キャッシュは直前の同期まで残っています。ログ: $IoDir"
  }
  if (-not $seenSandbox -and (Get-Date) -gt $startupDeadline) {
    Exit-WithError 14 'Windows Sandbox が起動しませんでした。'
  }
  if ((Get-Date) -gt $deadline) {
    Write-Step "$TimeoutMin 分を超えたため、Sandbox を終了します。"
    Get-SandboxProcess | Stop-Process -Force -Confirm:$false
    Exit-WithError 15 "タイムアウトしました。キャッシュは直前の同期まで残っています。ログ: $IoDir"
  }
}
Show-NewLog

# Sandbox は結果を書いた後に自分で shutdown する。閉じ終わるまで待ち、続けて再実行できるようにする。
# 閉じ終わるまでの時間はばらつく（実測で数十秒〜約 5 分）。
if ($env:MUTATION_SANDBOX_KEEP_OPEN -ne '1') {
  $closeDeadline = (Get-Date).AddMinutes(6)
  while ((Get-SandboxProcess) -and (Get-Date) -lt $closeDeadline) { Start-Sleep -Seconds 2 }
  if (Get-SandboxProcess) { Write-Step 'Sandbox がまだ閉じていません。閉じたことを確認してから再実行してください。' }
}

$result = Get-Content $resultPath -Raw -Encoding UTF8 | ConvertFrom-Json
foreach ($part in @($result.parts)) {
  Write-Step ("{0,-16} exit {1}  {2} 分" -f $part.name, $part.exitCode, [Math]::Round($part.durationSec / 60, 1))
}
Write-Step "mutator 終了コード: $($result.exitCode)"
if ($result.error) { Write-Step "Sandbox 内のエラー: $($result.error)" }
Write-Step "ログとレポート: $IoDir （mutator.out.log / mutator.err.log / report\<パート>\mutation.json）"
exit [int]$result.exitCode
