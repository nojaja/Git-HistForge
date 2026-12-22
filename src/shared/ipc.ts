import type {
  CommitDetail,
  Correspondence,
  CreateWorkspaceRequest,
  DryRunProgress,
  DryRunResult,
  ExecutionLogRecord,
  ExternalToolSettings,
  FileChangeEntry,
  FileContent,
  FileDiff,
  FileDiffRequest,
  GitEnvironment,
  HistoryRow,
  HistoryRowsRequest,
  HistorySearchRequest,
  HistorySide,
  HistoryViewInfo,
  McpSettings,
  McpSettingsUpdate,
  McpStatus,
  OpenHistoryRequest,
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
} from './types';
import type { IntegrationPreview } from './types/history';
import type {
  HistoryIntegrationRequest,
  IntegrationSource,
  SourcePullResult,
  SourcePullTarget,
} from './types/integration';

/**
 * Renderer → Main の呼び出し契約（チャネル名 → 引数・戻り値）。
 * チャネル名は "<namespace>:<action>" 形式とする。
 */
export interface IpcContract {
  'env:getGitEnvironment': { args: []; result: GitEnvironment };
  'dialog:selectDirectory': { args: [title: string]; result: string | null };
  'workspace:listRecent': { args: []; result: RecentWorkspace[] };
  'workspace:create': { args: [request: CreateWorkspaceRequest]; result: SessionView };
  'workspace:cancelImport': { args: []; result: undefined };
  'workspace:open': { args: [path: string]; result: SessionView };
  'workspace:rebuild': { args: [path: string]; result: SessionView };
  'workspace:current': { args: []; result: SessionView | null };
  'workspace:close': { args: []; result: undefined };
  'workspace:discard': { args: [path: string]; result: undefined };
  'plan:validate': { args: [recipe: RewriteRecipe]; result: RecipeIssue[] };
  'plan:save': { args: [recipe: RewriteRecipe, baseRevision: number]; result: RewriteRecipe };
  'plan:dryRun': { args: [recipe: RewriteRecipe, requestId: number]; result: DryRunResult };
  'plan:cancelDryRun': { args: [requestId: number]; result: undefined };
  'plan:searchPaths': { args: [request: PathSearchRequest]; result: PathSearchResult };
  'plan:addIntegrationSource': { args: [path: string]; result: IntegrationSource };
  'plan:removeIntegrationSource': { args: [id: string]; result: undefined };
  'plan:pullSource': { args: [target: SourcePullTarget]; result: SourcePullResult };
  'plan:configureIntegration': { args: [request: HistoryIntegrationRequest]; result: undefined };
  'plan:saveIntegration': { args: [request: HistoryIntegrationRequest]; result: IntegrationPreview };
  'plan:publishIntegration': { args: []; result: string };
  'plan:cancelIntegrationOutput': { args: []; result: undefined };
  'verification:validate': { args: [config: VerificationConfig]; result: VerificationIssue[] };
  'verification:save': { args: [config: VerificationConfig]; result: VerificationConfig };
  'replay:start': { args: []; result: undefined };
  'replay:resume': { args: []; result: undefined };
  'replay:pause': { args: []; result: undefined };
  'replay:retry': { args: [request: RetryRequest]; result: undefined };
  'replay:rerun': { args: []; result: undefined };
  'replay:skip': { args: []; result: undefined };
  'replay:resolve': { args: [force: boolean]; result: undefined };
  'replay:recoverHead': { args: []; result: undefined };
  'replay:changes': { args: []; result: WorktreeChange[] };
  'replay:abort': { args: []; result: undefined };
  'replay:reset': { args: []; result: undefined };
  'replay:finalize': { args: []; result: undefined };
  'log:read': { args: [limit: number]; result: ExecutionLogRecord[] };
  'history:open': { args: [request: OpenHistoryRequest]; result: HistoryViewInfo };
  'history:rows': { args: [request: HistoryRowsRequest]; result: HistoryRow[] };
  'history:search': { args: [request: HistorySearchRequest]; result: number[] };
  'history:detail': { args: [viewId: number, side: HistorySide, index: number]; result: CommitDetail | null };
  'history:treeFiles': { args: [viewId: number, side: HistorySide, index: number]; result: FileChangeEntry[] };
  'history:compareRows': {
    args: [viewId: number, side: HistorySide, from: number, to: number];
    result: FileChangeEntry[];
  };
  'history:correspondence': { args: [viewId: number, index: number]; result: Correspondence | null };
  'history:fileDiff': { args: [request: FileDiffRequest]; result: FileDiff };
  'history:fileContent': { args: [request: FileDiffRequest]; result: FileContent };
  'history:openExternalDiff': { args: [request: FileDiffRequest]; result: undefined };
  'external:open': { args: [target: OpenTarget, tool: OpenTool]; result: undefined };
  'settings:getExternalTools': { args: []; result: ExternalToolSettings };
  'settings:setExternalTools': { args: [settings: ExternalToolSettings]; result: ExternalToolSettings };
  'settings:getUiPreferences': { args: []; result: UiPreferences };
  'settings:setUiPreferences': { args: [preferences: UiPreferences]; result: UiPreferences };
  'mcp:getSettings': { args: []; result: McpSettings };
  'mcp:saveSettings': { args: [update: McpSettingsUpdate]; result: McpSettings };
  'mcp:regenerateToken': { args: []; result: McpSettings };
  'mcp:getStatus': { args: []; result: McpStatus };
}

export type IpcChannel = keyof IpcContract;
export type IpcArgs<C extends IpcChannel> = IpcContract[C]['args'];
export type IpcReturn<C extends IpcChannel> = IpcContract[C]['result'];

/** 契約に含まれるすべてのチャネル（Preload の許可リスト・ハンドラ登録の網羅確認に使う）。 */
export const IPC_CHANNELS: readonly IpcChannel[] = Object.freeze([
  'env:getGitEnvironment',
  'dialog:selectDirectory',
  'workspace:listRecent',
  'workspace:create',
  'workspace:cancelImport',
  'workspace:open',
  'workspace:rebuild',
  'workspace:current',
  'workspace:close',
  'workspace:discard',
  'plan:validate',
  'plan:save',
  'plan:dryRun',
  'plan:cancelDryRun',
  'plan:searchPaths',
  'plan:addIntegrationSource',
  'plan:removeIntegrationSource',
  'plan:pullSource',
  'plan:configureIntegration',
  'plan:saveIntegration',
  'plan:publishIntegration',
  'plan:cancelIntegrationOutput',
  'verification:validate',
  'verification:save',
  'replay:start',
  'replay:resume',
  'replay:pause',
  'replay:retry',
  'replay:rerun',
  'replay:skip',
  'replay:resolve',
  'replay:recoverHead',
  'replay:changes',
  'replay:abort',
  'replay:reset',
  'replay:finalize',
  'log:read',
  'history:open',
  'history:rows',
  'history:search',
  'history:detail',
  'history:treeFiles',
  'history:compareRows',
  'history:correspondence',
  'history:fileDiff',
  'history:fileContent',
  'history:openExternalDiff',
  'external:open',
  'settings:getExternalTools',
  'settings:setExternalTools',
  'settings:getUiPreferences',
  'settings:setUiPreferences',
  'mcp:getSettings',
  'mcp:saveSettings',
  'mcp:regenerateToken',
  'mcp:getStatus',
] satisfies IpcChannel[]);

/** Main → Renderer の通知（イベント名 → 内容）。 */
export interface AppEvents {
  /** 開いているワークスペースのセッションが変わった（閉じた場合は null）。 */
  session: SessionView | null;
  /** 実行ログが追記された（まとめて届く）。 */
  log: ExecutionLogRecord[];
  /** 取り込み（clone）の進捗出力。 */
  importProgress: string;
  /** GUI から開始したドライランの進捗。 */
  dryRunProgress: { requestId: number; progress: DryRunProgress };
  /** MCP サーバーの状態が変わった（待ち受け・接続数・エラー）。 */
  mcpStatus: McpStatus;
}

export type AppEventName = keyof AppEvents;

/** Main → Renderer の通知に使う IPC チャネル。 */
export const APP_EVENT_CHANNEL = 'app:event';

/** 通知の受け渡し形式。 */
export interface AppEventMessage<E extends AppEventName = AppEventName> {
  name: E;
  payload: AppEvents[E];
}

/**
 * 1. 処理名: IPC エラー情報
 * 2. 処理概要: IPC 処理失敗時に Main プロセスから Renderer へ返却するエラー構造体。
 * 3. 実装理由: 例外オブジェクトを直接シリアライズせず構造化されたエラーコードとメッセージを伝達するため。
 */
export interface IpcError {
  code: string;
  message: string;
  /** 検証エラーの一覧など、種別ごとの詳細。 */
  details?: unknown;
}

/** IPC 呼び出し結果。Main 側の例外は ok: false として返し、Renderer へ例外を伝播させない。 */
export type IpcResult<T> = { ok: true; value: T } | { ok: false; error: IpcError };

/** Preload が window.histforge として公開する API。 */
export interface HistforgeApi {
  /** Main の処理を呼び出す（契約にないチャネルは拒否する）。 */
  invoke<C extends IpcChannel>(channel: C, ...args: IpcArgs<C>): Promise<IpcResult<IpcReturn<C>>>;
  /** Main からの通知を購読する。戻り値で購読を解除する。 */
  on<E extends AppEventName>(name: E, listener: (payload: AppEvents[E]) => void): () => void;
}
