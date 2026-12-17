import { IPC_CHANNELS, type IpcChannel, type IpcResult } from '@shared/ipc';
import type { EnvironmentService } from '../services/environment-service';

/** ipcMain のうち本アプリが使う部分（テストで差し替え可能にするため）。 */
export interface IpcRegistrar {
  handle(channel: IpcChannel, listener: (event: unknown, ...args: unknown[]) => unknown): void;
}

/**
 * 1. 処理名: IPC サービス群定義
 * 2. 処理概要: IPC ハンドラ登録時に注入するアプリケーションサービス群のインターフェース。
 * 3. 実装理由: テスト時に各サービスをモックへ差し替えられるよう依存性を明示するため。
 */
export interface IpcServices {
  environment: EnvironmentService;
}

/**
 * 1. 処理名: IPC 結果ラッパー変換
 * 2. 処理概要: 非同期処理を統一された IpcResult 型（ok/error）へ変換する。
 * 3. 実装理由: Main プロセスの未捕捉例外を Renderer へそのまま伝播させず安全に通知するため。
 * @param run 実行する非同期処理
 * @returns 成否をラップした IpcResult の Promise
 */
async function toIpcResult<T>(run: () => Promise<T>): Promise<IpcResult<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (err) {
    return {
      ok: false,
      error: { code: 'INTERNAL_ERROR', message: err instanceof Error ? err.message : String(err) },
    };
  }
}

/**
 * 1. 処理名: IPC ハンドラ登録
 * 2. 処理概要: Main プロセスの各 IPC チャネルに対応するアプリケーションサービスハンドラを登録する。
 * 3. 実装理由: Electron の ipcMain と業務ロジックを疎結合に保ち単体テストを容易にするため。
 * @param registrar IPC チャネル登録先（ipcMain 等）
 * @param services 注入するアプリケーションサービス群
 */
export function registerIpcHandlers(registrar: IpcRegistrar, services: IpcServices): void {
  registrar.handle(IPC_CHANNELS.envGetGitEnvironment, () =>
    toIpcResult(() => services.environment.getGitEnvironment()),
  );
}
