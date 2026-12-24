import type { ExecutionLogRecord, WorktreeChange } from '@shared/types';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setApi } from '../../../src/renderer/api';
import { LOG_LIMIT, useReplayStore } from '../../../src/renderer/stores/replay';
import { createFakeApi, type FakeHandlers, FakeIpcFailure } from '../../helpers/fake-api';

const FAILED = '失敗しました';

/** 失敗を返すハンドラ。 */
function fail(code: string): () => never {
  return () => {
    throw new FakeIpcFailure({ code, message: FAILED });
  };
}

/** ログ1件。 */
function record(message: string): ExecutionLogRecord {
  return { v: 1, seq: 0, kind: 'app', level: 'info', message, at: '2026-01-01T00:00:00.000Z' };
}

/** 作業ツリーの変更。 */
function change(path: string): WorktreeChange {
  return { status: ' M', path };
}

/** 偽の API を差し込んでストアを返す。 */
function setup(handlers: FakeHandlers = {}): ReturnType<typeof useReplayStore> {
  setApi(createFakeApi({ 'replay:changes': () => [], ...handlers }));
  return useReplayStore();
}

describe('replay ストアの詳細', () => {
  beforeEach(() => setActivePinia(createPinia()));
  afterEach(() => setApi(null));

  it('ログ件数の上限は 5000 件', () => {
    expect(LOG_LIMIT).toBe(5000);
  });

  it('ログを読めなければ空にし、再初期化では前の購読を解除する', async () => {
    const api = createFakeApi({ 'log:read': fail('IO') });
    setApi(api);
    const store = useReplayStore();
    store.logs = [record('old')];
    await store.init();
    expect(store.logs).toEqual([]);
    await store.init();
    api.emit('log', [record('once')]);
    expect(store.logs).toEqual([record('once')]);
    store.dispose();
    api.emit('log', [record('after')]);
    expect(store.logs).toEqual([]);
  });

  it('閉じると変更ファイルと選択も消す', async () => {
    const store = setup({ 'replay:changes': () => [change('a')] });
    await store.refreshChanges();
    store.dispose();
    expect(store.changes).toEqual([]);
    expect(store.selected).toEqual([]);
  });

  it('操作中は別の操作を受け付けず、成功したら前のエラーを消す', async () => {
    let finish!: () => void;
    const start = vi.fn(() => new Promise<undefined>((resolve) => (finish = () => resolve(undefined))));
    const store = setup({ 'replay:start': start, 'replay:resume': fail('HEAD_MISMATCH') });
    expect(await store.act('replay:resume')).toBe(false);
    expect(store.error).toBe(FAILED);
    const pending = store.act('replay:start');
    expect(store.running).toBe('replay:start');
    expect(store.error).toBeNull();
    expect(store.errorCode).toBeNull();
    expect(await store.retry(null)).toBe(false);
    expect(await store.resolve(false)).toBe(false);
    finish();
    expect(await pending).toBe(true);
    expect(store.running).toBeNull();
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('UiError でない失敗はエラーコードを持たない', async () => {
    const store = setup({
      'replay:abort': () => {
        throw new Error('boom');
      },
    });
    expect(await store.act('replay:abort')).toBe(false);
    expect(store.error).toBe('boom');
    expect(store.errorCode).toBeNull();
  });

  it('一時停止の成否を返し、失敗はエラーを示す', async () => {
    const store = setup({ 'replay:pause': () => undefined });
    expect(await store.pause()).toBe(true);
    expect(store.error).toBeNull();
    setApi(createFakeApi({ 'replay:pause': fail('IO') }));
    expect(await store.pause()).toBe(false);
    expect(store.error).toBe(FAILED);
  });

  it('解決は強制の指定を渡し、変更ファイルを読み直す', async () => {
    const resolve = vi.fn();
    const store = setup({ 'replay:resolve': resolve, 'replay:changes': () => [change('x')] });
    expect(await store.resolve(true)).toBe(true);
    expect(resolve).toHaveBeenCalledWith(true);
    expect(store.changes).toEqual([change('x')]);
  });

  it('変更ファイルの読み直しでは、消えたものの選択を外し、新しいものを選び、外した選択は保つ', async () => {
    let next = [change('a'), change('b')];
    const store = setup({ 'replay:changes': () => next });
    await store.refreshChanges();
    store.toggle('b');
    expect(store.selected).toEqual(['a']);
    next = [change('b'), change('c')];
    await store.refreshChanges();
    expect(store.selected).toEqual(['c']);
    store.toggle('b');
    expect(store.selected).toEqual(['c', 'b']);
  });

  it('変更ファイルを読めなければ変更と選択を空にする', async () => {
    const store = setup({ 'replay:changes': () => [change('a')] });
    await store.refreshChanges();
    setApi(createFakeApi({ 'replay:changes': fail('IO') }));
    await store.refreshChanges();
    expect(store.changes).toEqual([]);
    expect(store.selected).toEqual([]);
  });
});
