import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { CommitMapRecord, GitEnvironment, RecentWorkspace, SessionFile, SourceInfo } from '@shared/types';
import { SESSION_SCHEMA_VERSION } from '@shared/types';
import { createDefaultRecipe, createDefaultVerificationConfig } from '../domain/session-defaults';
import { parseSessionFile, SessionFormatError } from '../domain/session-file';
import { recoverStateOnOpen } from '../domain/session-state';
import { inferRepoName, parseSourceUri } from '../domain/source-uri';
import { folderNameProblem, type WorkspaceLayout, workspaceLayout } from '../domain/workspace-layout';
import { ExecutionLogger } from '../infra/execution-logger';
import { GitAbortedError, type GitCli, GitCommandError } from '../infra/git-cli';
import { JsonFileError, readJsonFile } from '../infra/json-file';
import { readJsonl, repairJsonlTail } from '../infra/jsonl-file';
import {
  isShallowRepository,
  readDefaultBranch,
  readObjectFormat,
  readRefsSnapshot,
  readWorkingTreeStatus,
} from '../infra/mirror-repo';
import { initOutputRepository, OutputRepo } from '../infra/output-repo';
import type { RecentWorkspaces } from '../infra/recent-workspaces';
import { SessionStore } from './session-store';

/** ワークスペース操作のエラー種別。 */
export type WorkspaceErrorCode =
  | 'INVALID_URI'
  | 'INVALID_NAME'
  | 'GIT_UNAVAILABLE'
  | 'WORKSPACE_NOT_EMPTY'
  | 'CLONE_FAILED'
  | 'CANCELLED'
  | 'UNSUPPORTED_OBJECT_FORMAT'
  | 'SHALLOW_REPOSITORY'
  | 'NO_BRANCHES'
  | 'OUTPUT_INIT_FAILED'
  | 'REMOTE_NOT_EMPTY'
  | 'SESSION_NOT_FOUND'
  | 'SESSION_CORRUPT'
  | 'DISCARD_NOT_ALLOWED';

/** ワークスペース操作エラーの詳細。 */
export interface WorkspaceErrorDetail {
  /** 失敗した git の標準エラー出力。 */
  stderr?: string;
  /** 作成途中で失敗したワークスペース。 */
  workspaceDir?: string;
}

/**
 * 1. 処理名: ワークスペース操作エラー
 * 2. 処理概要: エラー種別・メッセージ・git の標準エラー出力・対象ワークスペースを持つ例外。
 * 3. 実装理由: GUI / MCP が種別に応じた案内（破棄の提示等）を行えるようにするため。
 */
export class WorkspaceError extends Error {
  /**
   * 1. 処理名: ワークスペース操作エラー生成
   * 2. 処理概要: 種別・メッセージと任意の詳細からエラーを生成する。
   * 3. 実装理由: 失敗理由（標準エラー出力）と破棄対象のワークスペースを呼び出し側へ渡すため。
   * @param code エラー種別
   * @param message メッセージ
   * @param detail 標準エラー出力と対象ワークスペース
   */
  constructor(
    readonly code: WorkspaceErrorCode,
    message: string,
    readonly detail: WorkspaceErrorDetail = {},
  ) {
    super(message);
    this.name = 'WorkspaceError';
  }

  /**
   * 1. 処理名: 標準エラー出力
   * 2. 処理概要: 失敗した git の標準エラー出力を返す。
   * 3. 実装理由: 失敗理由として利用者へ表示するため。
   * @returns 標準エラー出力（なければ undefined）
   */
  get stderr(): string | undefined {
    return this.detail.stderr;
  }

  /**
   * 1. 処理名: 対象ワークスペース
   * 2. 処理概要: 作成途中で失敗したワークスペースのパスを返す。
   * 3. 実装理由: 不完全なワークスペースの削除オプションを提示するため。
   * @returns ワークスペースのパス（なければ undefined）
   */
  get workspaceDir(): string | undefined {
    return this.detail.workspaceDir;
  }
}

/** 解析済みの入力元。 */
interface ParsedSource {
  kind: SourceInfo['uriKind'];
  uri: string;
}

/** 取り込み時の通知。 */
export interface WorkspaceNotices {
  /** ローカルの入力元に未コミットの変更がある（コミット済み履歴のみを取り込む）。 */
  dirtySource?: boolean;
}

/** 開いたワークスペース。 */
export interface OpenedWorkspace {
  layout: WorkspaceLayout;
  store: SessionStore;
  logger: ExecutionLogger;
  notices: WorkspaceNotices;
}

/** ワークスペース作成の入力。 */
export interface CreateWorkspaceInput {
  sourceUri: string;
  /** 作成先の親ディレクトリ。 */
  parentDir: string;
  workspaceName: string;
  /** 出力リポジトリのフォルダ名（省略時は URI から推測）。 */
  repoDirName?: string;
  signal?: AbortSignal;
  /** clone の進捗（標準エラー出力）。 */
  onProgress?: (text: string) => void;
  /** 入力の確認を終え、ワークスペースのフォルダを作って取り込みを始めた時点で呼ぶ。 */
  onStarted?: (root: string) => void;
  /** 初期レシピで書き換え対象にするブランチ（省略時はすべて。存在しないものは除き、警告を記録する）。 */
  branches?: readonly string[];
}

/** WorkspaceService の依存。 */
export interface WorkspaceServiceDeps {
  git: GitCli;
  getGitEnvironment: () => Promise<GitEnvironment>;
  recent: RecentWorkspaces;
  appVersion: string;
  now: () => Date;
  newId: () => string;
}

/**
 * 1. 処理名: 空ディレクトリの確保
 * 2. 処理概要: ディレクトリがなければ作り、あって空でなければエラーとする。
 * 3. 実装理由: 既存のファイルを上書きしないため（docs/specs/workspace-and-session.md 第4節）。
 * @param path ディレクトリ
 */
async function ensureEmptyDirectory(path: string): Promise<void> {
  const entries = await readdir(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  if (entries.length > 0) {
    throw new WorkspaceError('WORKSPACE_NOT_EMPTY', `指定したフォルダは空ではありません: ${path}`);
  }
  await mkdir(path, { recursive: true });
}

/**
 * 1. 処理名: ディレクトリの存在確認
 * 2. 処理概要: パスが存在するディレクトリかを判定する。
 * 3. 実装理由: 存在しない入力元（clone が標準エラー出力付きで失敗する）に対して、作業ツリーの判定を行わないため。
 * @param path パス
 * @returns ディレクトリなら true
 */
async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * 1. 処理名: 例外のワークスペース操作エラーへの変換
 * 2. 処理概要: git の失敗・中断・その他の例外を、種別と標準エラー出力を持つエラーへ変換する。
 * 3. 実装理由: 取り込み失敗の理由を一様な形で記録・通知するため。
 * @param error 例外
 * @param workspaceDir 対象ワークスペース
 * @returns ワークスペース操作エラー
 */
function toWorkspaceError(error: unknown, workspaceDir: string): WorkspaceError {
  if (error instanceof WorkspaceError)
    return new WorkspaceError(error.code, error.message, { ...error.detail, workspaceDir });
  if (error instanceof GitAbortedError)
    return new WorkspaceError('CANCELLED', '取り込みを中断しました', { workspaceDir });
  if (error instanceof GitCommandError) {
    return new WorkspaceError('CLONE_FAILED', 'リポジトリを取り込めませんでした', {
      stderr: error.stderr,
      workspaceDir,
    });
  }
  return new WorkspaceError('OUTPUT_INIT_FAILED', error instanceof Error ? error.message : String(error), {
    workspaceDir,
  });
}

/**
 * 1. 処理名: ワークスペース管理サービス
 * 2. 処理概要: ワークスペースの作成（入力元の取り込み・出力リポジトリの初期化）・再開・破棄を行う。
 * 3. 実装理由: 入力元を変更せず、origin のない出力リポジトリと自己完結したセッションを作るため
 *    （docs/specs/workspace-and-session.md）。
 */
export class WorkspaceService {
  /**
   * 1. 処理名: ワークスペース管理サービスの生成
   * 2. 処理概要: git・環境検出・最近の一覧・時刻・ID 生成の依存を保持する。
   * 3. 実装理由: 外部への依存を差し替えてテストできるようにするため。
   * @param deps 依存
   */
  constructor(private readonly deps: WorkspaceServiceDeps) {}

  /**
   * 1. 処理名: ワークスペースの作成
   * 2. 処理概要: 入力を検証し、ワークスペースとセッション（INITIALIZING）を作ってから入力元を取り込み、PLANNING へ遷移する。
   *    取り込みに失敗した場合は FAILED（段階 initializing）として記録し、エラーを投げる。
   * 3. 実装理由: 認証情報を含む URI や空でないフォルダを、何も保存せずに拒否するため。
   * @param input 作成の入力
   * @returns 開いたワークスペース
   */
  async create(input: CreateWorkspaceInput): Promise<OpenedWorkspace> {
    const source = parseSourceUri(input.sourceUri);
    if (!source.ok) throw new WorkspaceError('INVALID_URI', source.message);
    const repoDirName = input.repoDirName ?? inferRepoName(source.uri);
    const nameProblem = folderNameProblem(input.workspaceName, false) ?? folderNameProblem(repoDirName, true);
    if (nameProblem) throw new WorkspaceError('INVALID_NAME', nameProblem);
    const environment = await this.deps.getGitEnvironment();
    if (environment.status !== 'ok') throw new WorkspaceError('GIT_UNAVAILABLE', 'git を利用できません');
    const root = resolve(input.parentDir, input.workspaceName);
    await ensureEmptyDirectory(root);
    const layout = workspaceLayout(root, repoDirName);
    await mkdir(layout.scriptDir, { recursive: true });
    const logger = await ExecutionLogger.open(layout.executionLog, this.deps.now);
    const store = new SessionStore(
      layout.sessionFile,
      this.initialSession(source, environment.raw, repoDirName),
      logger,
      this.deps.now,
    );
    await store.save();
    input.onStarted?.(root);
    try {
      const notices = await this.importSource({ layout, store, logger, notices: {} }, input);
      await this.touchRecent(root, store.current);
      return { layout, store, logger, notices };
    } catch (error) {
      const failure = toWorkspaceError(error, root);
      await this.failInitialization(store, failure);
      await this.touchRecent(root, store.current);
      throw failure;
    }
  }

  /**
   * 1. 処理名: 初期セッションの作成
   * 2. 処理概要: INITIALIZING 状態で、入力元の情報（取り込み前の暫定値）と既定の設定を持つセッションを作る。
   * 3. 実装理由: 取り込み中に強制終了しても、ワークスペースとして開いて破棄できるようにするため。
   * @param source 入力 URI の解析結果
   * @param gitVersion git の版数表記
   * @param repoDirName 出力リポジトリのフォルダ名
   * @returns 初期セッション
   */
  private initialSession(source: ParsedSource, gitVersion: string, repoDirName: string): SessionFile {
    const at = this.deps.now().toISOString();
    return {
      schemaVersion: SESSION_SCHEMA_VERSION,
      appVersion: this.deps.appVersion,
      sessionId: this.deps.newId(),
      createdAt: at,
      updatedAt: at,
      state: 'INITIALIZING',
      stateChangedAt: at,
      source: {
        uri: source.uri,
        uriKind: source.kind,
        objectFormat: 'sha1',
        defaultBranch: null,
        importedAt: at,
        gitVersion,
        refsSnapshot: { heads: {}, tags: [] },
      },
      workspace: { repoDirName },
      recipe: createDefaultRecipe([]),
      verification: createDefaultVerificationConfig(),
      replay: null,
      result: null,
      lastError: null,
    };
  }

  /**
   * 1. 処理名: 入力元の取り込み
   * 2. 処理概要: clone --mirror・ミラーの検査・出力リポジトリの初期化を行い、参照スナップショットと既定レシピを付けて PLANNING へ遷移する。
   * 3. 実装理由: 取り込みの各段階を順に行い、どの段階の失敗も同じ方法で FAILED へ記録するため。
   * @param workspace 作成中のワークスペース
   * @param input 作成の入力
   * @returns 取り込み時の通知
   */
  private async importSource(workspace: OpenedWorkspace, input: CreateWorkspaceInput): Promise<WorkspaceNotices> {
    const { layout, store } = workspace;
    const { source } = store.current;
    const notices: WorkspaceNotices = {};
    if (source.uriKind === 'local' && (await isDirectory(source.uri))) {
      notices.dirtySource = (await readWorkingTreeStatus(this.deps.git, source.uri)) === 'dirty';
    }
    await this.cloneMirror(workspace, input);
    const mirror = await this.inspectMirror(layout.sourceMirror);
    await this.initOutputRepo(layout, mirror.defaultBranch ?? 'main');
    const branches = await this.initialBranches(
      workspace,
      Object.keys(mirror.refsSnapshot.heads).sort(),
      input.branches,
    );
    await store.transition('PLANNING', {
      patch: (session) => ({
        ...session,
        source: { ...session.source, ...mirror, importedAt: this.deps.now().toISOString() },
        recipe: createDefaultRecipe(branches),
      }),
    });
    return notices;
  }

  /**
   * 1. 処理名: 初期の対象ブランチ
   * 2. 処理概要: 指定されたブランチのうち取り込んだものを対象にする。存在しない名前は除いて警告を記録し、
   *    指定がない・1つも残らない場合はすべてのブランチを対象にする。
   * 3. 実装理由: 取り込みの後で指定の誤りに気付いても、時間のかかる clone をやり直さずに済ませるため
   *    （docs/specs/mcp-interface.md 4.1 workspace_create の branches）。
   * @param workspace 作成中のワークスペース
   * @param heads 取り込んだブランチ
   * @param requested 指定されたブランチ
   * @returns 対象にするブランチ
   */
  private async initialBranches(
    workspace: OpenedWorkspace,
    heads: string[],
    requested: readonly string[] | undefined,
  ): Promise<string[]> {
    if (!requested) return heads;
    const known = requested.filter((branch) => heads.includes(branch));
    const unknown = requested.filter((branch) => !heads.includes(branch));
    if (unknown.length > 0) {
      await workspace.logger.append({
        kind: 'app',
        level: 'warn',
        message: `指定されたブランチが見つかりません: ${unknown.join(', ')}`,
      });
    }
    return known.length > 0 ? known : heads;
  }

  /**
   * 1. 処理名: ミラーの作成
   * 2. 処理概要: `clone --mirror`（ローカルは `--no-hardlinks`）を実行し、開始・出力・終了を実行ログへ記録する。
   * 3. 実装理由: 入力元と独立した読み取り専用のミラーを作り、進捗と失敗理由を残すため。
   * @param workspace 作成中のワークスペース
   * @param input 作成の入力
   */
  private async cloneMirror(workspace: OpenedWorkspace, input: CreateWorkspaceInput): Promise<void> {
    const { layout, store, logger } = workspace;
    const { source } = store.current;
    const args = [
      'clone',
      '--mirror',
      '--progress',
      ...(source.uriKind === 'local' ? ['--no-hardlinks'] : []),
      '--',
      source.uri,
      layout.sourceMirror,
    ];
    const runId = this.deps.newId();
    const started = Date.now();
    await logger.append({ kind: 'git_start', runId, args, cwd: layout.root });
    const onStderr = (chunk: Buffer): void => {
      const text = chunk.toString('utf8');
      input.onProgress?.(text);
      void logger.append({ kind: 'output', runId, stream: 'stderr', text });
    };
    const end = { kind: 'run_end' as const, runId, signal: null, timedOut: false };
    try {
      await this.deps.git.run(args, { cwd: layout.root, onStderr, ...(input.signal ? { signal: input.signal } : {}) });
      await logger.append({ ...end, exitCode: 0, killedByUser: false, durationMs: Date.now() - started });
    } catch (error) {
      const exitCode = error instanceof GitCommandError ? error.exitCode : null;
      const killedByUser = error instanceof GitAbortedError;
      await logger.append({ ...end, exitCode, killedByUser, durationMs: Date.now() - started });
      throw error;
    }
  }

  /**
   * 1. 処理名: ミラーの検査
   * 2. 処理概要: オブジェクト形式（SHA-256 は非対応）・shallow・ブランチの有無を検査し、参照スナップショットと既定ブランチを返す。
   * 3. 実装理由: 初版で扱えないリポジトリを PLANNING へ進ませないため（docs/specs/workspace-and-session.md 3.2）。
   * @param mirror ミラーのパス
   * @returns 入力元の情報（取り込み結果）
   */
  private async inspectMirror(
    mirror: string,
  ): Promise<Pick<SourceInfo, 'objectFormat' | 'defaultBranch' | 'refsSnapshot'>> {
    const { git } = this.deps;
    if ((await readObjectFormat(git, mirror)) === 'sha256') {
      throw new WorkspaceError('UNSUPPORTED_OBJECT_FORMAT', 'SHA-256 形式のリポジトリには対応していません');
    }
    if (await isShallowRepository(git, mirror)) {
      throw new WorkspaceError('SHALLOW_REPOSITORY', '履歴の一部しかない（shallow）リポジトリには対応していません');
    }
    const snapshot = await readRefsSnapshot(git, mirror);
    if (Object.keys(snapshot.heads).length === 0) throw new WorkspaceError('NO_BRANCHES', 'ブランチがありません');
    const head = await readDefaultBranch(git, mirror);
    return {
      objectFormat: 'sha1',
      defaultBranch: head !== null && Object.hasOwn(snapshot.heads, head) ? head : null,
      refsSnapshot: { heads: snapshot.heads, tags: snapshot.tags },
    };
  }

  /**
   * 1. 処理名: 出力リポジトリの初期化
   * 2. 処理概要: `git init` とローカル設定の書き込みを行い、空の hooks ディレクトリを作って、リモートが空であることを確認する。
   * 3. 実装理由: origin を設定しない出力リポジトリを作り、global 設定の影響（改行変換・hook）を受けないようにするため。
   * @param layout ワークスペースのパス
   * @param branch 初期ブランチ名
   */
  private async initOutputRepo(layout: WorkspaceLayout, branch: string): Promise<void> {
    await initOutputRepository(this.deps.git, layout, branch);
    if ((await new OutputRepo(this.deps.git, layout.outputRepo).remotes()).length > 0) {
      throw new WorkspaceError('REMOTE_NOT_EMPTY', '出力リポジトリにリモートが設定されています');
    }
  }

  /**
   * 1. 処理名: 初期化失敗の記録
   * 2. 処理概要: セッションを FAILED（段階 initializing）へ遷移させ、エラー種別・メッセージ・標準エラー出力を記録する。
   * 3. 実装理由: 再起動後も失敗理由を表示し、破棄を選べるようにするため。
   * @param store セッション保存器
   * @param failure エラー
   */
  private async failInitialization(store: SessionStore, failure: WorkspaceError): Promise<void> {
    await store.transition('FAILED', {
      patch: (session) => ({
        ...session,
        lastError: {
          code: failure.code,
          message: failure.message,
          ...(failure.stderr === undefined ? {} : { stderr: failure.stderr }),
          stage: 'initializing',
          at: this.deps.now().toISOString(),
        },
      }),
    });
  }

  /**
   * 1. 処理名: 最近の一覧の更新
   * 2. 処理概要: ワークスペースのパス・状態・進捗を最近の一覧の先頭へ記録する。
   * 3. 実装理由: スタート画面から再開できるようにするため。
   * @param root ワークスペースのパス
   * @param session セッション
   * @returns 記録完了
   */
  private touchRecent(root: string, session: SessionFile): Promise<void> {
    return this.deps.recent.touch(
      this.withRecentStatus({ path: root, openedAt: this.deps.now().toISOString() }, session),
    );
  }

  /**
   * 一覧を開いた時点の状態と進捗を、保存済みセッションから補う。
   * @param entry 最近開いたワークスペース
   * @returns 最新の状態を反映した項目。読み出せない場合は保存済みの項目
   */
  async refreshRecentStatus(entry: RecentWorkspace): Promise<RecentWorkspace> {
    try {
      return this.withRecentStatus(entry, await this.readSession(entry.path));
    } catch {
      return entry;
    }
  }

  /**
   * 最近開いた日時を保持し、セッションの状態と進捗を一覧用に整える。
   * @param entry ワークスペースのパスと開いた日時
   * @param session セッション
   * @returns 一覧用の項目
   */
  private withRecentStatus(entry: Pick<RecentWorkspace, 'path' | 'openedAt'>, session: SessionFile): RecentWorkspace {
    return {
      ...entry,
      state: session.state,
      progress: session.replay
        ? { confirmed: session.replay.confirmedCount, total: session.replay.totalCommits }
        : null,
    };
  }

  /**
   * 1. 処理名: session.json の読み込み
   * 2. 処理概要: session.json を読み、構造を検査する。ないときは SESSION_NOT_FOUND、壊れているときは SESSION_CORRUPT とする。
   * 3. 実装理由: 破損したセッションでクラッシュせずにエラーを通知するため。
   * @param root ワークスペースのパス
   * @returns セッション
   */
  private async readSession(root: string): Promise<SessionFile> {
    try {
      return parseSessionFile(await readJsonFile(workspaceLayout(root, '').sessionFile));
    } catch (error) {
      if (error instanceof JsonFileError && error.code === 'NOT_FOUND') {
        throw new WorkspaceError('SESSION_NOT_FOUND', 'ワークスペースではありません（session.json がありません）');
      }
      if (error instanceof JsonFileError || error instanceof SessionFormatError) {
        throw new WorkspaceError('SESSION_CORRUPT', `session.json を読み込めません: ${error.message}`);
      }
      throw error;
    }
  }

  /**
   * 1. 処理名: ワークスペースを開く
   * 2. 処理概要: session.json を読み、JSONL の末尾を修復し、強制終了した状態を復旧規則（docs/domain.md 4.1）で遷移させる。
   * 3. 実装理由: 前回の状態から安全に再開できるようにするため（docs/specs/workspace-and-session.md 3.4）。
   * @param path ワークスペースのパス
   * @returns 開いたワークスペース
   */
  async open(path: string): Promise<OpenedWorkspace> {
    const root = resolve(path);
    const session = await this.readSession(root);
    const layout = workspaceLayout(root, session.workspace.repoDirName);
    const logger = await ExecutionLogger.open(layout.executionLog, this.deps.now);
    const { records, truncatedBytes } = await readJsonl<CommitMapRecord>(layout.commitMap);
    if (truncatedBytes > 0) await repairJsonlTail(layout.commitMap);
    const store = new SessionStore(layout.sessionFile, session, logger, this.deps.now);
    await this.recover(store, records);
    await this.touchRecent(root, store.current);
    return { layout, store, logger, notices: {} };
  }

  /**
   * 1. 処理名: 強制終了からの復旧
   * 2. 処理概要: 処理中の状態のまま終了したセッションを、PAUSED_USER（リプレイ・検証中）または FAILED（初期化・最終化中）へ遷移させる。
   * 3. 実装理由: 中断地点から安全に再開する、または失敗として扱うため。
   * @param store セッション保存器
   * @param records 末尾の不完全な行を除く確定記録
   */
  private async recover(store: SessionStore, records: readonly CommitMapRecord[]): Promise<void> {
    const action = recoverStateOnOpen(store.current.state);
    const at = this.deps.now().toISOString();
    const note = '強制終了からの復旧';
    if (action.kind === 'paused_user') {
      const current = store.current.replay?.current ?? null;
      const currentConfirmed = current !== null && records.some((record) => record.origSha === current.origSha);
      await store.transition('PAUSED_USER', {
        note,
        patch: (session) => ({
          ...session,
          replay: session.replay && {
            ...session.replay,
            confirmedCount: records.length,
            current: currentConfirmed ? null : current,
            pause: { reason: 'user', recoveredFromCrash: true, at },
          },
        }),
      });
    } else if (action.kind === 'failed') {
      await store.transition('FAILED', {
        note,
        patch: (session) => ({
          ...session,
          lastError: { code: 'INTERRUPTED', message: '処理中にアプリが終了しました', stage: action.stage, at },
        }),
      });
    }
  }

  /**
   * 1. 処理名: 不要または不完全なワークスペースの削除
   * 2. 処理概要: 初期化に失敗したワークスペース（FAILED・段階 initializing）または完了済み（COMPLETED）を削除し、最近の一覧から除く。
   * 3. 実装理由: 取り込み失敗や完了後に不要となったワークスペースを利用者の選択で片付けるため。作業中のワークスペースは誤って消さない。
   * @param path ワークスペースのパス
   */
  async discard(path: string): Promise<void> {
    const root = resolve(path);
    const session = await this.readSession(root);
    const isInitFailed = session.state === 'FAILED' && session.lastError?.stage === 'initializing';
    const isCompleted = session.state === 'COMPLETED';
    if (!isInitFailed && !isCompleted) {
      throw new WorkspaceError(
        'DISCARD_NOT_ALLOWED',
        '初期化失敗または完了済みのワークスペースだけを破棄・削除できます',
      );
    }
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await this.deps.recent.remove(root);
  }
}
