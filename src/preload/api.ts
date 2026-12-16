import { IPC_CHANNELS, type HistforgeApi } from '@shared/ipc';

export type Invoke = (channel: string, ...args: unknown[]) => Promise<unknown>;

/** window.histforge として公開する API を組み立てる（ipcRenderer.invoke を注入）。 */
export function createHistforgeApi(invoke: Invoke): HistforgeApi {
  const env: HistforgeApi['env'] = Object.freeze({
    getGitEnvironment: () =>
      invoke(IPC_CHANNELS.envGetGitEnvironment) as ReturnType<HistforgeApi['env']['getGitEnvironment']>,
  });
  return Object.freeze({ env });
}
