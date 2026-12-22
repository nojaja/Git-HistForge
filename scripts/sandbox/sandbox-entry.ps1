<#
  Windows Sandbox の中で実行される入口スクリプト（run-mutator-sandbox.ps1 が生成する .wsb の LogonCommand）。

  C:\sbx\src  リポジトリ（読み取り専用）       C:\sbx\node  node（読み取り専用）
  C:\sbx\git  Git for Windows（読み取り専用）  C:\sbx\io    ホストとの受け渡し（書き込み可）
  C:\sbx\work Sandbox 内だけの作業領域（Sandbox 終了時に破棄）

  - io\request.json のパートを順に実行する（パートごとに --include と --typecheck-tsconfig を付ける）。
  - mutator キャッシュ（.mutator/）は、開始時に io から復元し、実行中は定期的に・各パートの後に io へ同期する。
  - どの段階で失敗しても io\result.json を書き、Sandbox を終了する（keepOpen 指定時を除く）。
  - プロジェクト固有の値はすべて request.json（元は mutation-sandbox.json）から受け取る。
#>
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

# MUTATION_SANDBOX_ROOT はホスト上での動作確認用（既定は Sandbox 内の C:\sbx）。
$Root = if ($env:MUTATION_SANDBOX_ROOT) { $env:MUTATION_SANDBOX_ROOT } else { 'C:\sbx' }
$Src = Join-Path $Root 'src'
$Io = Join-Path $Root 'io'
$Work = Join-Path $Root 'work'
$Repo = Join-Path $Work 'repo'
$NodeExe = Join-Path $Root 'node\node.exe'
$GitExe = Join-Path $Root 'git\cmd\git.exe'
$OutLog = Join-Path $Io 'mutator.out.log'
$ErrLog = Join-Path $Io 'mutator.err.log'
$EntryLog = Join-Path $Io 'sandbox-entry.log'
$CacheDir = Join-Path $Io 'mutator-cache'
$MutatorDir = Join-Path $Repo '.mutator'
$SyncScript = Join-Path $PSScriptRoot 'sync-mutator-cache.mjs'
# Windows Sandbox の利用者。これ以外の環境では決して shutdown しない。
$InSandbox = ($env:USERNAME -eq 'WDAGUtilityAccount')
$Utf8 = New-Object Text.UTF8Encoding $false

function Write-EntryLog([string]$Message) {
  $line = "[sandbox-entry $(Get-Date -Format HH:mm:ss)] $Message"
  [IO.File]::AppendAllText($EntryLog, "$line`r`n", $Utf8)
  return $line
}

# ホストは mutator.out.log を逐次表示するので、進行状況も同じファイルに出す。
# mutator の実行中は cmd がこのファイルを開いているため、パートの合間にだけ呼ぶ。
function Write-Log([string]$Message) {
  $line = Write-EntryLog $Message
  [IO.File]::AppendAllText($OutLog, "$line`r`n", $Utf8)
}

function Format-Argument([string]$Value) {
  if ($Value -match '[\s"]') { return '"' + ($Value -replace '"', '\"') + '"' }
  return $Value
}

# PowerShell 5.1 は native 引数の引用符を正しく渡さず、stderr を例外にするため、cmd 経由で起動する。
function Start-Cmd([string]$CommandLine, [switch]$Wait) {
  $arguments = "/d /s /c `"$CommandLine`""
  Start-Process -FilePath "$env:SystemRoot\System32\cmd.exe" -ArgumentList $arguments `
    -WorkingDirectory $Repo -NoNewWindow -PassThru -Wait:$Wait
}

function Invoke-Robocopy([string]$From, [string]$To, [string[]]$Extra = @()) {
  & robocopy.exe $From $To /MIR /XJ /NFL /NDL /NJH /NJS /NP /R:1 /W:1 @Extra | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "robocopy が失敗しました（exit $LASTEXITCODE）: $From -> $To" }
}

# .mutator を io へ写す。失敗しても実行は続ける（次回の同期で写す）。
function Sync-Cache {
  if (-not (Test-Path $MutatorDir)) { return }
  try {
    $line = "`"$NodeExe`" --disable-warning=ExperimentalWarning `"$SyncScript`" `"$MutatorDir`" `"$CacheDir`" >> `"$EntryLog`" 2>&1"
    $sync = Start-Cmd $line -Wait
    if ($sync.ExitCode -ne 0) { [void](Write-EntryLog "キャッシュ同期で一部失敗しました（exit $($sync.ExitCode)）") }
    if (Test-Path (Join-Path $MutatorDir 'report')) {
      Invoke-Robocopy (Join-Path $MutatorDir 'report') (Join-Path $Io 'report')
    }
  } catch {
    [void](Write-EntryLog "キャッシュ同期に失敗しました: $($_.Exception.Message)")
  }
}

function Test-HasOption([string[]]$Arguments, [string]$Option) {
  [bool]($Arguments | Where-Object { $_ -eq $Option -or $_.StartsWith("$Option=") })
}

function Invoke-Part([string]$Name, [string[]]$Include, [string]$Tsconfig, [string[]]$BaseArgs, [string]$Cli, [int]$SyncIntervalSec) {
  $partArgs = @($BaseArgs)
  foreach ($glob in $Include) { $partArgs += @('--include', $glob) }
  if ($Tsconfig -and -not (Test-HasOption $BaseArgs '--typecheck-tsconfig')) {
    $partArgs += @('--typecheck-tsconfig', $Tsconfig)
  }
  if (-not (Test-HasOption $BaseArgs '--report-dir')) {
    $partArgs += @('--report-dir', ".mutator/report/$Name")
  }
  $argLine = (@($Cli) + $partArgs | ForEach-Object { Format-Argument $_ }) -join ' '
  Write-Log "[$Name] mutator を実行します: $($partArgs -join ' ')"
  $started = Get-Date
  $process = Start-Cmd "`"$NodeExe`" $argLine >> `"$OutLog`" 2>> `"$ErrLog`""
  # -Wait なしの Start-Process は、ハンドルを先に取得しておかないと ExitCode が空になる。
  $null = $process.Handle
  $nextSync = (Get-Date).AddSeconds($SyncIntervalSec)
  while (-not $process.HasExited) {
    Start-Sleep -Seconds 5
    if ((Get-Date) -ge $nextSync) {
      Sync-Cache
      $nextSync = (Get-Date).AddSeconds($SyncIntervalSec)
    }
  }
  $process.WaitForExit()
  $code = $process.ExitCode
  Sync-Cache
  $duration = [int]((Get-Date) - $started).TotalSeconds
  Write-Log "[$Name] mutator が終了しました（exit $code、$duration 秒）"
  return [ordered]@{ name = $Name; exitCode = $code; durationSec = $duration }
}

$exitCode = 20
$errorText = $null
$keepOpen = $false
$partResults = @()
$startedAt = (Get-Date).ToString('o')

try {
  $request = Get-Content (Join-Path $Io 'request.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  $keepOpen = [bool]$request.keepOpen
  $mutatorArgs = @($request.mutatorArgs | ForEach-Object { [string]$_ })
  $parts = @($request.parts | Where-Object { $_ })
  $cli = Join-Path $Repo ([string]$request.mutatorCli)
  $syncIntervalSec = [Math]::Max(10, [int]$request.syncIntervalSec)

  # --- 実行環境: 持ち込んだ node / Git だけを使い、Git の外部設定は読ませない ---
  New-Item -ItemType Directory -Force $Work | Out-Null
  $isolatedGitConfig = Join-Path $Work 'isolated.gitconfig'
  # 開発者のグローバル設定の代わりに、mutation-sandbox.json の isolatedGitConfig（gitconfig の行）だけを使う。
  $gitConfigText = (@($request.isolatedGitConfig | ForEach-Object { [string]$_ }) -join "`n") + "`n"
  [IO.File]::WriteAllText($isolatedGitConfig, $gitConfigText, $Utf8)
  $env:Path = "$(Split-Path $NodeExe);$(Split-Path $GitExe);$env:SystemRoot\System32;$env:SystemRoot;$env:SystemRoot\System32\WindowsPowerShell\v1.0"
  $env:GIT_CONFIG_GLOBAL = $isolatedGitConfig
  $env:GIT_CONFIG_NOSYSTEM = '1'
  if ($request.testEnv) {
    foreach ($property in $request.testEnv.PSObject.Properties) {
      [Environment]::SetEnvironmentVariable($property.Name, [string]$property.Value, 'Process')
    }
  }
  Write-Log "node $(& $NodeExe -v) / $(& $GitExe --version)"
  $memoryGb = [Math]::Round((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory / 1GB, 1)
  Write-Log "CPU $([Environment]::ProcessorCount) 論理コア / メモリ $memoryGb GB"

  # --- リポジトリのコピー（読み取り専用の元からは何も変更しない） ---
  # ジャンクションは辿らない。成果物・キャッシュ類は持ち込まない。
  # node_modules は共有フォルダ越しの小ファイルコピーが遅いため、ホストが作った tar を展開する。
  Write-Log "リポジトリを $Repo へコピーしています..."
  $excluded = (@('.sandbox', '.mutator', 'node_modules') + @($request.copyExcludeDirs | ForEach-Object { [string]$_ })) |
    Select-Object -Unique | ForEach-Object { Join-Path $Src $_ }
  Invoke-Robocopy $Src $Repo (@('/XD') + $excluded)
  $nmTar = Join-Path $Src '.sandbox\node_modules\node_modules.tar'
  if (-not (Test-Path $nmTar)) { throw "node_modules の tar がありません: $nmTar" }
  Write-Log 'node_modules を展開しています...'
  & "$env:SystemRoot\System32\tar.exe" -xf $nmTar -C $Repo
  if ($LASTEXITCODE -ne 0) { throw "node_modules の展開に失敗しました（exit $LASTEXITCODE）" }
  if (-not (Test-Path $cli)) { throw "mutator が見つかりません: $cli" }

  if (Test-Path $CacheDir) {
    Write-Log '前回の mutator キャッシュを復元しています...'
    Invoke-Robocopy $CacheDir $MutatorDir @('/XF', '*.partial')
  }

  # --- mutator の実行（パートごと） ---
  if ($parts.Count -eq 0) { throw 'request.json にパートがありません。' }
  foreach ($part in $parts) {
    $include = @($part.include | ForEach-Object { [string]$_ })
    $partResults += Invoke-Part ([string]$part.name) $include ([string]$part.tsconfig) $mutatorArgs $cli $syncIntervalSec
  }
  $exitCode = ($partResults | ForEach-Object { [int]$_.exitCode } | Measure-Object -Maximum).Maximum
} catch {
  $errorText = $_.Exception.Message
  try { Write-Log "エラー: $errorText" } catch { [void](Write-EntryLog "エラー: $errorText") }
  Sync-Cache
} finally {
  $result = [ordered]@{
    exitCode   = $exitCode
    error      = $errorText
    parts      = @($partResults)
    startedAt  = $startedAt
    finishedAt = (Get-Date).ToString('o')
  }
  [IO.File]::WriteAllText((Join-Path $Io 'result.json'), ($result | ConvertTo-Json -Depth 5), $Utf8)
  if ($InSandbox -and -not $keepOpen) { & shutdown.exe /s /t 5 }
}
