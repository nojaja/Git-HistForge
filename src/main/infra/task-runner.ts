import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import type { ShellKind } from '@shared/types';
import { type ProcessTreeKiller, treeSpawnOptions } from './process-tree-killer';

/** シェルの起動方法。 */
export interface ShellInvocation {
  file: string;
  args: string[];
  /** Windows で引数を加工せずに渡す（cmd の `/s /c "..."` 用）。 */
  verbatim: boolean;
}

/**
 * 1. 処理名: シェル起動方法の決定
 * 2. 処理概要: シェル種別とコマンド行から、起動する実行ファイルと引数を決める。
 * 3. 実装理由: タスクのコマンド行を選択シェルへ1行のまま渡す規則（docs/specs/verification-tasks.md 3.1）を
 *    OS ごとの差を吸収して実装するため。
 * @param shell シェル種別
 * @param command コマンド行
 * @param platform 実行中の OS
 * @returns 起動方法
 */
export function shellInvocation(shell: ShellKind, command: string, platform: NodeJS.Platform): ShellInvocation {
  switch (shell) {
    case 'cmd':
      return { file: 'cmd.exe', args: ['/d', '/s', '/c', `"${command}"`], verbatim: true };
    case 'powershell':
      return {
        file: platform === 'win32' ? 'powershell.exe' : 'pwsh',
        args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command],
        verbatim: false,
      };
    default:
      return { file: shell, args: ['-c', command], verbatim: false };
  }
}

/** タスク実行の指定。 */
export interface TaskRunOptions {
  shell: ShellKind;
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** タイムアウト（ミリ秒）。null は無制限。 */
  timeoutMs: number | null;
  /** ユーザーによる中断。 */
  signal?: AbortSignal | undefined;
  /** 出力を行単位で受け取る。 */
  onOutput: (stream: 'stdout' | 'stderr', text: string) => void;
  /** プロセスの終了後、出力が閉じるのを待つ上限（ミリ秒）。既定 3000。 */
  closeGraceMs?: number | undefined;
}

/** プロセスの終了後、出力が閉じるのを待つ既定の上限（ミリ秒）。 */
const DEFAULT_CLOSE_GRACE_MS = 3000;

/** タスク実行の結果（docs/architecture.md 3.1 の run_end）。 */
export interface TaskRunResult {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  killedByUser: boolean;
  durationMs: number;
  /** 起動できなかった場合の理由。 */
  spawnError: string | null;
}

/**
 * 1. 処理名: 行単位の出力分割器
 * 2. 処理概要: 出力を UTF-8 で復号し、改行までをまとめて通知する。終了時に残りを通知する。
 * 3. 実装理由: 実行ログを行単位でまとめて記録するため（docs/architecture.md 3.1 の output）。
 */
class LineSplitter {
  private readonly decoder = new StringDecoder('utf8');
  private rest = '';

  /**
   * 1. 処理名: 分割器の生成
   * 2. 処理概要: 通知先を受け取る。
   * 3. 実装理由: stdout と stderr を別々に分割するため。
   * @param emit 行の通知先
   */
  constructor(private readonly emit: (text: string) => void) {}

  /**
   * 1. 処理名: 断片の追加
   * 2. 処理概要: 復号した断片を溜め、最後の改行までをまとめて通知する。
   * 3. 実装理由: 断片の境界で行や文字が分かれても正しく扱うため。
   * @param chunk 出力の断片
   */
  push(chunk: Buffer): void {
    this.rest += this.decoder.write(chunk);
    const end = this.rest.lastIndexOf('\n');
    if (end === -1) return;
    this.emit(this.rest.slice(0, end + 1));
    this.rest = this.rest.slice(end + 1);
  }

  /**
   * 1. 処理名: 残りの通知
   * 2. 処理概要: 改行で終わらない残りを通知する。
   * 3. 実装理由: 最終行に改行がない出力も記録するため。
   */
  end(): void {
    this.rest += this.decoder.end();
    if (this.rest !== '') this.emit(this.rest);
    this.rest = '';
  }
}

/**
 * 1. 処理名: 検証タスクの実行
 * 2. 処理概要: 選択シェルでコマンド行を実行し、出力を行単位で通知する。タイムアウト・中断時は
 *    プロセスツリー全体を終了させる。プロセスの終了後も出力が閉じない（残った孫プロセスが出力を掴んでいる）
 *    場合は、上限時間の後に残りのツリーを終了させ、出力を閉じて結果を返す。
 * 3. 実装理由: 子・孫プロセスの残留や Windows のファイルロックを防ぎ、残留があっても検証が止まらないようにするため
 *    （docs/specs/verification-tasks.md 第5節）。
 * @param options 実行の指定
 * @param killer プロセスツリーの終了処理
 * @param platform 実行中の OS
 * @returns 実行結果
 */
export function runTask(
  options: TaskRunOptions,
  killer: ProcessTreeKiller,
  platform: NodeJS.Platform = process.platform,
): Promise<TaskRunResult> {
  const started = Date.now();
  const invocation = shellInvocation(options.shell, options.command, platform);
  return new Promise((resolve) => {
    const child = spawn(invocation.file, invocation.args, {
      cwd: options.cwd,
      env: options.env,
      windowsHide: true,
      windowsVerbatimArguments: invocation.verbatim,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...treeSpawnOptions(platform),
    });
    const stdout = new LineSplitter((text) => options.onOutput('stdout', text));
    const stderr = new LineSplitter((text) => options.onOutput('stderr', text));
    let timedOut = false;
    let killedByUser = false;
    let settled = false;
    let closeTimer: NodeJS.Timeout | undefined;
    const killTree = (): Promise<void> =>
      child.pid === undefined ? Promise.resolve() : killer.kill(child.pid, { startedAtMs: started });
    const kill = (): void => {
      killTree().catch(() => child.kill('SIGKILL'));
    };
    const timer =
      options.timeoutMs === null
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            kill();
          }, options.timeoutMs);
    const onAbort = (): void => {
      killedByUser = true;
      kill();
    };
    if (options.signal?.aborted) onAbort();
    else options.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    const finish = (result: Omit<TaskRunResult, 'durationMs' | 'timedOut' | 'killedByUser'>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(closeTimer);
      options.signal?.removeEventListener('abort', onAbort);
      resolve({ ...result, timedOut, killedByUser, durationMs: Date.now() - started });
    };
    const finishWithOutput = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      stdout.end();
      stderr.end();
      finish({ exitCode, signal, spawnError: null });
    };
    child.on('error', (error) => finish({ exitCode: null, signal: null, spawnError: error.message }));
    child.on('exit', (exitCode, signal) => {
      // 出力を掴んだ孫プロセスが残ると close が来ない。上限時間の後に残りを終了させ、出力を閉じて返す。
      closeTimer = setTimeout(() => {
        void killTree()
          .catch(() => undefined)
          .then(() => {
            child.stdout.destroy();
            child.stderr.destroy();
            finishWithOutput(exitCode, signal);
          });
      }, options.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS);
    });
    child.on('close', (exitCode, signal) => finishWithOutput(exitCode, signal));
  });
}
