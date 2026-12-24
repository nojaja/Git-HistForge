import type { RecentWorkspace, SessionState } from '@shared/types';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setApi } from '../../../src/renderer/api';
import { screenFor, useSessionStore } from '../../../src/renderer/stores/session';
import { createFakeApi, type FakeHandlers, FakeIpcFailure } from '../../helpers/fake-api';
import { sessionView } from '../../helpers/session-view';

const FAILED = '失敗しました';
const RECENT: RecentWorkspace[] = [
  { path: '/ws', state: 'PLANNING', progress: null, openedAt: '2026-01-01T00:00:00.000Z' },
];

/** 失敗を返すハンドラ。 */
function fail(): () => never {
  return () => {
    throw new FakeIpcFailure({ code: 'IO', message: FAILED });
  };
}

/** 偽の API を差し込んでストアを返す。 */
function setup(handlers: FakeHandlers = {}): ReturnType<typeof useSessionStore> {
  setApi(createFakeApi({ 'workspace:listRecent': () => RECENT, ...handlers }));
  return useSessionStore();
}

describe('session ストアの詳細', () => {
  beforeEach(() => setActivePinia(createPinia()));
  afterEach(() => setApi(null));

  it.each<SessionState>(['VERIFYING', 'PAUSED_CONFLICT', 'PAUSED_USER', 'FINALIZING'])('%s はリプレイ画面', (state) => {
    expect(screenFor(sessionView({ state }))).toBe('replay');
  });

  it('開いているワークスペースの状態を示し、未オープンなら null', async () => {
    const store = setup({ 'workspace:current': () => sessionView({ state: 'REPLAYING' }) });
    expect(store.state).toBeNull();
    await store.init();
    expect(store.state).toBe('REPLAYING');
    expect(store.recent).toEqual(RECENT);
  });

  it('取り込みの進捗は空行を除き、最新 200 行だけを残す', async () => {
    const api = createFakeApi({ 'workspace:current': () => null, 'workspace:listRecent': () => [] });
    setApi(api);
    const store = useSessionStore();
    await store.init();
    api.emit('importProgress', `${Array.from({ length: 205 }, (_, index) => `line${index}`).join('\r\n')}\n\n`);
    expect(store.importLog).toHaveLength(200);
    expect(store.importLog[0]).toBe('line5');
    expect(store.importLog.at(-1)).toBe('line204');
  });

  it('再初期化と破棄で通知の購読を解除する', async () => {
    const api = createFakeApi({ 'workspace:current': () => null, 'workspace:listRecent': () => [] });
    setApi(api);
    const store = useSessionStore();
    await store.init();
    await store.init();
    store.dispose();
    api.emit('session', sessionView());
    expect(store.view).toBeNull();
  });

  it('最近のワークスペースを読めなくても直前の操作の結果は保ち、エラーを示す', async () => {
    const store = setup({ 'workspace:open': () => sessionView(), 'workspace:listRecent': fail() });
    expect(await store.open('/ws')).toBe(true);
    expect(store.view).not.toBeNull();
    expect(store.error).toBe(FAILED);
  });

  it('取り込みの中止を要求し、失敗はエラーにする', async () => {
    const cancel = vi.fn();
    const store = setup({ 'workspace:cancelImport': cancel });
    await store.cancelImport();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(store.error).toBeNull();
    setApi(createFakeApi({ 'workspace:cancelImport': fail() }));
    await store.cancelImport();
    expect(store.error).toBe(FAILED);
  });

  it('作り直しを指定したら再構築として開く', async () => {
    const rebuild = vi.fn(() => sessionView());
    const store = setup({ 'workspace:rebuild': rebuild });
    expect(await store.open('/ws', true)).toBe(true);
    expect(rebuild).toHaveBeenCalledWith('/ws');
  });

  it('作成に成功したら開いたワークスペースを示し、取り込みログを消してから始める', async () => {
    const store = setup({ 'workspace:create': () => sessionView() });
    store.importLog = ['old'];
    expect(await store.create({ sourceUri: 'x', parentDir: '/p', workspaceName: 'w' })).toBe(true);
    expect(store.importLog).toEqual([]);
    expect(store.screen).toBe('plan');
    expect(store.recent).toEqual(RECENT);
  });

  it.each<[string, string, boolean]>([
    ['開いているワークスペースを破棄したら閉じる', '/ws', true],
    ['別のワークスペースを破棄しても開いたまま', '/other', false],
  ])('%s', async (_title, path, closed) => {
    const discard = vi.fn();
    const store = setup({ 'workspace:open': () => sessionView(), 'workspace:discard': discard });
    await store.open('/ws');
    await store.discard(path);
    expect(discard).toHaveBeenCalledWith(path);
    expect(store.view === null).toBe(closed);
  });
});
