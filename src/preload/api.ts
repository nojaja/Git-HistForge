import { type HistforgeApi, IPC_CHANNELS } from '@shared/ipc';

export type Invoke = (channel: string, ...args: unknown[]) => Promise<unknown>;

/**
 * 1. 処理名: Preload API 構築
 * 2. 処理概要: `window.histforge` として Renderer へ公開する読み取り専用 API オブジェクトを組み立てる。
 * 3. 実装理由: `ipcRenderer.invoke` を直接公開せず許可されたチャネルのみに限定し、単体テストで注入可能にするため。
 * @param invoke IPC チャネル呼び出し関数
 * @returns 凍結された HistforgeApi オブジェクト
 */
export function createHistforgeApi(invoke: Invoke): HistforgeApi {
  const env: HistforgeApi['env'] = Object.freeze({
    getGitEnvironment: () =>
      invoke(IPC_CHANNELS.envGetGitEnvironment) as ReturnType<HistforgeApi['env']['getGitEnvironment']>,
  });
  return Object.freeze({ env });
}
