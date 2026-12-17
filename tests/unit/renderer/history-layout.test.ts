import type { CommitDetail, HistoryViewInfo } from '@shared/types';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setApi } from '../../../src/renderer/api';
import HistoryCompare from '../../../src/renderer/components/HistoryCompare.vue';
import CommitEditTab from '../../../src/renderer/components/plan/CommitEditTab.vue';
import SplitHandle from '../../../src/renderer/components/SplitHandle.vue';
import { createFakeApi, type FakeApi } from '../../helpers/fake-api';

const SPLIT_HANDLE = '[data-testid="split-handle"]';

/**
 * 開くたびにビュー ID を変える偽の API を設定する。
 * @returns API
 */
function installApi(): FakeApi {
  let viewId = 0;
  const api = createFakeApi({
    'history:open': (): HistoryViewInfo => ({
      viewId: ++viewId,
      source: 'plan',
      mode: 'aligned',
      left: { rowCount: 3, laneCount: 1 },
      right: { rowCount: 3, laneCount: 1 },
      predictionError: null,
    }),
    'history:rows': () => [],
  });
  setApi(api);
  return api;
}

/**
 * 行の取得要求のビュー ID を返す。
 * @param api API
 * @returns ビュー ID の一覧
 */
function requestedViews(api: FakeApi): number[] {
  return api.calls
    .filter((entry) => entry.channel === 'history:rows')
    .map((entry) => (entry.args[0] as { viewId: number }).viewId);
}

describe('履歴表示のレイアウト', () => {
  beforeEach(() => setActivePinia(createPinia()));
  afterEach(() => setApi(null));

  it('表示を作り直すと、スクロールしなくても新しいビューの行を取り直す', async () => {
    const api = installApi();
    const wrapper = mount(HistoryCompare, { props: { source: 'plan', reloadKey: 1 } });
    await flushPromises();
    expect(requestedViews(api)).toContain(1);
    await wrapper.setProps({ reloadKey: 2 });
    await flushPromises();
    expect(requestedViews(api)).toContain(2);
  });

  it('比較表示では左右のグラフの間に仕切りを置き、片側表示では置かない', async () => {
    installApi();
    const wrapper = mount(HistoryCompare, { props: { source: 'plan', compare: true } });
    await flushPromises();
    expect(wrapper.findAll(SPLIT_HANDLE)).toHaveLength(1);
    await wrapper.setProps({ compare: false });
    expect(wrapper.findAll(SPLIT_HANDLE)).toHaveLength(0);
  });

  it.each<['vertical' | 'horizontal', string, number]>([
    ['vertical', 'ArrowLeft', -16],
    ['vertical', 'ArrowRight', 16],
    ['horizontal', 'ArrowUp', -16],
    ['horizontal', 'ArrowDown', 16],
    ['vertical', 'ArrowUp', 0],
  ])('仕切り（%s）のキー %s で %s px 動かす', async (orientation, key, delta) => {
    const wrapper = mount(SplitHandle, { props: { orientation, label: 'x' } });
    await wrapper.trigger('keydown', { key });
    expect(wrapper.emitted('resize')?.[0]).toEqual(delta === 0 ? undefined : [delta]);
  });

  it('仕切りのドラッグで移動量を通知し、離すと止める', async () => {
    const wrapper = mount(SplitHandle, { props: { orientation: 'vertical', label: 'x' } });
    await wrapper.trigger('mousedown', { clientX: 100, clientY: 0 });
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 130, clientY: 0 }));
    window.dispatchEvent(new MouseEvent('mouseup'));
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 200, clientY: 0 }));
    expect(wrapper.emitted('resize')).toEqual([[30]]);
  });

  it('個別コミット編集は最初の入力欄へフォーカスできる', () => {
    const person = { name: 'A', email: 'a@example.com', date: '1700000000 +0900' };
    const detail: CommitDetail = {
      sha: 'a'.repeat(40),
      parents: [],
      author: person,
      committer: person,
      message: 'm\n',
      refs: [],
      files: [],
    };
    const wrapper = mount(CommitEditTab, { props: { detail }, attachTo: document.body });
    (wrapper.vm as unknown as { focus(): void }).focus();
    expect(document.activeElement).toBe(wrapper.find('input').element);
    wrapper.unmount();
  });
});
