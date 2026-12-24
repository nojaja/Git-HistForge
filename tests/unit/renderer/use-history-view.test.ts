import type { HistoryRow, HistoryRowsRequest, HistoryViewInfo, OpenHistoryRequest } from '@shared/types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setApi } from '../../../src/renderer/api';
import { ROW_CHUNK, useHistoryView } from '../../../src/renderer/composables/useHistoryView';
import { createFakeApi, type FakeHandlers, FakeIpcFailure } from '../../helpers/fake-api';

const REQUEST: OpenHistoryRequest = { source: 'plan', mode: 'aligned' };
const FAILED = '読めません';

/** 履歴ビューの情報。 */
function info(overrides: Partial<HistoryViewInfo> = {}): HistoryViewInfo {
  return {
    viewId: 1,
    source: 'plan',
    mode: 'aligned',
    left: { rowCount: 250, laneCount: 1 },
    right: { rowCount: 250, laneCount: 1 },
    predictionError: null,
    ...overrides,
  };
}

/** 要求された範囲の行。 */
function rowsFor(request: HistoryRowsRequest): HistoryRow[] {
  return Array.from({ length: request.count }, (_, offset) => ({
    index: request.start + offset,
    sha: null,
    origSha: null,
    placeholder: null,
    subject: `${request.side}-${request.viewId}-${request.start + offset}`,
    authorName: '',
    authorTime: null,
    refs: [],
    layout: { lane: null, color: null, isMerge: false, hasRefs: false, segments: [] },
    badges: [],
    counterpart: null,
  }));
}

/** 偽の API を差し込む。 */
function install(handlers: FakeHandlers): void {
  setApi(createFakeApi(handlers));
}

/** 解決を外から制御できる Promise。 */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('履歴ビューの読み込み', () => {
  afterEach(() => setApi(null));

  it('行は 100 行単位で読み、範囲の端も含めて読み、読み込み済み・読み込み中の単位は重ねて要求しない', async () => {
    expect(ROW_CHUNK).toBe(100);
    const rows = vi.fn(rowsFor);
    install({ 'history:open': () => info(), 'history:rows': rows });
    const view = useHistoryView();
    await view.ensure('left', 0, 10);
    expect(rows).not.toHaveBeenCalled();
    await view.open(REQUEST);
    expect(view.hasRows('left')).toBe(false);
    await Promise.all([view.ensure('left', 150, 100), view.ensure('left', 199, 1)]);
    expect(rows.mock.calls.map(([request]) => request)).toEqual([
      { viewId: 1, side: 'left', start: 100, count: 100 },
      { viewId: 1, side: 'left', start: 200, count: 100 },
    ]);
    await view.ensure('left', 120, 5);
    expect(rows).toHaveBeenCalledTimes(2);
    expect(view.hasRows('left')).toBe(true);
    expect(view.hasRows('right')).toBe(false);
    expect(view.rowAt('left', 249)?.subject).toBe('left-1-249');
    expect(view.rowAt('left', 0)).toBeUndefined();
  });

  it('範囲の先頭が負なら最初の単位から読み、最後の行までで止める', async () => {
    const rows = vi.fn(rowsFor);
    install({ 'history:open': () => info({ right: { rowCount: 100, laneCount: 1 } }), 'history:rows': rows });
    const view = useHistoryView();
    await view.open(REQUEST);
    await view.ensure('right', -50, 500);
    expect(rows.mock.calls.map(([request]) => request.start)).toEqual([0]);
  });

  it('開き直したら読み込み済みの行を捨て、古いビューの行は反映しない', async () => {
    const slow = deferred<HistoryRow[]>();
    let viewId = 1;
    install({
      'history:open': () => info({ viewId }),
      'history:rows': (request) => (request.viewId === 1 ? slow.promise : rowsFor(request)),
    });
    const view = useHistoryView();
    await view.open(REQUEST);
    const loading = view.ensure('left', 0, 1);
    viewId = 2;
    await view.open(REQUEST);
    slow.resolve(rowsFor({ viewId: 1, side: 'left', start: 0, count: 100 }));
    await loading;
    expect(view.hasRows('left')).toBe(false);
    await view.ensure('left', 0, 1);
    expect(view.rowAt('left', 0)?.subject).toBe('left-2-0');
  });

  it('行の読み込みに失敗したら、表示中のビューのものだけエラーにする', async () => {
    install({
      'history:open': () => info(),
      'history:rows': () => {
        throw new FakeIpcFailure({ code: 'IO', message: FAILED });
      },
    });
    const view = useHistoryView();
    await view.open(REQUEST);
    await view.ensure('left', 0, 1);
    expect(view.error.value).toBe(FAILED);
  });

  it('後から始めた open だけを反映し、開いている間は opening を立てる', async () => {
    const first = deferred<HistoryViewInfo>();
    let call = 0;
    install({ 'history:open': () => (++call === 1 ? first.promise : info({ viewId: 2 })) });
    const view = useHistoryView();
    const older = view.open(REQUEST);
    expect(view.opening.value).toBe(true);
    await view.open(REQUEST);
    expect(view.opening.value).toBe(false);
    first.resolve(info({ viewId: 1 }));
    await older;
    expect(view.info.value?.viewId).toBe(2);
    expect(view.opening.value).toBe(false);
  });

  it('要求と違う編集元の応答はエラーにして表示を消す', async () => {
    install({ 'history:open': () => info({ sourceId: 'other' }) });
    const view = useHistoryView();
    await view.open({ ...REQUEST, sourceId: 'b' });
    expect(view.info.value).toBeNull();
    expect(view.error.value).toBe('履歴を要求した編集元を確認できません。アプリを再起動してから開き直してください。');
  });

  it('開くのに失敗したらエラーを示す', async () => {
    install({
      'history:open': () => {
        throw new FakeIpcFailure({ code: 'IO', message: FAILED });
      },
    });
    const view = useHistoryView();
    await view.open(REQUEST);
    expect(view.error.value).toBe(FAILED);
    expect(view.opening.value).toBe(false);
  });

  it.each<[string, Partial<HistoryViewInfo>, number]>([
    ['同じ表示で予測できなくなった場合は前の予測を残す', {}, 1],
    ['表示元が変わった場合は新しい表示にする', { source: 'replay' }, 2],
    ['表示方法が変わった場合は新しい表示にする', { mode: 'independent' }, 2],
  ])('%s', async (_title, change, expected) => {
    let next = info();
    install({ 'history:open': () => next, 'history:rows': rowsFor });
    const view = useHistoryView();
    await view.open(REQUEST);
    await view.ensure('left', 0, 1);
    next = info({ viewId: 2, predictionError: 'レシピにエラーがあります', ...change });
    await view.open(REQUEST);
    expect(view.error.value).toBe('レシピにエラーがあります');
    expect(view.info.value?.viewId).toBe(expected);
    expect(view.hasRows('left')).toBe(expected === 1);
  });

  it('前の表示も予測できていなかった場合は新しい表示にする', async () => {
    let next = info({ predictionError: '前のエラー' });
    install({ 'history:open': () => next });
    const view = useHistoryView();
    await view.open(REQUEST);
    next = info({ viewId: 2, predictionError: '次のエラー' });
    await view.open(REQUEST);
    expect(view.info.value?.viewId).toBe(2);
  });
});
