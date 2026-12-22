import {
  IPC_CHANNELS,
  type IpcArgs,
  type IpcChannel,
  type IpcError,
  type IpcResult,
  type IpcReturn,
} from '@shared/ipc';
import type { McpSettings, McpSettingsUpdate, McpStatus } from '@shared/types';
import type { AppController } from '../services/app-controller';
import type { EnvironmentService } from '../services/environment-service';

/** ipcMain のうち本アプリが使う部分（テストで差し替え可能にするため）。 */
export interface IpcRegistrar {
  handle(channel: IpcChannel, listener: (event: unknown, ...args: unknown[]) => unknown): void;
}

/** 処理の戻り値（戻り値のない操作は何を返してもよい）。 */
type HandlerReturn<C extends IpcChannel> = IpcReturn<C> extends undefined ? unknown : IpcReturn<C>;

/** チャネルごとの処理。 */
export type IpcHandlers = {
  [C in IpcChannel]: (...args: IpcArgs<C>) => Promise<HandlerReturn<C>> | HandlerReturn<C>;
};

/**
 * 1. 処理名: IPC サービス群定義
 * 2. 処理概要: IPC ハンドラの組み立てに使うアプリケーションサービス群のインターフェース。
 * 3. 実装理由: テスト時に各サービスをモックへ差し替えられるよう依存性を明示するため。
 */
export interface IpcServices {
  environment: EnvironmentService;
  controller: AppController;
  /** フォルダ選択ダイアログ（キャンセル時は null）。 */
  selectDirectory: (title: string) => Promise<string | null>;
  /** MCP サーバーの設定と状態（mcp 層には依存せず、必要な操作だけを受け取る）。 */
  mcp: McpControl;
}

/** 画面から行う MCP サーバーの操作。 */
export interface McpControl {
  settings(): Promise<McpSettings>;
  update(update: McpSettingsUpdate): Promise<McpSettings>;
  regenerateToken(): Promise<McpSettings>;
  status(): McpStatus;
}

/** 例外から読み取る種別・詳細。 */
interface CodedError {
  code?: unknown;
  details?: unknown;
  errors?: unknown;
  detail?: unknown;
}

/**
 * 1. 処理名: 例外の IPC エラーへの変換
 * 2. 処理概要: 各サービスのエラーが持つ種別（code）と詳細（details / errors / detail）を取り出す。種別がなければ INTERNAL_ERROR とする。
 * 3. 実装理由: 例外オブジェクトを直接渡さず、画面が種別で表示を切り替えられる形にするため。
 * @param error 例外
 * @returns IPC エラー
 */
export function toIpcError(error: unknown): IpcError {
  if (!(error instanceof Error)) return { code: 'INTERNAL_ERROR', message: String(error) };
  const coded = error as Error & CodedError;
  const code = typeof coded.code === 'string' ? coded.code : 'INTERNAL_ERROR';
  const details = coded.details ?? coded.errors ?? coded.detail;
  return details === undefined ? { code, message: error.message } : { code, message: error.message, details };
}

/**
 * 1. 処理名: IPC 結果ラッパー変換
 * 2. 処理概要: 処理を統一された IpcResult 型（ok/error）へ変換する。
 * 3. 実装理由: Main プロセスの未捕捉例外を Renderer へそのまま伝播させず安全に通知するため。
 * @param run 実行する処理
 * @returns 成否をラップした IpcResult の Promise
 */
async function toIpcResult<T>(run: () => Promise<T> | T): Promise<IpcResult<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    return { ok: false, error: toIpcError(error) };
  }
}

/**
 * 1. 処理名: IPC ハンドラの組み立て
 * 2. 処理概要: 契約の各チャネルを、アプリ操作の入口・環境検出・ダイアログへ対応付ける。
 * 3. 実装理由: チャネルと処理の対応を型で網羅し、追加漏れをコンパイル時に検出するため。
 * @param services 注入するサービス群
 * @returns チャネルごとの処理
 */
export function createIpcHandlers(services: IpcServices): IpcHandlers {
  const { controller } = services;
  return {
    'env:getGitEnvironment': () => services.environment.getGitEnvironment(),
    'dialog:selectDirectory': (title) => services.selectDirectory(title),
    'workspace:listRecent': () => controller.listRecent(),
    'workspace:create': (request) => controller.createWorkspace(request),
    'workspace:cancelImport': () => controller.cancelImport(),
    'workspace:open': (path) => controller.openWorkspace(path),
    'workspace:rebuild': (path) => controller.openWorkspace(path, true),
    'workspace:current': () => controller.currentView(),
    'workspace:close': () => controller.closeWorkspace(),
    'workspace:discard': (path) => controller.discardWorkspace(path),
    'plan:validate': (recipe) => controller.validateRecipe(recipe),
    'plan:save': (recipe, baseRevision) => controller.saveRecipe(recipe, baseRevision),
    'plan:dryRun': (recipe, requestId) => controller.runDryRun(recipe, requestId),
    'plan:cancelDryRun': (requestId) => controller.cancelDryRun(requestId),
    'plan:searchPaths': (request) => controller.searchPaths(request),
    'plan:addIntegrationSource': (path) => controller.addIntegrationSource(path),
    'plan:removeIntegrationSource': (id) => controller.removeIntegrationSource(id),
    'plan:pullSource': (target) => controller.pullSource(target),
    'plan:configureIntegration': (request) => controller.configureIntegration(request),
    'plan:saveIntegration': (request) => controller.saveIntegration(request),
    'plan:publishIntegration': () => controller.publishIntegration(),
    'plan:cancelIntegrationOutput': () => controller.cancelIntegrationOutput(),
    'verification:validate': (config) => controller.validateVerification(config),
    'verification:save': (config) => controller.saveVerification(config),
    'replay:start': () => controller.runReplay({ kind: 'start' }),
    'replay:resume': () => controller.runReplay({ kind: 'resume' }),
    'replay:pause': () => controller.replay().requestPause(),
    'replay:retry': (request) => controller.retry(request),
    'replay:rerun': () => controller.runReplay({ kind: 'rerun' }),
    'replay:skip': () => controller.runReplay({ kind: 'skip' }),
    'replay:resolve': (force) => controller.runReplay({ kind: 'resolve', force }),
    'replay:recoverHead': () => controller.runReplay({ kind: 'recoverHead' }),
    'replay:changes': () => controller.worktreeChanges(),
    'replay:abort': () => controller.runReplay({ kind: 'abort' }),
    'replay:reset': () => controller.runReplay({ kind: 'reset' }),
    'replay:finalize': () => controller.runReplay({ kind: 'finalize' }),
    'log:read': (limit) => controller.readLog(limit),
    'history:open': (request) => controller.history().open(request),
    'history:rows': (request) => controller.history().rows(request),
    'history:search': (request) => controller.history().search(request),
    'history:detail': (viewId, side, index) => controller.history().commitDetail(viewId, side, index),
    'history:treeFiles': (viewId, side, index) => controller.history().treeFiles(viewId, side, index),
    'history:compareRows': (viewId, side, from, to) => controller.history().compareRows(viewId, side, from, to),
    'history:correspondence': (viewId, index) => controller.history().correspondence(viewId, index),
    'history:fileDiff': (request) => controller.history().fileDiff(request),
    'history:fileContent': (request) => controller.history().fileContent(request),
    'history:openExternalDiff': (request) => controller.openExternalDiff(request),
    'external:open': (target, tool) => controller.open(target, tool),
    'settings:getExternalTools': () => controller.externalTools(),
    'settings:setExternalTools': (settings) => controller.saveExternalTools(settings),
    'settings:getUiPreferences': () => controller.uiPreferences(),
    'settings:setUiPreferences': (preferences) => controller.saveUiPreferences(preferences),
    'mcp:getSettings': () => services.mcp.settings(),
    'mcp:saveSettings': (update) => services.mcp.update(update),
    'mcp:regenerateToken': () => services.mcp.regenerateToken(),
    'mcp:getStatus': () => services.mcp.status(),
  };
}

/**
 * 1. 処理名: IPC ハンドラ登録
 * 2. 処理概要: 契約のすべてのチャネルにハンドラを登録し、結果を IpcResult で包んで返す。
 * 3. 実装理由: Electron の ipcMain と業務ロジックを疎結合に保ち単体テストを容易にするため。
 * @param registrar IPC チャネル登録先（ipcMain 等）
 * @param handlers チャネルごとの処理
 */
export function registerIpcHandlers(registrar: IpcRegistrar, handlers: IpcHandlers): void {
  for (const channel of IPC_CHANNELS) {
    const handler = handlers[channel] as (...args: unknown[]) => unknown;
    registrar.handle(channel, (_event, ...args) => toIpcResult(() => handler(...args)));
  }
}
