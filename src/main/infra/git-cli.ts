import { type ChildProcess, type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { buildGitEnv } from './git-env';
import { runProcess } from './process-runner';

/** すべての git 実行の先頭に付ける設定（docs/architecture.md 第6・7節）。 */
const GIT_GLOBAL_ARGS: readonly string[] = Object.freeze(['-c', 'core.quotepath=false']);

/**
 * 1. 処理名: git 実行オプション
 * 2. 処理概要: 作業ディレクトリ・標準入力・追加環境変数・タイムアウト・許容する終了コードを指定する。
 * 3. 実装理由: 呼び出し側の用途（参照系・書き込み系・終了コードで判定するコマンド）に合わせて実行方法を変えるため。
 */
export interface GitRunOptions {
  cwd: string;
  input?: Buffer | string;
  /** 共通の環境変数に追加・上書きする環境変数。 */
  env?: Record<string, string>;
  timeoutMs?: number;
  /** 成功として扱う終了コード（既定: [0]）。 */
  okExitCodes?: readonly number[];
  onStderr?: (chunk: Buffer) => void;
  /** 中断シグナル（取り込みのキャンセル等）。中断時はプロセスツリーごと終了させる。 */
  signal?: AbortSignal;
}

/**
 * 1. 処理名: git 実行結果
 * 2. 処理概要: 標準出力（バイト列）・標準エラー（文字列）・終了コード。
 * 3. 実装理由: オブジェクト内容などのバイナリ出力を劣化させずに返すため。
 */
export interface GitRunResult {
  stdout: Buffer;
  stderr: string;
  exitCode: number;
}

/** 外部起動用の git 呼び出し。 */
export interface GitInvocation {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

/**
 * 1. 処理名: git コマンド失敗エラー
 * 2. 処理概要: git が許容外の終了コードで終了した（またはタイムアウトした）ことを表す例外。
 * 3. 実装理由: 失敗した引数・終了コード・標準エラーを、実行ログとエラー表示へそのまま渡すため。
 */
export class GitCommandError extends Error {
  /**
   * 1. 処理名: git コマンド失敗エラー生成
   * 2. 処理概要: 実行内容と結果からエラーを生成する。
   * 3. 実装理由: エラー内容を構造的に参照できるようにするため。
   * @param args git の引数（共通設定を除く）
   * @param cwd 作業ディレクトリ
   * @param exitCode 終了コード（シグナル終了時は null）
   * @param stderr 標準エラー出力
   * @param timedOut タイムアウトで終了したか
   */
  constructor(
    readonly args: readonly string[],
    readonly cwd: string,
    readonly exitCode: number | null,
    readonly stderr: string,
    readonly timedOut: boolean,
  ) {
    super(
      `git ${args.join(' ')} が失敗しました（${timedOut ? 'タイムアウト' : `exit ${exitCode ?? 'null'}`}）: ${stderr.trim()}`,
    );
    this.name = 'GitCommandError';
  }
}

/**
 * 1. 処理名: git 未検出エラー
 * 2. 処理概要: git 実行ファイルを起動できなかったことを表す例外。
 * 3. 実装理由: 未導入（PATH にない）を他の失敗と区別して案内するため。
 */
export class GitNotFoundError extends Error {
  /**
   * 1. 処理名: git 未検出エラー生成
   * 2. 処理概要: 起動しようとした実行ファイルと原因からエラーを生成する。
   * 3. 実装理由: どの実行ファイルが見つからなかったかを示すため。
   * @param executable 実行ファイル
   * @param detail 起動失敗の詳細
   */
  constructor(
    readonly executable: string,
    detail: string,
  ) {
    super(`git を起動できません（${executable}）: ${detail}`);
    this.name = 'GitNotFoundError';
  }
}

/**
 * 1. 処理名: git 中断エラー
 * 2. 処理概要: 中断シグナルにより git を終了させたことを表す例外。
 * 3. 実装理由: ユーザーによるキャンセルを失敗と区別して扱うため。
 */
export class GitAbortedError extends Error {
  /**
   * 1. 処理名: git 中断エラー生成
   * 2. 処理概要: 中断した git の引数からエラーを生成する。
   * 3. 実装理由: どの操作を中断したかを示すため。
   * @param args git の引数
   */
  constructor(readonly args: readonly string[]) {
    super(`git ${args[0] ?? ''} を中断しました`);
    this.name = 'GitAbortedError';
  }
}

/**
 * 1. 処理名: GitCli 生成オプション
 * 2. 処理概要: git 実行ファイルとベースの環境変数を指定する。
 * 3. 実装理由: テストや利用者設定で git のパスを差し替えられるようにするため。
 */
export interface GitCliOptions {
  gitExecutable?: string;
  baseEnv?: NodeJS.ProcessEnv;
  /** 中断時にプロセスツリーを終了させる処理（省略時は git プロセスのみ SIGKILL）。 */
  killTree?: (pid: number) => Promise<void>;
}

/**
 * 1. 処理名: git CLI アダプタ
 * 2. 処理概要: ローカルの git を引数配列で実行する唯一の入口。共通の環境変数（docs/architecture.md 第7節）と
 *    `core.quotepath=false` を必ず付与する。
 * 3. 実装理由: git 操作を CLI に限定し（ADR 0001）、安全な実行設定を全呼び出しで漏れなく適用するため。
 */
export class GitCli {
  executable: string;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly killTree: ((pid: number) => Promise<void>) | undefined;

  /**
   * 1. 処理名: GitCli 生成
   * 2. 処理概要: 実行ファイルとベース環境変数を設定する。
   * 3. 実装理由: 既定では PATH 上の git と現在の環境変数を使うため。
   * @param options 生成オプション
   */
  constructor(options: GitCliOptions = {}) {
    this.executable = options.gitExecutable ?? 'git';
    this.baseEnv = options.baseEnv ?? process.env;
    this.killTree = options.killTree;
  }

  /**
   * 1. 処理名: git 実行
   * 2. 処理概要: git を実行し、許容外の終了コードなら GitCommandError、起動できなければ GitNotFoundError を投げる。
   * 3. 実装理由: 呼び出し側が成功時の出力だけを扱えるようにするため。
   * @param args git の引数
   * @param options 実行オプション
   * @returns 実行結果
   */
  async run(args: readonly string[], options: GitRunOptions): Promise<GitRunResult> {
    const result = await runProcess(this.executable, [...GIT_GLOBAL_ARGS, ...args], {
      cwd: options.cwd,
      env: this.env(options.env),
      ...(options.input === undefined ? {} : { input: options.input }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      ...(options.onStderr === undefined ? {} : { onStderr: options.onStderr }),
      ...(options.signal === undefined ? {} : { signal: options.signal, onAbort: (child) => this.killChild(child) }),
    });
    if (result.kind === 'spawn_error') {
      throw new GitNotFoundError(this.executable, result.message);
    }
    const stderr = result.stderr.toString('utf8');
    if (result.aborted) throw new GitAbortedError(args);
    const okExitCodes = options.okExitCodes ?? [0];
    if (result.timedOut || result.exitCode === null || !okExitCodes.includes(result.exitCode)) {
      throw new GitCommandError(args, options.cwd, result.exitCode, stderr, result.timedOut);
    }
    return { stdout: result.stdout, stderr, exitCode: result.exitCode };
  }

  /**
   * 1. 処理名: git 実行（テキスト出力）
   * 2. 処理概要: git を実行し、標準出力を UTF-8 文字列で返す。
   * 3. 実装理由: 参照名・SHA 一覧などテキスト出力のコマンドを簡潔に扱うため。
   * @param args git の引数
   * @param options 実行オプション
   * @returns 標準出力の文字列
   */
  async runText(args: readonly string[], options: GitRunOptions): Promise<string> {
    return (await this.run(args, options)).stdout.toString('utf8');
  }

  /**
   * 1. 処理名: 常駐 git プロセスの起動
   * 2. 処理概要: 標準入出力をパイプでつないだ git プロセスを起動する（`cat-file --batch` 等）。
   * 3. 実装理由: 大量のオブジェクト読み出しで、プロセス起動回数を抑えるため。
   * @param args git の引数
   * @param cwd 作業ディレクトリ
   * @param signal 停止要求
   * @returns 起動した子プロセス
   */
  spawnPersistent(args: readonly string[], cwd: string, signal?: AbortSignal): ChildProcessWithoutNullStreams {
    return spawn(this.executable, [...GIT_GLOBAL_ARGS, ...args], {
      cwd,
      env: this.env(),
      shell: false,
      windowsHide: true,
      ...(signal === undefined ? {} : { signal }),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  }

  /**
   * 1. 処理名: 外部起動用の git 呼び出し
   * 2. 処理概要: 共通の引数・環境変数を付けた git の実行ファイル・引数・環境変数を返す（実行はしない）。
   * 3. 実装理由: `git difftool` のように、終了を待たずに切り離して起動するコマンドにも安全設定を適用するため。
   * @param args git の引数
   * @returns 実行ファイル・引数・環境変数
   */
  invocation(args: readonly string[]): GitInvocation {
    return { command: this.executable, args: [...GIT_GLOBAL_ARGS, ...args], env: this.env() };
  }

  /**
   * 1. 処理名: 中断時の子プロセス終了
   * 2. 処理概要: プロセスツリー終了処理があればそれで、なければ git プロセスを SIGKILL で終了させる。
   * 3. 実装理由: clone 中の git-remote-https 等の孫プロセスを残さないため（docs/architecture.md 第4節）。
   * @param child 子プロセス
   */
  private async killChild(child: ChildProcess): Promise<void> {
    if (this.killTree && child.pid !== undefined) await this.killTree(child.pid);
    else child.kill('SIGKILL');
  }

  /**
   * 1. 処理名: 実行環境変数の構築
   * 2. 処理概要: 共通の git 環境変数に、呼び出しごとの追加環境変数を重ねる。
   * 3. 実装理由: Author 日時の指定などを許しつつ、安全設定は常に適用するため。
   * @param extra 追加の環境変数
   * @returns 環境変数
   */
  private env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
    return { ...buildGitEnv(this.baseEnv), ...extra };
  }
}
