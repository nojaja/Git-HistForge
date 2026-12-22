import type { AppEventName, AppEvents } from '@shared/ipc';
import type {
  CreateWorkspaceRequest,
  DryRunProgress,
  DryRunResult,
  ExecutionLogEvent,
  ExecutionLogRecord,
  ExternalToolSettings,
  FileDiffRequest,
  OpenTarget,
  OpenTool,
  PathSearchRequest,
  PathSearchResult,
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
import type { IntegrationPreview } from '@shared/types/history';
import type {
  HistoryIntegrationRequest,
  IntegrationSource,
  SourcePullResult,
  SourcePullTarget,
} from '@shared/types/integration';
import { isBusyState, isVerificationEditable } from '../domain/session-state';
import { validateVerificationConfig } from '../domain/verification-validation';
import type { ExternalLauncher } from '../infra/external-launcher';
import type { GitCli } from '../infra/git-cli';
import { readJsonl } from '../infra/jsonl-file';
import type { ProcessTreeKiller } from '../infra/process-tree-killer';
import type { RecentWorkspaces } from '../infra/recent-workspaces';
import type { SettingsFile } from '../infra/settings-file';
import { HistoryIntegrationService } from './history-integration-service';
import { HistoryService } from './history-service';
import { OperationQueue, type QueuedOperation } from './operation-queue';
import { PlanService } from './plan-service';
import { executeReplayCommand, type ReplayCommand } from './replay-commands';
import { resetReplayOutput } from './replay-reset';
import { ReplayService } from './replay-service';
import { SourcePullService } from './source-pull-service';
import type { OpenedWorkspace, WorkspaceService } from './workspace-service';

/** アプリ操作のエラー種別。 */
export type AppErrorCode =
  'NO_ACTIVE_WORKSPACE' | 'BUSY' | 'NOT_EDITABLE' | 'INVALID_VERIFICATION' | 'DRY_RUN_CANCELLED';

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

/** 開いているワークスペースの変化を受け取る関数（閉じた場合は null）。 */
export type SessionViewListener = (view: SessionView | null) => void;

/** 開いているワークスペースと、それに結び付いたサービス。 */
interface ActiveWorkspace {
  opened: OpenedWorkspace;
  plan: PlanService;
  replay: ReplayService;
  history: HistoryService;
  integration: HistoryIntegrationService;
  unsubscribe: () => void;
  closing: boolean;
}

/** 同じレシピに対する予測とドライランが共有する処理。 */
interface DryRunJob {
  key: string;
  abort: AbortController;
  result: Promise<DryRunResult>;
  progress: () => DryRunProgress;
}

/** 編集元の更新（Pull）で止めたドライランの理由。 */
const SOURCE_PULL_CANCELLED = '編集元を更新するため解析を停止しました';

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
  private integrationOutput: { abort: AbortController; result: Promise<string> } | null = null;
  private importAbort: AbortController | null = null;
  private pendingLogs: ExecutionLogRecord[] = [];
  private logTimer: NodeJS.Timeout | null = null;
  private lastDryRun: DryRunJob | null = null;
  private readonly dryRunJobs = new Set<DryRunJob>();
  private requestedDryRun: { requestId: number; job: DryRunJob } | null = null;
  private readonly queue = new OperationQueue();
  private readonly sessionListeners = new Set<SessionViewListener>();
  private importingPath: string | null = null;
  /** 実行中のリプレイ操作の完了（実行中の中止で、一時停止を待つために使う）。 */
  private runningReplay: Promise<void> | null = null;
  /** セッションの変化の通知回数（表示データのキャッシュを捨てる判定に使う）。 */
  private sessionChanges = 0;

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
  async listRecent(): Promise<RecentWorkspace[]> {
    const entries = await this.deps.recent.list();
    return Promise.all(entries.map((entry) => this.deps.workspaces.refreshRecentStatus(entry)));
  }

  /**
   * 1. 処理名: ワークスペースの作成
   * 2. 処理概要: 入力元を取り込んでワークスペースを作り、開いた状態にする。進捗は通知で送る。
   * 3. 実装理由: 取り込みを中断できるよう中断シグナルを保持するため。
   * @param request 作成の要求
   * @returns 表示用セッション情報
   */
  createWorkspace(request: CreateWorkspaceRequest): Promise<SessionView> {
    return this.launchCreate(request).done;
  }

  /**
   * 1. 処理名: ワークスペース作成の開始
   * 2. 処理概要: 入力を確認してワークスペースのフォルダを作り、取り込みを始めた時点で作成先のパスを返す。
   *    取り込みは続けて実行し、完了するとワークスペースを開いた状態にする（失敗は実行ログと最近の一覧に残る）。
   * 3. 実装理由: MCP の workspace_create は長時間の取り込みを待たずに戻るため（docs/specs/mcp-interface.md 5.2）。
   * @param request 作成の要求
   * @returns 作成先のワークスペースのパス
   */
  async startCreateWorkspace(request: CreateWorkspaceRequest): Promise<string> {
    const operation = this.launchCreate(request);
    operation.done.catch(() => undefined);
    await operation.started;
    return this.importingPath ?? (await operation.done).paths.root;
  }

  /**
   * 1. 処理名: 取り込み中のワークスペース
   * 2. 処理概要: 取り込み中ならそのワークスペースのパスを返す（なければ null）。
   * 3. 実装理由: 取り込み中（まだ開いていない）の状態を MCP の session_get で返すため。
   * @returns 取り込み中のワークスペースのパス
   */
  importingWorkspace(): string | null {
    return this.importingPath;
  }

  /**
   * 1. 処理名: ワークスペース作成のキュー投入
   * 2. 処理概要: 取り込み中でなければ、開いているワークスペースを閉じて新しいワークスペースを作る操作をキューに入れる。
   *    フォルダを作って取り込みを始めた時点で順番を譲る。
   * 3. 実装理由: 取り込みの間も一時停止以外の変更操作や参照を受け付けるため（取り込み中の切り替えは BUSY）。
   * @param request 作成の要求
   * @returns 開始と完了の通知
   */
  private launchCreate(request: CreateWorkspaceRequest): QueuedOperation<SessionView> {
    this.assertNotImporting();
    let markStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    return this.queue.launch(
      async () => {
        this.assertNotImporting();
        const abort = new AbortController();
        this.importAbort = abort;
        try {
          await this.closeActive();
          const opened = await this.deps.workspaces.create({
            ...request,
            signal: abort.signal,
            onProgress: (text) => this.deps.emit('importProgress', text),
            onStarted: (root) => {
              this.importingPath = root;
              markStarted();
            },
          });
          return this.activate(opened);
        } finally {
          this.importAbort = null;
          this.importingPath = null;
        }
      },
      () => started,
    );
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
   * 2. 処理概要: 指定したワークスペースを開き、完了済みの作り直しを求められた場合は出力を初期化する。
   * 3. 実装理由: 同時に1つのワークスペースだけを操作するため。
   * @param path ワークスペースのパス
   * @param rebuild 完了済みワークスペースを計画から作り直す場合は true
   * @returns 表示用セッション情報
   */
  openWorkspace(path: string, rebuild = false): Promise<SessionView> {
    return this.queue.run(async () => {
      this.assertNotImporting();
      await this.closeActive();
      const opened = await this.deps.workspaces.open(path);
      if (rebuild) {
        if (opened.store.current.state !== 'COMPLETED')
          throw new AppError('NOT_EDITABLE', '完了済みのワークスペースを選んでください');
        await resetReplayOutput(this.deps.git, opened);
      }
      return this.activate(opened);
    });
  }

  /**
   * 1. 処理名: 取り込み中の拒否
   * 2. 処理概要: 取り込みの実行中なら BUSY とする。
   * 3. 実装理由: 取り込み中にワークスペースを切り替えて取り込みを放り出さないため。
   */
  private assertNotImporting(): void {
    if (this.importAbort) throw new AppError('BUSY', '取り込みを実行中です');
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
   * @returns 完了
   */
  closeWorkspace(): Promise<void> {
    return this.queue.run(() => this.closeActive());
  }

  /**
   * 1. 処理名: 開いているワークスペースを閉じる（キューの中から）
   * 2. 処理概要: 実行中でなければ、リプレイの実行環境を片付けて閉じる。
   * 3. 実装理由: 作成・切り替えの操作の中から、キューを二重に待たずに閉じるため。
   * @returns 完了
   */
  private async closeActive(): Promise<void> {
    const active = this.active;
    if (!active) return;
    if (isBusyState(active.opened.store.current.state))
      throw new AppError('BUSY', '処理の実行中はワークスペースを閉じられません。一時停止してから閉じてください');
    active.closing = true;
    await this.stopDryRuns();
    active.unsubscribe();
    await active.replay.dispose();
    await active.history.close();
    this.flushLogs();
    this.active = null;
    this.publishSession(null);
  }

  /**
   * 1. 処理名: 不完全なワークスペースの破棄
   * 2. 処理概要: 初期化に失敗したワークスペースを削除する。開いている場合は先に閉じる。
   * 3. 実装理由: 取り込み失敗で残ったフォルダを片付けるため。
   * @param path ワークスペースのパス
   * @returns 完了
   */
  discardWorkspace(path: string): Promise<void> {
    return this.queue.run(async () => {
      if (this.active?.opened.layout.root === path) await this.closeActive();
      await this.deps.workspaces.discard(path);
    });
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
   * 1. 処理名: 履歴内のパスの検索
   * 2. 処理概要: 元の履歴に現れたファイルのパスを検索する。
   * 3. 実装理由: ファイル削除タブで削除対象を探すため（docs/specs/gui-views.md 2.2）。
   * @param request 検索語と上限件数
   * @returns 検索結果
   */
  searchPaths(request: PathSearchRequest): Promise<PathSearchResult> {
    return this.require().plan.searchPaths(request);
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
    return this.queue.run(() => this.require().plan.saveRecipe(recipe, baseRevision));
  }

  /**
   * 1. 処理名: レシピの一部変更
   * 2. 処理概要: 保存済みのレシピに変更を加え、版数を確認して保存する。
   * 3. 実装理由: MCP のルール設定ツールが、対象の項目だけを丸ごと置き換えるため（docs/specs/mcp-interface.md 4.2）。
   * @param baseRevision 呼び出し側が最後に読んだ版数
   * @param change 変更
   * @returns 保存したレシピ
   */
  updateRecipe(baseRevision: number, change: (recipe: RewriteRecipe) => RewriteRecipe): Promise<RewriteRecipe> {
    return this.queue.run(() => {
      const { plan, opened } = this.require();
      return plan.saveRecipe(change(structuredClone(opened.store.current.recipe)), baseRevision);
    });
  }

  /**
   * 1. 処理名: 統合用編集元の追加
   * 2. 処理概要: 計画で使用できるローカルリポジトリを登録する。
   * 3. 実装理由: セッション変更をリプレイ等と直列に処理するため。
   * @param path ローカルリポジトリ
   * @returns 登録情報
   */
  addIntegrationSource(path: string): Promise<IntegrationSource> {
    return this.queue.run(() => this.require().integration.addSource(path));
  }

  /**
   * 1. 処理名: 追加編集元の削除
   * 2. 処理概要: 計画中の登録と作業用ミラーを削除する。
   * 3. 実装理由: 他の変更操作と直列に反映するため。
   * @param id 追加編集元 ID
   * @returns 削除の完了
   */
  removeIntegrationSource(id: string): Promise<void> {
    return this.queue.run(async () => {
      const active = this.require();
      await this.stopDryRuns();
      await active.history.closeAdditionalSource(id);
      await active.integration.removeSource(id);
    });
  }

  /**
   * 1. 処理名: 編集元の更新（Pull）
   * 2. 処理概要: 編集元のミラーへ参照元の更新を取り込む。ミラーの参照を変える場合に限り、反映の直前に
   *    実行中のドライランを止め、反映後に計画・履歴のサービスを作り直す。
   * 3. 実装理由: 取り込み前の DAG や参照のキャッシュを更新後の計画・予測に使わず、変化がない場合や失敗した場合は
   *    開いている履歴ビューと実行中の解析をそのまま使えるようにするため。
   * @param target 更新する編集元
   * @returns 更新結果
   */
  pullSource(target: SourcePullTarget): Promise<SourcePullResult> {
    return this.queue.run(async () => {
      const active = this.require();
      if (active.opened.store.current.state !== 'PLANNING')
        throw new AppError('NOT_EDITABLE', '計画中のみ編集元を更新できます');
      if (this.integrationOutput !== null) throw new AppError('BUSY', '統合の出力中は編集元を更新できません');
      let touched = false;
      try {
        return await new SourcePullService(this.deps.git, active.opened).pull(target, {
          beforeApply: async () => {
            touched = true;
            await this.stopDryRuns(SOURCE_PULL_CANCELLED);
          },
        });
      } finally {
        if (touched && this.active === active) await this.rebuildServices(active);
      }
    });
  }

  /**
   * 1. 処理名: 計画・履歴のサービスの作り直し
   * 2. 処理概要: 履歴の読み出しとリプレイの実行環境を片付け、同じワークスペースでサービスを作り直す。
   *    履歴ビューの ID は作り直す前の続きから発行する。
   * 3. 実装理由: 更新前のミラーの DAG・参照のキャッシュを使わず、画面が持つ古いビュー ID を別のビューとして解決しないため。
   * @param active 作り直すワークスペース
   */
  private async rebuildServices(active: ActiveWorkspace): Promise<void> {
    const firstViewId = active.history.pendingViewId;
    active.unsubscribe();
    await active.replay.dispose();
    await active.history.close();
    this.activate(active.opened, firstViewId);
  }

  /**
   * 1. 処理名: 通常のリプレイで行う統合の設定
   * 2. 処理概要: 予測上の A と追加編集元をつなぐ設定を保存する。
   * 3. 実装理由: レシピと同じドライラン・リプレイの流れから使えるようにするため。
   * @param request 統合設定
   * @returns 保存の完了
   */
  configureIntegration(request: HistoryIntegrationRequest): Promise<void> {
    return this.queue.run(() => this.require().integration.configure(request));
  }

  /**
   * 1. 処理名: 統合のドライランと保存
   * 2. 処理概要: 統合範囲を検査して現在の計画に保存する。
   * 3. 実装理由: 検査と保存を一つの操作にして途中の計画を残さないため。
   * @param request 統合設定
   * @returns 履歴の予測
   */
  saveIntegration(request: HistoryIntegrationRequest): Promise<IntegrationPreview> {
    return this.queue.run(() => this.require().integration.savePlan(request));
  }

  /**
   * 1. 処理名: 保存済み統合の出力
   * 2. 処理概要: 計画済みの統合ブランチを独立したリポジトリに出力する。
   * 3. 実装理由: 出力中に別の計画へ切り替わらないようにするため。
   * @returns 出力リポジトリのパス
   */
  publishIntegration(): Promise<string> {
    if (this.integrationOutput !== null) return this.integrationOutput.result;
    const active = this.require();
    const abort = new AbortController();
    const result = this.queue.run(() => {
      if (active !== this.active || active.closing) throw new AppError('BUSY', 'ワークスペースを切り替えています');
      return active.integration.publish(abort.signal);
    });
    this.integrationOutput = { abort, result };
    const clear = (): void => {
      this.integrationOutput = null;
    };
    void result.then(clear, clear);
    return result;
  }

  /**
   * 1. 処理名: 統合出力の中止
   * 2. 処理概要: 進行中の統合検証を止める。
   * 3. 実装理由: 出力操作の完了待ちキューを経由せずに中断するため。
   */
  cancelIntegrationOutput(): void {
    this.integrationOutput?.abort.abort(new Error('統合出力を中止しました'));
  }

  /**
   * 1. 処理名: Dry-Run
   * 2. 処理概要: 編集中（未保存可）のレシピで影響範囲を予測する。直前と同じレシピなら前回の結果を返す。
   * 3. 実装理由: 保存前に影響を確認できるようにし、影響プレビューと予測グラフで同じ計算を繰り返さないため。
   * @param recipe 編集中のレシピ
   * @returns Dry-Run 結果
   */
  dryRun(recipe: RewriteRecipe): Promise<DryRunResult> {
    return this.dryRunJob(recipe).result;
  }

  /**
   * 1. 処理名: GUI からのドライラン解析
   * 2. 処理概要: レシピの解析を開始または共有し、GUI の要求 ID を付けて現在の進捗を通知する。
   * 3. 実装理由: 予測グラフと同じ計算を再利用しつつ、明示的な解析を停止できるようにするため。
   * @param recipe 編集中のレシピ
   * @param requestId GUI の要求 ID
   * @returns ドライラン結果
   */
  async runDryRun(recipe: RewriteRecipe, requestId: number): Promise<DryRunResult> {
    if (this.requestedDryRun) throw new AppError('BUSY', 'ドライランを解析中です');
    const job = this.dryRunJob(recipe);
    this.requestedDryRun = { requestId, job };
    try {
      this.deps.emit('dryRunProgress', { requestId, progress: job.progress() });
      return await job.result;
    } finally {
      this.requestedDryRun = null;
    }
  }

  /**
   * 1. 処理名: ドライラン停止
   * 2. 処理概要: 画面の要求に対応する実行を停止する。
   * 3. 実装理由: 遅れて届いた停止要求で次の解析が停止しないようにするため。
   * @param requestId 停止する GUI の要求 ID
   */
  cancelDryRun(requestId: number): void {
    const request = this.requestedDryRun;
    if (request?.requestId === requestId) {
      request.job.abort.abort(new AppError('DRY_RUN_CANCELLED', 'ドライランを停止しました'));
    }
  }

  /**
   * 1. 処理名: 同じレシピのドライランの共有
   * 2. 処理概要: 同じレシピの直近の処理を共有し、失敗・停止した結果をキャッシュから外す。
   * 3. 実装理由: グラフと影響集計の計算を重複させず、停止後に再実行できるようにするため。
   * @param recipe 編集中のレシピ
   * @returns 進行中または完了済みのドライラン
   */
  private dryRunJob(recipe: RewriteRecipe): DryRunJob {
    const active = this.require();
    if (active.closing) throw new AppError('BUSY', 'ワークスペースを閉じています');
    const key = JSON.stringify([recipe, active.opened.store.current.historyIntegration?.request]);
    if (this.lastDryRun?.key === key && !this.lastDryRun.abort.signal.aborted) return this.lastDryRun;
    const abort = new AbortController();
    let progress: DryRunProgress = { phase: 'preparing' };
    const result = active.plan.dryRun(recipe, {
      signal: abort.signal,
      onProgress: (update) => {
        progress = update;
        const requested = this.requestedDryRun;
        if (requested?.job.abort === abort)
          this.deps.emit('dryRunProgress', { requestId: requested.requestId, progress });
      },
    });
    const job: DryRunJob = { key, result, abort, progress: () => progress };
    this.lastDryRun = job;
    this.dryRunJobs.add(job);
    void result.then(
      () => this.dryRunJobs.delete(job),
      () => {
        this.dryRunJobs.delete(job);
        if (this.lastDryRun === job) this.lastDryRun = null;
      },
    );
    return job;
  }

  /**
   * 1. 処理名: ワークスペースのドライラン終了
   * 2. 処理概要: 実行中の解析を停止し、各解析の処理が終了するまで待つ。
   * 3. 実装理由: ワークスペースを閉じる際や編集元を更新する際に読み込みプロセスを残さないため。
   * @param reason 画面へ返す停止の理由
   */
  private async stopDryRuns(reason = 'ワークスペースを閉じています'): Promise<void> {
    const jobs = [...this.dryRunJobs];
    for (const { abort } of jobs) abort.abort(new AppError('DRY_RUN_CANCELLED', reason));
    await Promise.allSettled(jobs.map(({ result }) => result));
    this.lastDryRun = null;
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
  saveVerification(config: VerificationConfig): Promise<VerificationConfig> {
    return this.queue.run(() => this.writeVerification(config));
  }

  /**
   * 1. 処理名: 検証設定の書き込み
   * 2. 処理概要: 編集できる状態で、問題のない検証設定を保存する。
   * 3. 実装理由: 検証設定の保存をキューの中で行うため。
   * @param config 検証設定
   * @returns 保存した検証設定
   */
  private async writeVerification(config: VerificationConfig): Promise<VerificationConfig> {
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
   * 1. 処理名: リプレイ操作の実行
   * 2. 処理概要: リプレイ操作をキューで実行し、完了（一時停止・全コミット確定・失敗）まで待つ。
   * 3. 実装理由: GUI の操作ボタンが結果（エラーを含む）を受け取るため。
   * @param command 操作
   * @returns 完了
   */
  runReplay(command: ReplayCommand): Promise<void> {
    return this.launchReplay(command).done;
  }

  /**
   * 1. 処理名: リプレイ操作の開始
   * 2. 処理概要: リプレイ操作をキューで実行し、状態が遷移した（処理が始まった）時点か完了の早い方で戻る。
   *    開始後の失敗は実行ログへ記録する（状態・直近エラーは session.json に残る）。
   * 3. 実装理由: MCP は長時間処理の完了を待たずに戻り、進捗は session_get / replay_wait で取るため
   *    （docs/specs/mcp-interface.md 5.2）。
   * @param command 操作
   * @returns 開始（開始前の失敗は拒否）
   */
  async startReplay(command: ReplayCommand): Promise<void> {
    const operation = this.launchReplay(command);
    const logger = this.require().opened.logger;
    operation.done.catch(async (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      await logger.append({ kind: 'app', level: 'error', message: `${command.kind} に失敗しました: ${message}` });
    });
    await operation.started;
  }

  /**
   * 1. 処理名: リプレイ操作のキュー投入
   * 2. 処理概要: 操作をキューに入れ、状態の遷移を開始の合図とする。実行中の中止は、一時停止を求めて実行中の操作の
   *    終了を待ってから中止する。
   * 3. 実装理由: 実行中の中止はまずタスクを終了して PAUSED_USER を経由する規則（docs/domain.md 4.1、mcp-interface.md 4.5）のため。
   * @param command 操作
   * @returns 開始と完了の通知
   */
  private launchReplay(command: ReplayCommand): QueuedOperation<void> {
    const operation = this.queue.launch(
      async () => {
        const { replay, opened, history } = this.require();
        if (command.kind === 'abort' && isBusyState(opened.store.current.state)) {
          replay.requestPause();
          await this.runningReplay?.catch(() => undefined);
        }
        if (command.kind === 'reset' && ['ABORTED', 'FAILED', 'COMPLETED'].includes(opened.store.current.state)) {
          await history.close();
        }
        const running = executeReplayCommand(replay, command);
        this.runningReplay = running;
        try {
          await running;
        } finally {
          if (this.runningReplay === running) this.runningReplay = null;
        }
      },
      () => this.nextStateChange(),
    );
    return operation;
  }

  /**
   * 1. 処理名: セッションの変化の購読
   * 2. 処理概要: 開いているワークスペースの変化（状態・進捗・閉じたこと）を受け取る関数を登録する。
   * 3. 実装理由: MCP の replay_wait が状態の変化を待つため。
   * @param listener 受け取る関数
   * @returns 登録の解除
   */
  onSession(listener: SessionViewListener): () => void {
    this.sessionListeners.add(listener);
    return () => this.sessionListeners.delete(listener);
  }

  /**
   * 1. 処理名: セッションの版
   * 2. 処理概要: セッションの変化（開閉・保存）を通知した回数を返す。
   * 3. 実装理由: 同じ版の間は、セッションから作った表示データ（履歴ビュー）を使い回せるようにするため。
   * @returns 通知した回数
   */
  sessionVersion(): number {
    return this.sessionChanges;
  }

  /**
   * 1. 処理名: 次の状態遷移
   * 2. 処理概要: 開いているワークスペースの状態が今と変わった（または閉じた）時点で解決する Promise を返す。
   * 3. 実装理由: 長時間処理が始まったことを、状態の遷移で判定するため。
   * @returns 状態遷移で解決する Promise
   */
  nextStateChange(): Promise<void> {
    const initial = this.active?.opened.store.current.state ?? null;
    return new Promise((resolve) => {
      const off = this.onSession((view) => {
        if ((view?.session.state ?? null) === initial) return;
        off();
        resolve();
      });
    });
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
    return this.runReplay({ kind: 'retry', files: request.files, edit: request.edit });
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
    return (await this.readAllLogs()).slice(-Math.max(0, limit));
  }

  /**
   * 1. 処理名: 実行ログの全件読み込み
   * 2. 処理概要: 開いているワークスペースの実行ログをすべて返す。
   * 3. 実装理由: MCP の log_get・pause_get_details が連番や種類で絞り込むため。
   * @returns 実行ログ（古い順）
   */
  async readAllLogs(): Promise<ExecutionLogRecord[]> {
    const { records } = await readJsonl<ExecutionLogRecord>(this.require().opened.layout.executionLog);
    return records;
  }

  /**
   * 1. 処理名: 実行ログへの記録
   * 2. 処理概要: 開いているワークスペースの実行ログへ1件追記する（開いていなければ何もしない）。
   * 3. 実装理由: MCP 経由の変更操作を mcp_call として記録するため（docs/specs/mcp-interface.md 第8節）。
   * @param event 記録する内容
   * @returns 完了
   */
  async appendLog(event: ExecutionLogEvent): Promise<void> {
    await this.active?.opened.logger.append(event);
  }

  /**
   * 1. 処理名: 外部ツールで開く
   * 2. 処理概要: ワークスペース・出力リポジトリ・script フォルダを、エディタまたはファイラーで開く。
   * 3. 実装理由: 手動修正と結果確認をアプリ外のツールで行えるようにするため。
   * @param target 開く対象
   * @param tool エディタまたはファイラー
   */
  async open(target: OpenTarget, tool: OpenTool): Promise<void> {
    const paths = toSessionView(this.require().opened).paths;
    const path = { workspace: paths.root, outputRepo: paths.outputRepo, scriptDir: paths.scriptDir }[target];
    const launcher = this.deps.launcher;
    const open = {
      editor: () => launcher.openInEditor(path),
      folder: () => launcher.openPath(path),
      terminal: () => launcher.openInTerminal(path),
    }[tool];
    await open();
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
  async saveExternalTools(settings: ExternalToolSettings): Promise<ExternalToolSettings> {
    const saved = await this.deps.externalTools.write(settings);
    this.deps.git.executable = saved.gitExecutable ?? 'git';
    return saved;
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
    this.cancelIntegrationOutput();
    const active = this.active;
    if (active) {
      active.closing = true;
      await this.integrationOutput?.result.catch(() => undefined);
      await this.stopDryRuns();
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
   * @param firstViewId 最初に発行する履歴ビュー ID（作り直す場合のみ）
   * @returns 表示用セッション情報
   */
  private activate(opened: OpenedWorkspace, firstViewId?: number): SessionView {
    const { git, killer, platform, now, newId } = this.deps;
    const unsubscribeSession = opened.store.subscribe(() => this.publishSession(toSessionView(opened)));
    const unsubscribeLog = opened.logger.subscribe((record) => this.queueLog(record));
    const integration = new HistoryIntegrationService(git, opened, { killer, platform, newId });
    const plan = new PlanService({
      git,
      workspace: opened,
      predictIntegration: integration.addPrediction.bind(integration),
    });
    this.lastDryRun = null;
    this.active = {
      opened,
      closing: false,
      plan,
      replay: new ReplayService({ git, workspace: opened, killer, platform, now, newId, integration }),
      integration,
      history: new HistoryService({
        git,
        workspace: opened,
        plan,
        predict: (recipe) => this.dryRun(recipe),
        ...(firstViewId === undefined ? {} : { firstViewId }),
      }),
      unsubscribe: () => {
        unsubscribeSession();
        unsubscribeLog();
      },
    };
    const view = toSessionView(opened);
    this.publishSession(view);
    return view;
  }

  /**
   * 1. 処理名: セッションの変化の通知
   * 2. 処理概要: 画面への通知と、購読している関数（MCP の待機など）への通知を行う。
   * 3. 実装理由: 操作の入口が GUI か MCP かにかかわらず、同じ変化を届けるため。
   * @param view 開いているワークスペース（閉じた場合は null）
   */
  private publishSession(view: SessionView | null): void {
    this.sessionChanges++;
    this.deps.emit('session', view);
    for (const listener of [...this.sessionListeners]) listener(view);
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
