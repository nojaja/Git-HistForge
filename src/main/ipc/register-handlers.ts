import { IPC_CHANNELS, type IpcChannel, type IpcResult } from '@shared/ipc';
import type { EnvironmentService } from '../services/environment-service';

/** ipcMain のうち本アプリが使う部分（テストで差し替え可能にするため）。 */
export interface IpcRegistrar {
  handle(channel: IpcChannel, listener: (event: unknown, ...args: unknown[]) => unknown): void;
}

export interface IpcServices {
  environment: EnvironmentService;
}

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

export function registerIpcHandlers(registrar: IpcRegistrar, services: IpcServices): void {
  registrar.handle(IPC_CHANNELS.envGetGitEnvironment, () =>
    toIpcResult(() => services.environment.getGitEnvironment()),
  );
}
