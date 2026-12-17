import { spawn } from 'node:child_process';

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
      resolve({ kind: 'spawn_error', code: error.code, message: error.message });
    });
    child.on('close', (exitCode, signal) => {
      clearTimeout(timer);
      resolve({
        kind: 'exit',
        exitCode,
        signal,
        stdout: Buffer.concat(stdout),
        stderr: Buffer.concat(stderr),
        timedOut,
      });
    });
    child.stdin.end(options.input);
  });
}
