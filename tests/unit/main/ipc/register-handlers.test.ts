import { IPC_CHANNELS, type IpcChannel } from '@shared/ipc';
import type { GitEnvironment } from '@shared/types';
import { describe, expect, it, vi } from 'vitest';
import {
  createIpcHandlers,
  type IpcHandlers,
  type IpcRegistrar,
  registerIpcHandlers,
  toIpcError,
} from '../../../../src/main/ipc/register-handlers';
import type { AppController } from '../../../../src/main/services/app-controller';
import { PlanError } from '../../../../src/main/services/plan-service';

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

/** すべてのメソッド呼び出しを記録する偽の AppController（replay() は同じ偽物を返す）。 */
function createFakeController(): { controller: AppController; calls: Array<[string, unknown[]]> } {
  const calls: Array<[string, unknown[]]> = [];
  const proxy: unknown = new Proxy(
    {},
    {
      get:
        (_target, name) =>
        (...args: unknown[]) => {
          calls.push([String(name), args]);
          return name === 'replay' ? proxy : `${String(name)}-result`;
        },
    },
  );
  return { controller: proxy as AppController, calls };
}

function registerAll(handlers: IpcHandlers): Map<string, Listener> {
  const registrar = createFakeRegistrar();
  registerIpcHandlers(registrar, handlers);
  return registrar.listeners;
}

describe('registerIpcHandlers', () => {
  const { controller, calls } = createFakeController();
  const selectDirectory = vi.fn(async () => 'D:/picked');
  const mcpSettings = { enabled: true, port: 47390, token: null };
  const mcp = {
    settings: vi.fn(async () => mcpSettings),
    update: vi.fn(async () => mcpSettings),
    regenerateToken: vi.fn(async () => mcpSettings),
    status: vi.fn(() => ({ state: 'disabled' as const })),
  };
  const services = { environment: { getGitEnvironment: async () => okEnv }, controller, mcp, selectDirectory };
  const listeners = registerAll(createIpcHandlers(services));
  const call = (channel: IpcChannel, ...args: unknown[]): unknown => listeners.get(channel)?.({}, ...args);

  it('契約のすべてのチャネルにハンドラを登録する', () => {
    expect([...listeners.keys()].sort()).toEqual([...IPC_CHANNELS].sort());
  });

  it('成功結果を ok: true で包んで返す', async () => {
    await expect(call('env:getGitEnvironment')).resolves.toEqual({ ok: true, value: okEnv });
    await expect(call('dialog:selectDirectory', '選択')).resolves.toEqual({ ok: true, value: 'D:/picked' });
    expect(selectDirectory).toHaveBeenCalledWith('選択');
  });

  it.each<[IpcChannel, unknown[], string, unknown[]]>([
    ['workspace:open', ['D:/ws'], 'openWorkspace', ['D:/ws']],
    ['workspace:rebuild', ['D:/ws'], 'openWorkspace', ['D:/ws', true]],
    ['plan:save', [{ revision: 1 }, 1], 'saveRecipe', [{ revision: 1 }, 1]],
    ['replay:resolve', [true], 'runReplay', [{ kind: 'resolve', force: true }]],
    ['replay:finalize', [], 'runReplay', [{ kind: 'finalize' }]],
    ['replay:retry', [{ files: null, edit: null }], 'retry', [{ files: null, edit: null }]],
    ['external:open', ['outputRepo', 'editor'], 'open', ['outputRepo', 'editor']],
    ['log:read', [200], 'readLog', [200]],
  ])('%s は AppController の対応する操作へ引数を渡す', async (channel, args, method, expected) => {
    await call(channel, ...args);
    expect(calls).toContainEqual([method, expected]);
  });

  it('MCP の設定・状態を MCP 管理へ委ねる', async () => {
    await expect(call('mcp:getStatus')).resolves.toEqual({ ok: true, value: { state: 'disabled' } });
    await call('mcp:saveSettings', { enabled: true, port: 47390 });
    expect(mcp.update).toHaveBeenCalledWith({ enabled: true, port: 47390 });
    await expect(call('mcp:regenerateToken')).resolves.toEqual({ ok: true, value: mcpSettings });
  });

  it('サービスの例外は種別と詳細を保って ok: false で返す', async () => {
    const failing = registerAll({
      ...createIpcHandlers(services),
      'plan:save': () => {
        throw new PlanError('INVALID_RECIPE', 'レシピにエラーがあります', [
          { code: 'NO_BRANCH_SELECTED', message: 'x' },
        ]);
      },
    });
    await expect(failing.get('plan:save')?.({})).resolves.toEqual({
      ok: false,
      error: {
        code: 'INVALID_RECIPE',
        message: 'レシピにエラーがあります',
        details: [{ code: 'NO_BRANCH_SELECTED', message: 'x' }],
      },
    });
  });
});

describe('toIpcError', () => {
  it('種別のない例外・Error 以外は INTERNAL_ERROR とする', () => {
    expect(toIpcError(new Error('boom'))).toEqual({ code: 'INTERNAL_ERROR', message: 'boom' });
    expect(toIpcError('text')).toEqual({ code: 'INTERNAL_ERROR', message: 'text' });
  });
});
