import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { ExternalToolSettings, Sha } from '@shared/types';
import { buildEditorCommand, type CommandLine, defaultTerminalCommands } from '../domain/command-line';
import type { GitCli } from './git-cli';

/** 外部ツール起動の失敗種別。 */
export type LaunchErrorCode =
  'OPEN_FAILED' | 'EDITOR_FAILED' | 'TERMINAL_FAILED' | 'DIFFTOOL_NOT_CONFIGURED' | 'DIFFTOOL_FAILED';

/**
 * 1. 処理名: 外部ツール起動エラー
 * 2. 処理概要: 外部エディタ・ファイラー・差分ツールを起動できなかったことを表す。
 * 3. 実装理由: 起動失敗の理由（未設定・起動不可）を画面に示すため。
 */
export class LaunchError extends Error {
  /**
   * 1. 処理名: 外部ツール起動エラーの生成
   * 2. 処理概要: 種別とメッセージを保持する。
   * 3. 実装理由: 呼び出し側が種別で表示を切り替えられるようにするため。
   * @param code 種別
   * @param message メッセージ
   */
  constructor(
    readonly code: LaunchErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'LaunchError';
  }
}

/** 切り離して起動するプロセスの指定。 */
export interface DetachedCommand {
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
}

/** 差分の片側（リポジトリと blob）。 */
export interface BlobSide {
  repo: string;
  /** null は存在しない（追加・削除）。 */
  blob: Sha | null;
  /** 表示用のパス。 */
  path: string;
}

/** ExternalLauncher の依存。 */
export interface ExternalLauncherDeps {
  git: GitCli;
  /** OS 既定のファイラー・アプリで開く（Electron の shell.openPath。失敗時はエラーメッセージ、成功時は空文字）。 */
  openPath: (path: string) => Promise<string>;
  /** 終了を待たずに起動する（起動できなければ失敗する）。 */
  spawnDetached: (command: DetachedCommand) => Promise<void>;
  settings: () => Promise<ExternalToolSettings>;
  /** 差分用の一時ファイルを置くディレクトリ。 */
  tempRoot: string;
  /** 既定のターミナルを選ぶための OS。 */
  platform: NodeJS.Platform;
}

/**
 * 1. 処理名: コマンド行の分解
 * 2. 処理概要: 分割済みの引数列を、コマンドと引数に分ける。
 * 3. 実装理由: 設定のコマンドと既定の候補を同じ形で起動するため。
 * @param parts 分割済みの引数列（先頭がコマンド）
 * @returns コマンドと引数
 */
function toCommandLine(parts: readonly string[]): CommandLine {
  const [command, ...args] = parts;
  return { command: command as string, args };
}

/**
 * 1. 処理名: 切り離した起動
 * 2. 処理概要: 標準入出力を使わずにプロセスを起動し、起動を確認したら親子関係を切る。
 * 3. 実装理由: 外部エディタ・差分ツールをアプリの終了と無関係に動かすため。
 * @param command 起動するコマンド
 * @returns 起動完了
 */
export function spawnDetachedProcess(command: DetachedCommand): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command.command, command.args, {
      cwd: command.cwd,
      env: command.env ?? process.env,
      detached: true,
      stdio: 'ignore',
      shell: false,
      windowsHide: false,
    });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

/**
 * 1. 処理名: 外部ツールの起動
 * 2. 処理概要: フォルダを OS 既定のファイラーで、ファイル・フォルダを設定したエディタで、差分を `git difftool` で開く。
 * 3. 実装理由: アプリにエディタ・マージ UI を持たず、手動修正と差分確認を外部ツールへ委ねるため（docs/specs/gui-views.md 2.7）。
 */
export class ExternalLauncher {
  private tempDir: string | null = null;

  /**
   * 1. 処理名: 外部ツール起動の生成
   * 2. 処理概要: 依存を保持する。
   * 3. 実装理由: OS 連携を差し替えてテストできるようにするため。
   * @param deps 依存
   */
  constructor(private readonly deps: ExternalLauncherDeps) {}

  /**
   * 1. 処理名: ファイラーで開く
   * 2. 処理概要: フォルダ（またはファイル）を OS 既定のファイラー・アプリで開く。
   * 3. 実装理由: 出力リポジトリ・script フォルダを利用者が直接操作できるようにするため。
   * @param path 開く対象の絶対パス
   */
  async openPath(path: string): Promise<void> {
    const message = await this.deps.openPath(path);
    if (message !== '') throw new LaunchError('OPEN_FAILED', `開けませんでした: ${path}: ${message}`);
  }

  /**
   * 1. 処理名: エディタで開く
   * 2. 処理概要: エディタコマンドが設定されていればそのコマンドで、なければ OS 既定のファイラー・アプリで開く。
   * 3. 実装理由: 一時停止中の手動修正を利用者の使い慣れたエディタで行えるようにするため。
   * @param path 開く対象の絶対パス
   */
  async openInEditor(path: string): Promise<void> {
    const { editorCommand } = await this.deps.settings();
    if (editorCommand === null) {
      await this.openPath(path);
      return;
    }
    const [command, ...args] = buildEditorCommand(editorCommand, path);
    try {
      await this.deps.spawnDetached({ command: command as string, args, cwd: path });
    } catch (error) {
      throw new LaunchError('EDITOR_FAILED', `エディタを起動できませんでした（${editorCommand}）: ${String(error)}`);
    }
  }

  /**
   * 1. 処理名: ターミナルで開く
   * 2. 処理概要: 設定のターミナルコマンドで、指定のフォルダを作業フォルダとしてターミナルを起動する。未設定なら OS の既定の
   *    ターミナルを候補の順に試す。
   * 3. 実装理由: 出力リポジトリで確認・push のコマンドを利用者自身が実行できるようにするため（docs/specs/gui-views.md 2.4）。
   * @param path 開くフォルダ
   * @returns 完了
   */
  async openInTerminal(path: string): Promise<void> {
    const { terminalCommand } = await this.deps.settings();
    const candidates: CommandLine[] =
      terminalCommand === null
        ? defaultTerminalCommands(this.deps.platform, path)
        : [toCommandLine(buildEditorCommand(terminalCommand, path))];
    const failures: string[] = [];
    for (const candidate of candidates) {
      try {
        await this.deps.spawnDetached({ ...candidate, cwd: path });
        return;
      } catch (error) {
        failures.push(`${candidate.command}: ${String(error)}`);
      }
    }
    throw new LaunchError('TERMINAL_FAILED', `ターミナルを起動できませんでした（${failures.join(' / ')}）`);
  }

  /**
   * 1. 処理名: 同一リポジトリ内の差分を開く
   * 2. 処理概要: 2つのコミット間の指定ファイルの差分を `git difftool --no-prompt` で開く。
   * 3. 実装理由: 差分ツールの選択を利用者の git 設定（diff.tool）に委ねるため。
   * @param repo リポジトリ
   * @param from 比較元コミット
   * @param to 比較先コミット
   * @param path ファイルパス（git 内部形式）
   */
  async openCommitDiff(repo: string, from: Sha, to: Sha, path: string): Promise<void> {
    await this.assertDifftool(repo);
    await this.launchDifftool(repo, ['difftool', '--no-prompt', from, to, '--', path]);
  }

  /**
   * 1. 処理名: リポジトリをまたぐ差分を開く
   * 2. 処理概要: 両側の blob を一時ディレクトリへ書き出し、`git difftool --no-index` で開く。
   * 3. 実装理由: 旧オブジェクトを出力リポジトリへ再取り込みせずに、編集元と編集後を比較するため（docs/architecture.md 第8節）。
   * @param left 編集元
   * @param right 編集後
   */
  async openBlobDiff(left: BlobSide, right: BlobSide): Promise<void> {
    await this.assertDifftool(right.repo);
    const dir = await mkdtemp(join(await this.ensureTempDir(), 'diff-'));
    const leftFile = await this.writeBlob(left, join(dir, 'before'));
    const rightFile = await this.writeBlob(right, join(dir, 'after'));
    await this.launchDifftool(dir, ['difftool', '--no-prompt', '--no-index', leftFile, rightFile]);
  }

  /**
   * 1. 処理名: 一時ファイルの削除
   * 2. 処理概要: 差分用に書き出した一時ディレクトリを削除する。
   * 3. 実装理由: アプリ終了時に一時ファイルを残さないため。
   */
  async cleanup(): Promise<void> {
    if (this.tempDir === null) return;
    await rm(this.tempDir, { recursive: true, force: true });
    this.tempDir = null;
  }

  /**
   * 1. 処理名: 差分ツール設定の確認
   * 2. 処理概要: git の diff.tool（なければ merge.tool）が設定されているかを確認する。
   * 3. 実装理由: 未設定のまま起動すると端末用のツールが選ばれて応答がなくなるため、起動前に知らせる。
   * @param cwd 設定を読むリポジトリ
   */
  private async assertDifftool(cwd: string): Promise<void> {
    for (const key of ['diff.tool', 'merge.tool']) {
      const value = await this.deps.git.runText(['config', '--get', key], { cwd, okExitCodes: [0, 1] });
      if (value.trim() !== '') return;
    }
    throw new LaunchError(
      'DIFFTOOL_NOT_CONFIGURED',
      '差分ツールが設定されていません。git config --global diff.tool <ツール名> で設定してください',
    );
  }

  /**
   * 1. 処理名: difftool の起動
   * 2. 処理概要: 安全設定を付けた git difftool を切り離して起動する。
   * 3. 実装理由: 差分ツールを閉じるまでアプリを待たせないため。
   * @param cwd 作業ディレクトリ
   * @param args git の引数
   */
  private async launchDifftool(cwd: string, args: string[]): Promise<void> {
    const invocation = this.deps.git.invocation(args);
    try {
      await this.deps.spawnDetached({ ...invocation, cwd });
    } catch (error) {
      throw new LaunchError('DIFFTOOL_FAILED', `差分ツールを起動できませんでした: ${String(error)}`);
    }
  }

  /**
   * 1. 処理名: blob の書き出し
   * 2. 処理概要: blob の内容を、元のファイル名を付けたファイルへ書き出す（存在しない側は空ファイル）。
   * 3. 実装理由: 差分ツールが拡張子で表示形式を選べるようにするため。
   * @param side 差分の片側
   * @param dir 書き出し先ディレクトリ
   * @returns 書き出したファイル
   */
  private async writeBlob(side: BlobSide, dir: string): Promise<string> {
    await mkdir(dir, { recursive: true });
    const file = join(dir, basename(side.path) || 'file');
    const content =
      side.blob === null
        ? Buffer.alloc(0)
        : (await this.deps.git.run(['cat-file', 'blob', side.blob], { cwd: side.repo })).stdout;
    await writeFile(file, content);
    return file;
  }

  /**
   * 1. 処理名: 一時ディレクトリの確保
   * 2. 処理概要: アプリ用の一時ディレクトリを初回だけ作る。
   * 3. 実装理由: 終了時にまとめて削除できるようにするため。
   * @returns 一時ディレクトリ
   */
  private async ensureTempDir(): Promise<string> {
    this.tempDir ??= await mkdtemp(join(this.deps.tempRoot, 'histforge-'));
    return this.tempDir;
  }
}
