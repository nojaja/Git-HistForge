import { describe, expect, it } from 'vitest';
import { IPC_CHANNELS } from '@shared/ipc';
import type { GitEnvironment } from '@shared/types';
import { registerIpcHandlers, type IpcRegistrar } from '../../../../src/main/ipc/register-handlers';

type Listener = (event: unknown, ...args: unknown[]) => unknown;

function createFakeRegistrar(): IpcRegistrar & { listeners: Map<string, Listener> } {
  const listeners = new Map<string, Listener>();
  return {
    listeners,
    handle(channel, listener) {
      if (listeners.has(channel)) throw new Error(`duplicate handler: ${channel}`);
      listeners.set(channel, listener as Listener);
    },
  };
}

const okEnv: GitEnvironment = {
  status: 'ok',
  version: { major: 2, minor: 50, patch: 1 },
  raw: 'git version 2.50.1',
  required: { major: 2, minor: 38, patch: 0 },
};

describe('registerIpcHandlers', () => {
  it('IPC_CHANNELS のすべてにハンドラを登録する', () => {
    const registrar = createFakeRegistrar();
    registerIpcHandlers(registrar, { environment: { getGitEnvironment: async () => okEnv } });

    expect([...registrar.listeners.keys()].sort()).toEqual(Object.values(IPC_CHANNELS).sort());
  });

  it('env:getGitEnvironment は成功結果を ok: true で包んで返す', async () => {
    const registrar = createFakeRegistrar();
    registerIpcHandlers(registrar, { environment: { getGitEnvironment: async () => okEnv } });

    const listener = registrar.listeners.get(IPC_CHANNELS.envGetGitEnvironment);
    await expect(listener?.({})).resolves.toEqual({ ok: true, value: okEnv });
  });

  it('サービスの例外は Renderer へ伝播させず ok: false で返す', async () => {
    const registrar = createFakeRegistrar();
    registerIpcHandlers(registrar, {
      environment: {
        getGitEnvironment: async () => {
          throw new Error('boom');
        },
      },
    });

    const listener = registrar.listeners.get(IPC_CHANNELS.envGetGitEnvironment);
    await expect(listener?.({})).resolves.toEqual({
      ok: false,
      error: { code: 'INTERNAL_ERROR', message: 'boom' },
    });
  });
});
