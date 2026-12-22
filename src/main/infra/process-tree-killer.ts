import { runProcess } from './process-runner';

/**
 * 1. 処理名: プロセスツリー終了機構
 * 2. 処理概要: 指定したプロセスと、その子・孫プロセスをまとめて終了させる。
 * 3. 実装理由: 検証タスクのタイムアウト・中断時に孫プロセスやファイルロックが残らないようにするため（docs/architecture.md 第4節）。
 */
export interface ProcessTreeKiller {
  kill(pid: number, options?: TreeKillOptions): Promise<void>;
}

/**
 * 1. 処理名: ツリー終了の指定
 * 2. 処理概要: 終了させるツリーの起動時刻を指定する。
 * 3. 実装理由: Windows で taskkill の列挙から漏れた子孫（終了と同時に起動中だったもの）を、
 *    起動時刻を手掛かりに追加で探して終了させるため。
 */
export interface TreeKillOptions {
  /** ルートプロセスを起動した時刻（epoch ミリ秒）。指定した場合だけ取りこぼした子孫を探す。 */
  startedAtMs?: number;
}

/**
 * 1. 処理名: プロセス一覧の要素
 * 2. 処理概要: プロセス ID・親プロセス ID・起動時刻を表す。
 * 3. 実装理由: 親が終了して孤児になった子孫を、親 PID と起動時刻から見つけるため。
 */
export interface ProcessEntry {
  pid: number;
  parentPid: number;
  /** 起動時刻（epoch ミリ秒）。 */
  createdAtMs: number;
}

/**
 * 1. 処理名: プロセスツリー終了機構の依存
 * 2. 処理概要: OS 種別、外部コマンド実行、シグナル送信、待機時間を差し替え可能にする。
 * 3. 実装理由: OS ごとの処理をユニットテストでモックして検証するため。
 */
export interface ProcessTreeKillerDeps {
  platform?: NodeJS.Platform;
  runCommand?: (command: string, args: readonly string[]) => Promise<{ exitCode: number | null }>;
  sendSignal?: (pid: number, signal: NodeJS.Signals | 0) => void;
  /** POSIX で SIGTERM 後に SIGKILL を送るまでの猶予（ミリ秒）。 */
  graceMs?: number;
  pollMs?: number;
  /** Windows のプロセス一覧（取りこぼした子孫の探索用）。 */
  listProcesses?: () => Promise<ProcessEntry[]>;
  /** Windows で取りこぼした子孫を探す回数。 */
  sweepRounds?: number;
  /** Windows で取りこぼした子孫を探す間隔（ミリ秒）。 */
  sweepIntervalMs?: number;
}

/** taskkill の「対象プロセスが見つからない」終了コード。 */
const TASKKILL_NOT_FOUND = 128;

/** 起動時刻の比較で許す時計の誤差（ミリ秒）。 */
const CLOCK_SLACK_MS = 1000;

/** プロセス一覧を「PID 親PID 起動時刻(epochミリ秒)」の行で出力する PowerShell。 */
const LIST_PROCESSES_SCRIPT =
  'Get-CimInstance Win32_Process | ForEach-Object { if ($_.CreationDate) { ' +
  "'{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } }";

/**
 * 1. 処理名: プロセス一覧の解釈
 * 2. 処理概要: 「PID 親PID 起動時刻」の行を解釈する。形式に合わない行は無視する。
 * 3. 実装理由: PowerShell の出力をプロセス一覧として扱うため。
 * @param text 出力
 * @returns プロセス一覧
 */
export function parseProcessList(text: string): ProcessEntry[] {
  const entries: ProcessEntry[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^(\d+) (\d+) (\d+)$/.exec(line.trim());
    if (match) entries.push({ pid: Number(match[1]), parentPid: Number(match[2]), createdAtMs: Number(match[3]) });
  }
  return entries;
}

/**
 * 1. 処理名: プロセス一覧の取得（既定）
 * 2. 処理概要: PowerShell の Get-CimInstance で全プロセスの PID・親 PID・起動時刻を取得する。
 * 3. 実装理由: Windows には親子関係と起動時刻をまとめて取得する標準コマンドが他にないため（wmic は廃止予定）。
 * @returns プロセス一覧
 */
async function defaultListProcesses(): Promise<ProcessEntry[]> {
  const result = await runProcess('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    LIST_PROCESSES_SCRIPT,
  ]);
  if (result.kind !== 'exit' || result.exitCode !== 0) {
    throw new Error('プロセス一覧を取得できませんでした');
  }
  return parseProcessList(result.stdout.toString('utf8'));
}

/**
 * 1. 処理名: 取りこぼした子孫の抽出
 * 2. 処理概要: 終了させたプロセス（known: PID → 起動時刻またはその下限）を親に持ち、親より後に起動したプロセスを
 *    子孫まで辿って返し、known に加える。親 PID が別のプロセスに再利用されている場合、再利用後に起動した子は除く。
 * 3. 実装理由: taskkill /T の列挙と同時に起動中だった子孫は、親が終了すると孤児になり taskkill から辿れないため。
 *    Windows は孤児にも元の親 PID を残すので、親 PID と起動時刻で元のツリーの一員かを判定できる。
 * @param processes 現在のプロセス一覧
 * @param known 終了させたプロセス（更新される）
 * @returns 新たに見つけた PID
 */
export function findEscapedDescendants(processes: readonly ProcessEntry[], known: Map<number, number>): number[] {
  const holders = new Map(processes.map((entry) => [entry.pid, entry]));
  const found: number[] = [];
  let added = true;
  while (added) {
    added = false;
    for (const entry of processes) {
      if (!isEscapedChild(entry, known, holders)) continue;
      known.set(entry.pid, entry.createdAtMs);
      found.push(entry.pid);
      added = true;
    }
  }
  return found;
}

/**
 * 1. 処理名: 取りこぼした子の判定
 * 2. 処理概要: 未登録のプロセスが、終了させたプロセスを親に持ち、親より後に起動したかを判定する。
 *    親 PID を今持っているプロセスが別物（起動時刻が違う）なら、その起動より後に起動した子は除く。
 * 3. 実装理由: PID の再利用で無関係なプロセスを終了させないため。
 * @param entry 判定するプロセス
 * @param known 終了させたプロセス（PID → 起動時刻またはその下限）
 * @param holders 現在の PID → プロセス
 * @returns 取りこぼした子なら true
 */
function isEscapedChild(
  entry: ProcessEntry,
  known: ReadonlyMap<number, number>,
  holders: ReadonlyMap<number, ProcessEntry>,
): boolean {
  const parentCreatedAt = known.get(entry.parentPid);
  if (known.has(entry.pid) || parentCreatedAt === undefined || entry.createdAtMs < parentCreatedAt) return false;
  const holder = holders.get(entry.parentPid);
  const parentReused = holder !== undefined && holder.createdAtMs !== parentCreatedAt;
  return !(parentReused && entry.createdAtMs >= holder.createdAtMs);
}

/**
 * 1. 処理名: 外部コマンド実行（既定）
 * 2. 処理概要: runProcess で外部コマンドを実行し、終了コードを返す。
 * 3. 実装理由: taskkill の実行を既定の子プロセス実行に委ねるため。
 * @param command 実行ファイル
 * @param args 引数
 * @returns 終了コード
 */
async function defaultRunCommand(command: string, args: readonly string[]): Promise<{ exitCode: number | null }> {
  const result = await runProcess(command, args);
  return { exitCode: result.kind === 'exit' ? result.exitCode : null };
}

/**
 * 1. 処理名: プロセス不在判定
 * 2. 処理概要: シグナル送信のエラーが「プロセスが存在しない（ESRCH）」かを判定する。
 * 3. 実装理由: 既に終了したプロセスの終了要求を成功として扱うため。
 * @param error 捕捉したエラー
 * @returns プロセスが存在しない場合 true
 */
function isNoSuchProcess(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ESRCH';
}

/**
 * 1. 処理名: taskkill によるツリー終了
 * 2. 処理概要: `taskkill /PID <pid> /T /F` で子孫プロセスごと強制終了する。対象が既に無い場合は成功とする。
 * 3. 実装理由: Windows にはプロセスグループへのシグナル送信がないため。
 * @param pid 終了させるプロセス ID
 * @param runCommand 外部コマンド実行関数
 */
async function taskkillTree(pid: number, runCommand: NonNullable<ProcessTreeKillerDeps['runCommand']>): Promise<void> {
  const { exitCode } = await runCommand('taskkill', ['/PID', String(pid), '/T', '/F']);
  if (exitCode !== 0 && exitCode !== TASKKILL_NOT_FOUND) {
    throw new Error(`taskkill がプロセス ${pid} の終了に失敗しました（exit ${exitCode ?? 'null'}）`);
  }
}

/** Windows 用ツリー終了の依存。 */
type WindowsKillDeps = Required<
  Pick<ProcessTreeKillerDeps, 'runCommand' | 'listProcesses' | 'sweepRounds' | 'sweepIntervalMs'>
>;

/**
 * 1. 処理名: Windows 用ツリー終了（取りこぼしの追加終了付き）
 * 2. 処理概要: taskkill /T /F でツリーを終了させ、起動時刻の指定があれば、列挙から漏れて孤児になった子孫を
 *    数回探して終了させる。見つからなくなった時点で探索をやめる。
 * 3. 実装理由: 子プロセスが孫を起動している最中に taskkill すると孫が列挙から漏れて残り、
 *    出力パイプを掴み続けて検証タスクが終わらなくなるため（docs/specs/verification-tasks.md 第5節）。
 * @param pid 終了させるプロセス ID
 * @param options ツリー終了の指定
 * @param deps 依存
 */
async function killWindowsTree(pid: number, options: TreeKillOptions, deps: WindowsKillDeps): Promise<void> {
  await taskkillTree(pid, deps.runCommand);
  if (options.startedAtMs === undefined) return;
  const known = new Map([[pid, options.startedAtMs - CLOCK_SLACK_MS]]);
  for (let round = 0; round < deps.sweepRounds; round++) {
    if (round > 0) await new Promise((resolve) => setTimeout(resolve, deps.sweepIntervalMs));
    const escaped = findEscapedDescendants(await deps.listProcesses(), known);
    if (escaped.length === 0 && round > 0) return;
    for (const escapedPid of escaped) await taskkillTree(escapedPid, deps.runCommand);
  }
}

/**
 * 1. 処理名: プロセスグループ生存確認
 * 2. 処理概要: シグナル 0 を送り、プロセスグループが残っているかを返す。
 * 3. 実装理由: SIGTERM 後に終了したかを確認するため。
 * @param pid プロセスグループのリーダー ID
 * @param sendSignal シグナル送信関数
 * @returns 残っている場合 true
 */
function groupAlive(pid: number, sendSignal: NonNullable<ProcessTreeKillerDeps['sendSignal']>): boolean {
  try {
    sendSignal(-pid, 0);
    return true;
  } catch (error) {
    if (isNoSuchProcess(error)) return false;
    throw error;
  }
}

/**
 * 1. 処理名: POSIX 用ツリー終了
 * 2. 処理概要: プロセスグループへ SIGTERM を送り、猶予時間内に終了しなければ SIGKILL を送る。
 * 3. 実装理由: 子孫プロセスに後始末の機会を与えつつ、確実に終了させるため。
 * @param pid プロセスグループのリーダー ID（detached で起動したプロセス）
 * @param deps 依存（シグナル送信・待機時間）
 */
async function killPosixTree(
  pid: number,
  deps: Required<Pick<ProcessTreeKillerDeps, 'sendSignal' | 'graceMs' | 'pollMs'>>,
): Promise<void> {
  try {
    deps.sendSignal(-pid, 'SIGTERM');
  } catch (error) {
    if (isNoSuchProcess(error)) return;
    throw error;
  }
  const deadline = Date.now() + deps.graceMs;
  while (Date.now() < deadline) {
    if (!groupAlive(pid, deps.sendSignal)) return;
    await new Promise((resolve) => setTimeout(resolve, deps.pollMs));
  }
  try {
    deps.sendSignal(-pid, 'SIGKILL');
  } catch (error) {
    if (!isNoSuchProcess(error)) throw error;
  }
}

/**
 * 1. 処理名: プロセスツリー終了機構の生成
 * 2. 処理概要: OS に応じて Windows（taskkill）または POSIX（プロセスグループへのシグナル）の終了機構を返す。
 * 3. 実装理由: 呼び出し側が OS を意識せずにプロセスツリーを終了できるようにするため（AGENTS.md 制約5）。
 * @param deps 依存（既定は実環境）
 * @returns プロセスツリー終了機構
 */
export function createProcessTreeKiller(deps: ProcessTreeKillerDeps = {}): ProcessTreeKiller {
  const platform = deps.platform ?? process.platform;
  if (platform === 'win32') {
    const windowsDeps: WindowsKillDeps = {
      runCommand: deps.runCommand ?? defaultRunCommand,
      listProcesses: deps.listProcesses ?? defaultListProcesses,
      sweepRounds: deps.sweepRounds ?? 2,
      sweepIntervalMs: deps.sweepIntervalMs ?? 250,
    };
    return { kill: (pid, options = {}) => killWindowsTree(pid, options, windowsDeps) };
  }
  const posixDeps = {
    sendSignal: deps.sendSignal ?? ((pid: number, signal: NodeJS.Signals | 0) => process.kill(pid, signal)),
    graceMs: deps.graceMs ?? 3000,
    pollMs: deps.pollMs ?? 100,
  };
  return { kill: (pid) => killPosixTree(pid, posixDeps) };
}

/**
 * 1. 処理名: ツリー終了用の spawn オプション
 * 2. 処理概要: 後でツリーごと終了させる子プロセスを起動するための spawn オプションを返す。
 * 3. 実装理由: POSIX ではプロセスグループを作るために detached で起動する必要があるため。
 * @param platform OS 種別
 * @returns spawn オプション
 */
export function treeSpawnOptions(platform: NodeJS.Platform): { detached: boolean } {
  return { detached: platform !== 'win32' };
}
