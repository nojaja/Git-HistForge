import { type ChildProcess, spawn } from 'node:child_process';

/**
 * 1. 処理名: 子プロセス実行オプション
 * 2. 処理概要: 作業ディレクトリ・環境変数・標準入力・タイムアウト・標準エラーの逐次通知を指定する。
 * 3. 実装理由: git などの子プロセスを同じ方法（シェルなし・引数配列）で実行するため。
 */
export interface RunProcessOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** 標準入力へ書き込む内容（省略時は標準入力を閉じる）。 */
  input?: Buffer | string;
  /** タイムアウト（ミリ秒）。超過すると強制終了する。 */
  timeoutMs?: number;
  /** 標準エラー出力を受け取るたびに呼ばれる（進捗表示用）。 */
  onStderr?: (chunk: Buffer) => void;
  /** 中断シグナル。中断されると onAbort（省略時は SIGKILL）で子プロセスを終了させる。 */
  signal?: AbortSignal;
  /** 中断時の終了処理（プロセスツリーごと終了させる場合に指定する）。 */
  onAbort?: (child: ChildProcess) => Promise<void>;
}

/** 子プロセスの実行結果。起動できなかった場合は spawn_error。 */
export type RunProcessResult =
  | {
      kind: 'exit';
      exitCode: number | null;
      signal: NodeJS.Signals | null;
      stdout: Buffer;
      stderr: Buffer;
      timedOut: boolean;
      /** 中断シグナルにより終了させた。 */
      aborted: boolean;
    }
  | { kind: 'spawn_error'; code: string | undefined; message: string };

/**
 * 1. 処理名: 子プロセス実行
 * 2. 処理概要: シェルを介さず引数配列で子プロセスを実行し、終了コード・標準出力・標準エラーをバイト列で返す。
 * 3. 実装理由: シェルインジェクションを防ぎ（AGENTS.md）、バイナリ出力を劣化させずに受け取るため。
 * @param command 実行ファイル
 * @param args 引数配列
 * @param options 実行オプション
 * @returns 実行結果
 */
export function runProcess(
  command: string,
  args: readonly string[],
  options: RunProcessOptions = {},
): Promise<RunProcessResult> {
  return new Promise((resolve) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let timedOut = false;
    const timer =
      options.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
          }, options.timeoutMs);
    const abort = watchAbort(child, options);

    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => {
      stderr.push(chunk);
      options.onStderr?.(chunk);
    });
    child.stdin.on('error', () => {
      // 子プロセスが入力を読まずに終了した場合の EPIPE は終了結果で判断する
    });
    child.on('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      abort.dispose();
      resolve({ kind: 'spawn_error', code: error.code, message: error.message });
    });
    child.on('close', (exitCode, signal) => {
      clearTimeout(timer);
      abort.dispose();
      resolve({
        kind: 'exit',
        exitCode,
        signal,
        stdout: Buffer.concat(stdout),
        stderr: Buffer.concat(stderr),
        timedOut,
        aborted: abort.aborted(),
      });
    });
    child.stdin.end(options.input);
  });
}

/** 中断の監視。 */
interface AbortWatch {
  aborted(): boolean;
  dispose(): void;
}

/**
 * 1. 処理名: 中断の監視
 * 2. 処理概要: 中断シグナルを監視し、中断されたら終了処理（省略時は SIGKILL）で子プロセスを終了させる。
 *    開始前に中断済みなら直ちに終了させる。
 * 3. 実装理由: 取り込み（clone）などの長い処理をユーザー操作でキャンセルできるようにするため。
 * @param child 子プロセス
 * @param options 実行オプション
 * @returns 中断有無の参照と監視の解除
 */
function watchAbort(child: ChildProcess, options: RunProcessOptions): AbortWatch {
  const { signal } = options;
  let aborted = false;
  const onAbort = (): void => {
    aborted = true;
    const kill = options.onAbort ?? (async (target: ChildProcess) => void target.kill('SIGKILL'));
    kill(child).catch(() => child.kill('SIGKILL'));
  };
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  return {
    aborted: () => aborted,
    dispose: () => signal?.removeEventListener('abort', onAbort),
  };
}
