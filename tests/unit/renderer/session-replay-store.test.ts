import type { ExecutionLogRecord, SessionState, WorktreeChange } from '@shared/types';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setApi } from '../../../src/renderer/api';
import { LOG_LIMIT, useReplayStore } from '../../../src/renderer/stores/replay';
import { screenFor, useSessionStore } from '../../../src/renderer/stores/session';
import { createFakeApi, FakeIpcFailure } from '../../helpers/fake-api';
import { sessionView } from '../../helpers/session-view';

const AT = '2026-01-01T00:00:00.000Z';
const FILE_A = 'a.txt';
const FILE_B = 'b.txt';

describe('screenFor', () => {
  it.each<[SessionState, 'start' | 'plan' | 'replay' | 'complete']>([
    ['INITIALIZING', 'start'],
    ['PLANNING', 'plan'],
    ['REPLAYING', 'replay'],
    ['PAUSED_VERIFY_FAILED', 'replay'],
    ['READY_TO_FINALIZE', 'replay'],
    ['ABORTED', 'replay'],
    ['COMPLETED', 'complete'],
    ['FAILED', 'start'],
  ])('%s は %s 画面', (state, expected) => {
    expect(screenFor(sessionView({ state }))).toBe(expected);
  });

  it('最終化に失敗したワークスペースはリプレイ画面、未オープンはスタート画面', () => {
    const failed = sessionView({
      state: 'FAILED',
      session: { lastError: { code: 'X', message: 'x', stage: 'finalizing', at: AT } },
    });
    expect(screenFor(failed)).toBe('replay');
    expect(screenFor(null)).toBe('start');
  });
});

describe('session ストア', () => {
  beforeEach(() => setActivePinia(createPinia()));
  afterEach(() => setApi(null));

  it('セッション変更・取り込み進捗の通知に追従する', async () => {
    const api = createFakeApi({ 'workspace:current': () => null, 'workspace:listRecent': () => [] });
    setApi(api);
    const store = useSessionStore();
    await store.init();
    expect(store.screen).toBe('start');

    api.emit('session', sessionView());
    expect(store.screen).toBe('plan');
    api.emit('importProgress', 'Receiving objects: 10%\rReceiving objects: 100%\n');
    expect(store.importLog).toEqual(['Receiving objects: 10%', 'Receiving objects: 100%']);
  });

  it('作成に失敗したらメッセージを残し、取り込み中を解除する', async () => {
    setApi(
      createFakeApi({
        'workspace:create': () => {
          throw new FakeIpcFailure({ code: 'CLONE_FAILED', message: '取り込みに失敗しました' });
        },
        'workspace:listRecent': () => [],
      }),
    );
    const store = useSessionStore();
    const ok = await store.create({ sourceUri: 'x', parentDir: '/p', workspaceName: 'w' });
    expect(ok).toBe(false);
    expect(store.importing).toBe(false);
    expect(store.error).toContain('取り込みに失敗しました');
  });

  it('閉じるとスタート画面に戻る', async () => {
    setApi(
      createFakeApi({
        'workspace:open': () => sessionView(),
        'workspace:close': () => undefined,
        'workspace:listRecent': () => [],
      }),
    );
    const store = useSessionStore();
    await store.open('/ws');
    expect(store.screen).toBe('plan');
    await store.close();
    expect(store.view).toBeNull();
  });
});

describe('replay ストア', () => {
  beforeEach(() => setActivePinia(createPinia()));
  afterEach(() => setApi(null));

  /**
   * 変更ファイルを返す API を用意する。
   * @param changes 作業ツリーの変更
   * @returns 呼び出し記録付きの API
   */
  function withChanges(changes: WorktreeChange[]) {
    const api = createFakeApi({ 'replay:changes': () => changes, 'replay:retry': () => undefined });
    setApi(api);
    return api;
  }

  it.each([
    { name: 'すべて選択なら files は null', deselect: null, expected: null },
    { name: '一部の選択ならそのファイルだけ', deselect: FILE_B, expected: [FILE_A] },
  ])('$name', async ({ deselect, expected }) => {
    const api = withChanges([
      { status: ' M', path: FILE_A },
      { status: '??', path: FILE_B },
    ]);
    const store = useReplayStore();
    await store.refreshChanges();
    expect(store.selected).toEqual([FILE_A, FILE_B]);
    if (deselect) store.toggle(deselect);

    await store.retry(null);
    const call = api.calls.find((entry) => entry.channel === 'replay:retry');
    expect(call?.args[0]).toEqual({ files: expected, edit: null });
  });

  it('失敗したらエラーコードを残す（HEAD 復旧の案内に使う）', async () => {
    setApi(
      createFakeApi({
        'replay:resume': () => {
          throw new FakeIpcFailure({ code: 'HEAD_MISMATCH', message: 'HEAD が違います' });
        },
        'replay:changes': () => [],
      }),
    );
    const store = useReplayStore();
    expect(await store.act('replay:resume')).toBe(false);
    expect(store.errorCode).toBe('HEAD_MISMATCH');
    expect(store.running).toBeNull();
  });

  it('ログは通知で追記され、上限を超えた古いものを捨てる', async () => {
    const record = (message: string): ExecutionLogRecord => ({
      v: 1,
      seq: 0,
      kind: 'app',
      level: 'info',
      message,
      at: AT,
    });
    const api = createFakeApi({ 'log:read': () => Array.from({ length: LOG_LIMIT }, () => record('m')) });
    setApi(api);
    const store = useReplayStore();
    await store.init();
    api.emit('log', [record('last')]);

    expect(store.logs).toHaveLength(LOG_LIMIT);
    expect(store.logs.at(-1)).toMatchObject({ message: 'last' });
    store.dispose();
    expect(store.logs).toEqual([]);
  });
});
