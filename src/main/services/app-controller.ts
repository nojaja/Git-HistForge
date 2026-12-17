import type { AppEventName, AppEvents } from '@shared/ipc';
import type {
  CreateWorkspaceRequest,
  DryRunResult,
  ExecutionLogRecord,
  ExternalToolSettings,
  FileDiffRequest,
  OpenTarget,
  RecentWorkspace,
  RecipeIssue,
  RetryRequest,
  RewriteRecipe,
  SessionView,
  UiPreferences,
  VerificationConfig,
  VerificationIssue,
  WorktreeChange,
} from '@shared/types';
import { isBusyState, isVerificationEditable } from '../domain/session-state';
import { validateVerificationConfig } from '../domain/verification-validation';
import type { ExternalLauncher } from '../infra/external-launcher';
import type { GitCli } from '../infra/git-cli';
import { readJsonl } from '../infra/jsonl-file';
import type { ProcessTreeKiller } from '../infra/process-tree-killer';
import type { RecentWorkspaces } from '../infra/recent-workspaces';
import type { SettingsFile } from '../infra/settings-file';
import { HistoryService } from './history-service';
import { PlanService } from './plan-service';
import { ReplayService } from './replay-service';
import type { OpenedWorkspace, WorkspaceService } from './workspace-service';

/** アプリ操作のエラー種別。 */
export type AppErrorCode = 'NO_ACTIVE_WORKSPACE' | 'BUSY' | 'NOT_EDITABLE' | 'INVALID_VERIFICATION';

/**
 * 1. 処理名: アプリ操作エラー
 * 2. 処理概要: ワークスペース未選択・実行中など、操作の入口で拒否したことを表す。
 * 3. 実装理由: 各サービスのエラーと同じ形（種別・メッセージ・詳細）で画面へ返すため。
 */
export class AppError extends Error {
  /**
   * 1. 処理名: アプリ操作エラーの生成
   * 2. 処理概要: 種別・メッセージ・詳細を保持する。
   * 3. 実装理由: 検証エラーの一覧などを詳細として返すため。
   * @param code 種別
   * @param message メッセージ
   * @param details 詳細
   */
  constructor(
    readonly code: AppErrorCode,
    message: string,
    readonly details: unknown = undefined,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

/** 通知を送る関数。 */
export type EmitEvent = <E extends AppEventName>(name: E, payload: AppEvents[E]) => void;

/** AppController の依存。 */
export interface AppControllerDeps {
  git: GitCli;
  workspaces: WorkspaceService;
  recent: RecentWorkspaces;
  killer: ProcessTreeKiller;
  platform: NodeJS.Platform;
  now: () => Date;
  newId: () => string;
  launcher: ExternalLauncher;
  externalTools: SettingsFile<ExternalToolSettings>;
  uiPreferences: SettingsFile<UiPreferences>;
  emit: EmitEvent;
  /** ログ通知をまとめる間隔（ミリ秒）。 */
  logFlushMs?: number;
}

/** 開いているワークスペースと、それに結び付いたサービス。 */
interface ActiveWorkspace {
  opened: OpenedWorkspace;
  plan: PlanService;
  replay: ReplayService;
  history: HistoryService;
  unsubscribe: () => void;
}

/** ログ通知をまとめる既定の間隔（ミリ秒）。 */
const DEFAULT_LOG_FLUSH_MS = 50;

/**
 * 1. 処理名: 表示用セッション情報の組み立て
 * 2. 処理概要: セッション・ワークスペースの絶対パス・取り込み時の通知をまとめる。
 * 3. 実装理由: 画面が出力リポジトリ等のパスを表示・コピーできるようにするため。
 * @param opened 開いたワークスペース
 * @returns 表示用セッション情報
 */
function toSessionView(opened: OpenedWorkspace): SessionView {
  const { layout } = opened;
  return {
    session: opened.store.current,
    paths: {
      root: layout.root,
      outputRepo: layout.outputRepo,
      scriptDir: layout.scriptDir,
      sourceMirror: layout.sourceMirror,
    },
    notices: opened.notices,
  };
}

/**
 * 1. 処理名: アプリ操作の入口
 * 2. 処理概要: 開いているワークスペースを1つ保持し、取り込み・計画・リプレイ・設定・外部ツールの操作を受け付ける。
 *    セッションの変更と実行ログの追記を通知として画面へ送る。
 * 3. 実装理由: GUI（IPC）と MCP が同じ入口・同じ状態確認で操作できるようにするため（docs/architecture.md 第9節）。
 */
export class AppController {
  private active: ActiveWorkspace | null = null;
  private importAbort: AbortController | null = null;
  private pendingLogs: ExecutionLogRecord[] = [];
  private logTimer: NodeJS.Timeout | null = null;
  private lastDryRun: { key: string; result: Promise<DryRunResult> } | null = null;

  /**
   * 1. 処理名: アプリ操作の入口の生成
   * 2. 処理概要: 依存を保持する。
   * 3. 実装理由: Electron に依存せずテストできるようにするため。
   * @param deps 依存
   */
  constructor(private readonly deps: AppControllerDeps) {}

  /**
   * 1. 処理名: 最近のワークスペース一覧
   * 2. 処理概要: 最近開いたワークスペースを新しい順に返す。
   * 3. 実装理由: スタート画面からワンクリックで再開できるようにするため。
   * @returns 最近のワークスペース
   */
  listRecent(): Promise<RecentWorkspace[]> {
    return this.deps.recent.list();
  }

  /**
   * 1. 処理名: ワークスペースの作成
   * 2. 処理概要: 入力元を取り込んでワークスペースを作り、開いた状態にする。進捗は通知で送る。
   * 3. 実装理由: 取り込みを中断できるよう中断シグナルを保持するため。
   * @param request 作成の要求
   * @returns 表示用セッション情報
   */
  async createWorkspace(request: CreateWorkspaceRequest): Promise<SessionView> {
    if (this.importAbort) throw new AppError('BUSY', '取り込みを実行中です');
    const abort = new AbortController();
    this.importAbort = abort;
    try {
      await this.closeWorkspace();
      const opened = await this.deps.workspaces.create({
        ...request,
        signal: abort.signal,
        onProgress: (text) => this.deps.emit('importProgress', text),
      });
      return this.activate(opened);
    } finally {
      this.importAbort = null;
    }
  }

  /**
   * 1. 処理名: 取り込みの中断
   * 2. 処理概要: 実行中の取り込みに中断を伝える（取り込みがなければ何もしない）。
   * 3. 実装理由: 時間のかかる clone を利用者が止められるようにするため。
   */
  cancelImport(): void {
    this.importAbort?.abort();
  }

  /**
   * 1. 処理名: ワークスペースを開く
   * 2. 処理概要: 開いているワークスペースを閉じてから、指定したワークスペースを開く。
   * 3. 実装理由: 同時に1つのワークスペースだけを操作するため。
   * @param path ワークスペースのパス
   * @returns 表示用セッション情報
   */
  async openWorkspace(path: string): Promise<SessionView> {
    await this.closeWorkspace();
    return this.activate(await this.deps.workspaces.open(path));
  }

  /**
   * 1. 処理名: 開いているワークスペース
   * 2. 処理概要: 開いているワークスペースの表示用情報を返す（なければ null）。
   * 3. 実装理由: 画面の再読み込み時に現在の状態を取り直すため。
   * @returns 表示用セッション情報または null
   */
  currentView(): SessionView | null {
    return this.active ? toSessionView(this.active.opened) : null;
  }

  /**
   * 1. 処理名: ワークスペースを閉じる
   * 2. 処理概要: 実行中でなければ、リプレイの実行環境を片付けて閉じる。
   * 3. 実装理由: 実行中の処理を途中で放り出さないため。
   */
  async closeWorkspace(): Promise<void> {
    const active = this.active;
    if (!active) return;
    if (isBusyState(active.opened.store.current.state))
      throw new AppError('BUSY', '処理の実行中はワークスペースを閉じられません。一時停止してから閉じてください');
    active.unsubscribe();
    await active.replay.dispose();
    await active.history.close();
    this.flushLogs();
    this.active = null;
    this.deps.emit('session', null);
  }

  /**
   * 1. 処理名: 不完全なワークスペースの破棄
   * 2. 処理概要: 初期化に失敗したワークスペースを削除する。開いている場合は先に閉じる。
   * 3. 実装理由: 取り込み失敗で残ったフォルダを片付けるため。
   * @param path ワークスペースのパス
   */
  async discardWorkspace(path: string): Promise<void> {
    if (this.active?.opened.layout.root === path) await this.closeWorkspace();
    await this.deps.workspaces.discard(path);
  }

  /**
   * 1. 処理名: レシピの検証
   * 2. 処理概要: 保存前のレシピを検証し、エラーを表示用の形で返す。
   * 3. 実装理由: 入力中にエラーバッジを表示するため（docs/specs/gui-views.md 第3節）。
   * @param recipe 編集中のレシピ
   * @returns 検証エラー
   */
  async validateRecipe(recipe: RewriteRecipe): Promise<RecipeIssue[]> {
    const validation = await this.require().plan.validate(recipe);
    return validation.errors.map((error) => ({ ...error }));
  }

  /**
   * 1. 処理名: レシピの保存
   * 2. 処理概要: 版数を確認してレシピを保存する。
   * 3. 実装理由: 外部（MCP）による更新との競合を版数で検出するため。
   * @param recipe 保存するレシピ
   * @param baseRevision 編集の基にした版数
   * @returns 保存したレシピ
   */
  saveRecipe(recipe: RewriteRecipe, baseRevision: number): Promise<RewriteRecipe> {
    return this.require().plan.saveRecipe(recipe, baseRevision);
  }

  /**
   * 1. 処理名: Dry-Run
   * 2. 処理概要: 編集中（未保存可）のレシピで影響範囲を予測する。直前と同じレシピなら前回の結果を返す。
   * 3. 実装理由: 保存前に影響を確認できるようにし、影響プレビューと予測グラフで同じ計算を繰り返さないため。
   * @param recipe 編集中のレシピ
   * @returns Dry-Run 結果
   */
  dryRun(recipe: RewriteRecipe): Promise<DryRunResult> {
    const key = JSON.stringify(recipe);
    if (this.lastDryRun?.key !== key) {
      const result = this.require().plan.dryRun(recipe);
      this.lastDryRun = { key, result };
      result.catch(() => {
        if (this.lastDryRun?.result === result) this.lastDryRun = null;
      });
    }
    return this.lastDryRun.result;
  }

  /**
   * 1. 処理名: 検証設定の検証
   * 2. 処理概要: 検証設定の問題を一覧で返す。
   * 3. 実装理由: 入力中にエラーを表示するため。
   * @param config 検証設定
   * @returns 問題の一覧
   */
  validateVerification(config: VerificationConfig): VerificationIssue[] {
    return validateVerificationConfig(config, this.deps.platform);
  }

  /**
   * 1. 処理名: 検証設定の保存
   * 2. 処理概要: 編集できる状態で、問題のない検証設定を保存する。
   * 3. 実装理由: リプレイ前と一時停止中に検証設定を変えられるようにするため（docs/specs/verification-tasks.md 第2節）。
   * @param config 検証設定
   * @returns 保存した検証設定
   */
  async saveVerification(config: VerificationConfig): Promise<VerificationConfig> {
    const { store } = this.require().opened;
    if (!isVerificationEditable(store.current.state))
      throw new AppError('NOT_EDITABLE', `状態 ${store.current.state} では検証設定を変更できません`);
    const issues = this.validateVerification(config);
    if (issues.length > 0) throw new AppError('INVALID_VERIFICATION', '検証設定にエラーがあります', issues);
    const saved = await store.update((session) => ({ ...session, verification: config }));
    return saved.verification;
  }

  /**
   * 1. 処理名: リプレイ操作の取得
   * 2. 処理概要: 開いているワークスペースのリプレイサービスを返す。
   * 3. 実装理由: リプレイの各操作（開始・介入・最終化）を IPC からそのまま呼べるようにするため。
   * @returns リプレイサービス
   */
  replay(): ReplayService {
    return this.require().replay;
  }

  /**
   * 1. 処理名: 履歴表示の取得
   * 2. 処理概要: 開いているワークスペースの履歴表示サービスを返す。
   * 3. 実装理由: 履歴グラフ・比較・差分の操作を IPC からそのまま呼べるようにするため。
   * @returns 履歴表示サービス
   */
  history(): HistoryService {
    return this.require().history;
  }

  /**
   * 1. 処理名: 外部ツールで差分を開く
   * 2. 処理概要: 両側の blob を読むリポジトリを決め、git difftool で開く。
   * 3. 実装理由: 読み取り専用差分では足りない場合に、利用者の差分ツールで確認できるようにするため。
   * @param request 差分の要求
   */
  async openExternalDiff(request: FileDiffRequest): Promise<void> {
    const history = this.history();
    await this.deps.launcher.openBlobDiff(
      {
        repo: history.repositoryFor(request.viewId, request.before),
        blob: request.before.blob,
        path: request.before.path,
      },
      {
        repo: history.repositoryFor(request.viewId, request.after),
        blob: request.after.blob,
        path: request.after.path,
      },
    );
  }

  /**
   * 1. 処理名: やり直し
   * 2. 処理概要: 画面の要求をリプレイサービスのやり直しへ渡す。
   * 3. 実装理由: 取り込むファイルの選択とメタデータ編集を受け付けるため。
   * @param request やり直しの要求
   * @returns 完了
   */
  retry(request: RetryRequest): Promise<void> {
    return this.replay().retryWithChanges({ files: request.files, edit: request.edit });
  }

  /**
   * 1. 処理名: 作業ツリーの変更一覧
   * 2. 処理概要: 一時停止中の出力リポジトリの変更ファイルを返す。
   * 3. 実装理由: 手動介入パネルの変更ファイル一覧を表示するため。
   * @returns 変更一覧
   */
  worktreeChanges(): Promise<WorktreeChange[]> {
    return this.replay().worktreeChanges();
  }

  /**
   * 1. 処理名: 実行ログの読み込み
   * 2. 処理概要: 実行ログの末尾から指定件数を返す。
   * 3. 実装理由: ワークスペースを開いた直後にログビューアへ直近のログを表示するため。
   * @param limit 最大件数
   * @returns 実行ログ（古い順）
   */
  async readLog(limit: number): Promise<ExecutionLogRecord[]> {
    const { records } = await readJsonl<ExecutionLogRecord>(this.require().opened.layout.executionLog);
    return records.slice(-Math.max(0, limit));
  }

  /**
   * 1. 処理名: 外部ツールで開く
   * 2. 処理概要: ワークスペース・出力リポジトリ・script フォルダを、エディタまたはファイラーで開く。
   * 3. 実装理由: 手動修正と結果確認をアプリ外のツールで行えるようにするため。
   * @param target 開く対象
   * @param tool エディタまたはファイラー
   */
  async open(target: OpenTarget, tool: 'editor' | 'folder'): Promise<void> {
    const paths = toSessionView(this.require().opened).paths;
    const path = { workspace: paths.root, outputRepo: paths.outputRepo, scriptDir: paths.scriptDir }[target];
    if (tool === 'editor') await this.deps.launcher.openInEditor(path);
    else await this.deps.launcher.openPath(path);
  }

  /**
   * 1. 処理名: 外部ツール設定の取得
   * 2. 処理概要: 保存済みの外部ツール設定を返す。
   * 3. 実装理由: 設定ダイアログに現在値を表示するため。
   * @returns 外部ツール設定
   */
  externalTools(): Promise<ExternalToolSettings> {
    return this.deps.externalTools.read();
  }

  /**
   * 1. 処理名: 外部ツール設定の保存
   * 2. 処理概要: 外部ツール設定を正規化して保存する。
   * 3. 実装理由: 設定ダイアログの変更を保持するため。
   * @param settings 外部ツール設定
   * @returns 保存した設定
   */
  saveExternalTools(settings: ExternalToolSettings): Promise<ExternalToolSettings> {
    return this.deps.externalTools.write(settings);
  }

  /**
   * 1. 処理名: 表示設定の取得
   * 2. 処理概要: 保存済みの表示設定を返す。
   * 3. 実装理由: 履歴グラフの列設定を再起動後も保つため。
   * @returns 表示設定
   */
  uiPreferences(): Promise<UiPreferences> {
    return this.deps.uiPreferences.read();
  }

  /**
   * 1. 処理名: 表示設定の保存
   * 2. 処理概要: 表示設定を正規化して保存する。
   * 3. 実装理由: 列の表示切替・幅変更を保持するため。
   * @param preferences 表示設定
   * @returns 保存した設定
   */
  saveUiPreferences(preferences: UiPreferences): Promise<UiPreferences> {
    return this.deps.uiPreferences.write(preferences);
  }

  /**
   * 1. 処理名: 終了処理
   * 2. 処理概要: 取り込みを中断し、実行中のリプレイに一時停止を求めてからワークスペースを閉じ、一時ファイルを消す。
   * 3. 実装理由: アプリ終了時にプロセス・一時ファイルを残さず、次回再開できる状態で終えるため。
   */
  async shutdown(): Promise<void> {
    this.cancelImport();
    const active = this.active;
    if (active) {
      active.replay.requestPause();
      active.unsubscribe();
      await active.replay.dispose();
      await active.history.close();
      this.flushLogs();
      this.active = null;
    }
    await this.deps.launcher.cleanup();
  }

  /**
   * 1. 処理名: ワークスペースを有効にする
   * 2. 処理概要: 計画・リプレイのサービスを作り、セッション変更とログ追記の通知を購読する。
   * 3. 実装理由: 操作の入口にかかわらず状態の変化を画面へ届けるため。
   * @param opened 開いたワークスペース
   * @returns 表示用セッション情報
   */
  private activate(opened: OpenedWorkspace): SessionView {
    const { git, killer, platform, now, newId } = this.deps;
    const unsubscribeSession = opened.store.subscribe(() => this.deps.emit('session', toSessionView(opened)));
    const unsubscribeLog = opened.logger.subscribe((record) => this.queueLog(record));
    const plan = new PlanService({ git, workspace: opened });
    this.lastDryRun = null;
    this.active = {
      opened,
      plan,
      replay: new ReplayService({ git, workspace: opened, killer, platform, now, newId }),
      history: new HistoryService({ git, workspace: opened, plan, predict: (recipe) => this.dryRun(recipe) }),
      unsubscribe: () => {
        unsubscribeSession();
        unsubscribeLog();
      },
    };
    const view = toSessionView(opened);
    this.deps.emit('session', view);
    return view;
  }

  /**
   * 1. 処理名: 開いているワークスペースの取得
   * 2. 処理概要: 開いているワークスペースを返す。なければエラーとする。
   * 3. 実装理由: ワークスペースが必要な操作の前提確認を1か所にまとめるため。
   * @returns 開いているワークスペース
   */
  private require(): ActiveWorkspace {
    if (!this.active) throw new AppError('NO_ACTIVE_WORKSPACE', 'ワークスペースを開いていません');
    return this.active;
  }

  /**
   * 1. 処理名: ログ通知の予約
   * 2. 処理概要: 追記された記録をためておき、一定間隔でまとめて通知する。
   * 3. 実装理由: 検証タスクの大量の出力で画面への通知が詰まらないようにするため。
   * @param record 追記された記録
   */
  private queueLog(record: ExecutionLogRecord): void {
    this.pendingLogs.push(record);
    this.logTimer ??= setTimeout(() => this.flushLogs(), this.deps.logFlushMs ?? DEFAULT_LOG_FLUSH_MS);
  }

  /**
   * 1. 処理名: ログ通知の送信
   * 2. 処理概要: ためている記録をまとめて通知する。
   * 3. 実装理由: ワークスペースを閉じる前に残りのログを送り切るため。
   */
  private flushLogs(): void {
    if (this.logTimer) clearTimeout(this.logTimer);
    this.logTimer = null;
    if (this.pendingLogs.length === 0) return;
    const records = this.pendingLogs;
    this.pendingLogs = [];
    this.deps.emit('log', records);
  }
}
