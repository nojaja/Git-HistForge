import { runProcess } from './process-runner';

/**
 * 1. 処理名: プロセスツリー終了機構
 * 2. 処理概要: 指定したプロセスと、その子・孫プロセスをまとめて終了させる。
 * 3. 実装理由: 検証タスクのタイムアウト・中断時に孫プロセスやファイルロックが残らないようにするため（docs/architecture.md 第4節）。
 */
export interface ProcessTreeKiller {
  kill(pid: number): Promise<void>;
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
}

/** taskkill の「対象プロセスが見つからない」終了コード。 */
const TASKKILL_NOT_FOUND = 128;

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
 * 1. 処理名: Windows 用ツリー終了
 * 2. 処理概要: `taskkill /PID <pid> /T /F` で子孫プロセスごと強制終了する。
 * 3. 実装理由: Windows にはプロセスグループへのシグナル送信がないため。
 * @param pid 終了させるプロセス ID
 * @param runCommand 外部コマンド実行関数
 */
async function killWindowsTree(
  pid: number,
  runCommand: NonNullable<ProcessTreeKillerDeps['runCommand']>,
): Promise<void> {
  const { exitCode } = await runCommand('taskkill', ['/PID', String(pid), '/T', '/F']);
  if (exitCode !== 0 && exitCode !== TASKKILL_NOT_FOUND) {
    throw new Error(`taskkill がプロセス ${pid} の終了に失敗しました（exit ${exitCode ?? 'null'}）`);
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
    const runCommand = deps.runCommand ?? defaultRunCommand;
    return { kill: (pid) => killWindowsTree(pid, runCommand) };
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
