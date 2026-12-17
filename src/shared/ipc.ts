import type { GitEnvironment } from './types/environment';

/** Renderer ↔ Main の IPC チャネル名（invoke / handle）。 */
export const IPC_CHANNELS = {
  envGetGitEnvironment: 'env:getGitEnvironment',
} as const;

export type IpcChannel = (typeof IPC_CHANNELS)[keyof typeof IPC_CHANNELS];

/**
 * 1. 処理名: IPC エラー情報
 * 2. 処理概要: IPC 処理失敗時に Main プロセスから Renderer へ返却するエラー構造体。
 * 3. 実装理由: 例外オブジェクトを直接シリアライズせず構造化されたエラーコードとメッセージを伝達するため。
 */
export interface IpcError {
  code: string;
  message: string;
}

/** IPC 呼び出し結果。Main 側の例外は ok: false として返し、Renderer へ例外を伝播させない。 */
export type IpcResult<T> = { ok: true; value: T } | { ok: false; error: IpcError };

/** Preload が window.histforge として公開する API。 */
export interface HistforgeApi {
  env: {
    getGitEnvironment(): Promise<IpcResult<GitEnvironment>>;
  };
}
