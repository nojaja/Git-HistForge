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

/** すべてのメソッド呼び出しを記録する偽の AppController（replay()・history() は同じ偽物を返す）。 */
function createFakeController(): { controller: AppController; calls: Array<[string, unknown[]]> } {
  const calls: Array<[string, unknown[]]> = [];
  const proxy: unknown = new Proxy(
    {},
    {
      get:
        (_target, name) =>
        (...args: unknown[]) => {
          calls.push([String(name), args]);
          return name === 'replay' || name === 'history' ? proxy : `${String(name)}-result`;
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
    ['workspace:listRecent', [], 'listRecent', []],
    ['workspace:create', [{ sourceUri: 'x' }], 'createWorkspace', [{ sourceUri: 'x' }]],
    ['workspace:cancelImport', [], 'cancelImport', []],
    ['workspace:open', ['D:/ws'], 'openWorkspace', ['D:/ws']],
    ['workspace:rebuild', ['D:/ws'], 'openWorkspace', ['D:/ws', true]],
    ['workspace:current', [], 'currentView', []],
    ['workspace:close', [], 'closeWorkspace', []],
    ['workspace:discard', ['D:/old'], 'discardWorkspace', ['D:/old']],
    ['plan:validate', [{ revision: 2 }], 'validateRecipe', [{ revision: 2 }]],
    ['plan:save', [{ revision: 1 }, 1], 'saveRecipe', [{ revision: 1 }, 1]],
    ['plan:dryRun', [{ revision: 3 }, 7], 'runDryRun', [{ revision: 3 }, 7]],
    ['plan:cancelDryRun', [7], 'cancelDryRun', [7]],
    ['plan:searchPaths', [{ query: 'q' }], 'searchPaths', [{ query: 'q' }]],
    ['plan:addIntegrationSource', ['D:/b'], 'addIntegrationSource', ['D:/b']],
    ['plan:removeIntegrationSource', ['b1'], 'removeIntegrationSource', ['b1']],
    ['plan:pullSource', ['primary'], 'pullSource', ['primary']],
    ['plan:configureIntegration', [{ id: 'c' }], 'configureIntegration', [{ id: 'c' }]],
    ['plan:saveIntegration', [{ id: 's' }], 'saveIntegration', [{ id: 's' }]],
    ['plan:publishIntegration', [], 'publishIntegration', []],
    ['plan:cancelIntegrationOutput', [], 'cancelIntegrationOutput', []],
    ['verification:validate', [{ mode: 'all_commits' }], 'validateVerification', [{ mode: 'all_commits' }]],
    ['verification:save', [{ mode: 'manual_selection' }], 'saveVerification', [{ mode: 'manual_selection' }]],
    ['replay:start', [], 'runReplay', [{ kind: 'start' }]],
    ['replay:resume', [], 'runReplay', [{ kind: 'resume' }]],
    ['replay:pause', [], 'requestPause', []],
    ['replay:retry', [{ files: null, edit: null }], 'retry', [{ files: null, edit: null }]],
    ['replay:rerun', [], 'runReplay', [{ kind: 'rerun' }]],
    ['replay:skip', [], 'runReplay', [{ kind: 'skip' }]],
    ['replay:resolve', [true], 'runReplay', [{ kind: 'resolve', force: true }]],
    ['replay:recoverHead', [], 'runReplay', [{ kind: 'recoverHead' }]],
    ['replay:changes', [], 'worktreeChanges', []],
    ['replay:abort', [], 'runReplay', [{ kind: 'abort' }]],
    ['replay:reset', [], 'runReplay', [{ kind: 'reset' }]],
    ['replay:finalize', [], 'runReplay', [{ kind: 'finalize' }]],
    ['log:read', [200], 'readLog', [200]],
    ['history:open', [{ source: 'plan' }], 'open', [{ source: 'plan' }]],
    ['history:rows', [{ viewId: 1 }], 'rows', [{ viewId: 1 }]],
    ['history:search', [{ viewId: 2 }], 'search', [{ viewId: 2 }]],
    ['history:detail', [1, 'left', 3], 'commitDetail', [1, 'left', 3]],
    ['history:treeFiles', [1, 'right', 4], 'treeFiles', [1, 'right', 4]],
    ['history:compareRows', [1, 'left', 2, 5], 'compareRows', [1, 'left', 2, 5]],
    ['history:correspondence', [1, 6], 'correspondence', [1, 6]],
    ['history:fileDiff', [{ viewId: 3 }], 'fileDiff', [{ viewId: 3 }]],
    ['history:fileContent', [{ viewId: 4 }], 'fileContent', [{ viewId: 4 }]],
    ['history:openExternalDiff', [{ viewId: 5 }], 'openExternalDiff', [{ viewId: 5 }]],
    ['external:open', ['outputRepo', 'editor'], 'open', ['outputRepo', 'editor']],
    ['settings:getExternalTools', [], 'externalTools', []],
    ['settings:setExternalTools', [{ editorCommand: 'code' }], 'saveExternalTools', [{ editorCommand: 'code' }]],
    ['settings:getUiPreferences', [], 'uiPreferences', []],
    ['settings:setUiPreferences', [{ showTags: false }], 'saveUiPreferences', [{ showTags: false }]],
  ])('%s は AppController の対応する操作へ引数を渡し、結果を返す', async (channel, args, method, expected) => {
    calls.length = 0;
    await expect(call(channel, ...args)).resolves.toEqual({ ok: true, value: `${method}-result` });
    expect(calls.at(-1)).toEqual([method, expected]);
  });

  it('MCP の設定・状態を MCP 管理へ委ねる', async () => {
    await expect(call('mcp:getStatus')).resolves.toEqual({ ok: true, value: { state: 'disabled' } });
    await expect(call('mcp:getSettings')).resolves.toEqual({ ok: true, value: mcpSettings });
    await expect(call('mcp:saveSettings', { enabled: true, port: 47390 })).resolves.toEqual({
      ok: true,
      value: mcpSettings,
    });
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
    expect(toIpcError(Object.assign(new Error('n'), { code: 42 }))).toEqual({ code: 'INTERNAL_ERROR', message: 'n' });
  });

  it.each<[string, Record<string, unknown>, unknown]>([
    ['details', { details: [1], errors: [2], detail: 3 }, [1]],
    ['errors', { errors: [2], detail: 3 }, [2]],
    ['detail', { detail: 3 }, 3],
  ])('例外の %s を詳細として返す', (_key, extra, details) => {
    expect(toIpcError(Object.assign(new Error('m'), { code: 'X', ...extra }))).toEqual({
      code: 'X',
      message: 'm',
      details,
    });
  });
});
