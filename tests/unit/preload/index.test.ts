import { APP_EVENT_CHANNEL, type HistforgeApi } from '@shared/ipc';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const electron = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn(),
  invoke: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn(),
}));

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: electron.exposeInMainWorld },
  ipcRenderer: { invoke: electron.invoke, on: electron.on, removeListener: electron.removeListener },
}));

/**
 * preload を読み込み、公開された API を返す。
 * @returns window.histforge として公開された API
 */
async function loadExposedApi(): Promise<HistforgeApi> {
  vi.resetModules();
  await import('../../../src/preload/index');
  expect(electron.exposeInMainWorld).toHaveBeenCalledTimes(1);
  const [name, api] = electron.exposeInMainWorld.mock.calls[0] as [string, HistforgeApi];
  expect(name).toBe('histforge');
  return api;
}

describe('preload の公開', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('window.histforge の invoke は ipcRenderer.invoke へ引数ごと渡す', async () => {
    const result = { ok: true, value: null };
    electron.invoke.mockResolvedValue(result);
    const api = await loadExposedApi();
    await expect(api.invoke('plan:save', {} as never, 3)).resolves.toBe(result);
    expect(electron.invoke).toHaveBeenCalledWith('plan:save', {}, 3);
  });

  it('通知は ipcRenderer の通知チャネルで受け、イベントを除いた内容を渡し、解除で同じ処理を外す', async () => {
    const api = await loadExposedApi();
    const listener = vi.fn();
    const off = api.on('log', listener);
    expect(electron.on).toHaveBeenCalledTimes(1);
    const [channel, handler] = electron.on.mock.calls[0] as [string, (event: unknown, message: unknown) => void];
    expect(channel).toBe(APP_EVENT_CHANNEL);
    handler({ sender: 'ipc' }, { name: 'log', payload: ['line'] });
    expect(listener).toHaveBeenCalledWith(['line']);
    off();
    expect(electron.removeListener).toHaveBeenCalledWith(APP_EVENT_CHANNEL, handler);
  });
});
