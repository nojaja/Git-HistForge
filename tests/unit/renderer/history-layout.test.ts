import type { CommitDetail, HistoryRow, HistoryViewInfo } from '@shared/types';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setApi } from '../../../src/renderer/api';
import CommitDetailPanel from '../../../src/renderer/components/CommitDetailPanel.vue';
import HistoryCompare from '../../../src/renderer/components/HistoryCompare.vue';
import SplitHandle from '../../../src/renderer/components/SplitHandle.vue';
import { usePlanStore } from '../../../src/renderer/stores/plan';
import { useSessionStore } from '../../../src/renderer/stores/session';
import PlanView from '../../../src/renderer/views/PlanView.vue';
import { createFakeApi, type FakeApi, type FakeHandlers } from '../../helpers/fake-api';
import { sessionView } from '../../helpers/session-view';

vi.mock('../../../src/renderer/components/MonacoDiff.vue', () => ({
  __esModule: true,
  default: {
    props: ['content', 'highlights'],
    template: '<pre data-testid="monaco-diff">{{ content.after?.text }} {{ highlights?.after.length ?? 0 }}</pre>',
  },
}));

const SHA = 'a'.repeat(40);
const person = { name: 'A', email: 'a@example.com', date: '1700000000 +0900' };
const detail: CommitDetail = { sha: SHA, origSha: SHA, parents: [], author: person, committer: person, message: 'm\n', refs: [], files: [] };
const row: HistoryRow = {
  index: 0, sha: SHA, origSha: SHA, placeholder: null, subject: 'm', authorName: 'A', authorTime: 1700000000,
  refs: [], layout: { lane: 0, color: 0, isMerge: false, hasRefs: false, segments: [] }, badges: [], counterpart: 0,
};
const SPLIT_HANDLE = '[data-testid="split-handle"]';
const EDIT_MESSAGE = '[data-testid="edit-message"]';
const MONACO = '[data-testid="monaco-diff"]';
const RENAMED_FROM = 'before.txt';

/**
 * 開くたびにビュー ID を変える偽の API を設定する。
 * @param handlers テスト固有の処理
 * @returns API
 */
function installApi(handlers: FakeHandlers = {}): FakeApi {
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
    'history:rows': () => [row],
    'history:detail': () => detail,
    ...handlers,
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

  it('履歴ビューを開いて最初の行が届くまで描画準備のプログレスを表示する', async () => {
    let release!: (rows: HistoryRow[]) => void;
    const historyRows = new Promise<HistoryRow[]>((resolve) => { release = resolve; });
    installApi({ 'history:rows': () => historyRows });
    const wrapper = mount(HistoryCompare, { props: { source: 'plan' } });
    const progress = '[data-testid="graph-progress"]';
    expect(wrapper.get(progress).text()).toContain('描画を準備中');
    await flushPromises();
    expect(wrapper.find(progress).exists()).toBe(true);
    release([row]);
    await flushPromises();
    expect(wrapper.find(progress).exists()).toBe(false);
    wrapper.unmount();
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
    await wrapper.trigger('pointerdown', { pointerId: 1, clientX: 100 });
    window.dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, clientX: 130 }));
    window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1 }));
    window.dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, clientX: 200 }));
    expect(wrapper.emitted('drag')).toEqual([[30, false]]);
  });

  it('仕切りをダブルクリックすると既定位置への復元を要求する', async () => {
    const wrapper = mount(SplitHandle, { props: { orientation: 'vertical', label: '左右の幅を調整' } });
    expect(wrapper.element.tagName).toBe('HR');
    expect(wrapper.attributes('aria-valuenow')).toBe('50');
    await wrapper.trigger('dblclick');
    expect(wrapper.emitted('reset')).toHaveLength(1);
  });

  it('コミット詳細と変更ファイルを分け、仕切りで高さを変えられる', async () => {
    installApi();
    const wrapper = mount(CommitDetailPanel, {
      props: { viewId: 1, side: 'left', index: 0, compareFrom: null, correspondenceIndex: null },
    });
    await flushPromises();
    const content = wrapper.get<HTMLElement>('.detail-content');
    const handle = content.get(SPLIT_HANDLE);
    expect(content.get('.metadata-pane').text()).toContain('Author');
    expect(content.get('.files-pane').text()).toContain('編集元の変更のみ');
    expect(handle.element.previousElementSibling?.className).toBe('metadata-pane');
    expect(handle.element.nextElementSibling?.className).toBe('files-pane');
    expect(content.element.style.gridTemplateRows).toContain('0.55fr');
    Object.defineProperty(content.element, 'clientHeight', { value: 160 });
    await handle.trigger('keydown', { key: 'ArrowDown' });
    expect(content.element.style.gridTemplateRows).toContain('0.65fr');
    await handle.trigger('dblclick');
    expect(content.element.style.gridTemplateRows).toContain('0.55fr');
    wrapper.unmount();
  });

  it('Plan の中央に選択側の詳細を表示し、ファイルを選ぶと右のタブで差分を開く', async () => {
    const replacement = {
      oldPath: RENAMED_FROM, path: 'after.txt', oldBlob: 'b'.repeat(40), newBlob: 'c'.repeat(40),
      contentRuleNumbers: [1, 2], pathRuleNumbers: [3],
    };
    const api = installApi({
      'history:rows': async ({ side, viewId }) => {
        if (side === 'left') return [row];
        if (viewId > 1) await new Promise((resolve) => setTimeout(resolve, 20));
        return [{ ...row, badges: ['replacement', 'edited'], replacementRuleNumbers: [2, 3] }];
      },
      'history:detail': (_viewId, side) => ({
        ...detail,
        files: side === 'right' ? [{
          status: 'M', path: replacement.path, oldPath: null, oldBlob: SHA, newBlob: replacement.newBlob,
          added: 1, deleted: 1, replacement,
        }, { status: 'A', path: 'plain.txt', oldPath: null, oldBlob: null, newBlob: SHA, added: 1, deleted: 0 }] : [],
      }),
      'history:fileContent': (request) => {
        structuredClone(request);
        return { kind: 'text', before: { text: 'old', encoding: 'utf8' }, after: { text: 'new', encoding: 'utf8' } };
      },
      'history:treeFiles': () => [{
        status: '', path: 'src/unchanged.txt', oldPath: null, oldBlob: SHA, newBlob: SHA, added: null, deleted: null,
      }],
      'plan:searchPaths': ({ query }) => ({ paths: [query], total: 1, truncated: false }),
    });
    const session = sessionView();
    session.session.recipe.replaceRules = ['first', 'second', 'third'].map((id) => ({
      id, enabled: true, pattern: id, replacement: 'other', isRegex: false, caseSensitive: true,
      targets: { fileContent: true, filePath: false, commitMessage: false, authorCommitter: false },
    }));
    useSessionStore().view = session;
    usePlanStore().syncFromSession(session);
    const wrapper = mount(PlanView);
    await flushPromises();
    expect(wrapper.findAll('.rule-number').map((element) => element.text())).toEqual(['#1', '#2', '#3']);
    await wrapper.get('[data-testid="compare-toggle"]').setValue(true);
    await flushPromises();
    const graphRow = '[data-testid="graph-row"]';
    const left = wrapper.get('.history-graph[aria-label="編集元"]').get(graphRow);
    const right = wrapper.get('.history-graph[aria-label="予測"]').get(graphRow);
    expect(wrapper.get('[data-badge="replacement"]').text()).toBe('文字列置換 #2, #3');
    expect(wrapper.get('[data-badge="edited"]').text()).toBe('メタデータ編集');
    await left.trigger('click');
    await flushPromises();
    expect(wrapper.get('.main-pane > .commit-pane').text()).toContain('コミット詳細（編集元）');
    expect(wrapper.find(EDIT_MESSAGE).exists()).toBe(false);
    await right.trigger('click');
    await flushPromises();
    const pane = wrapper.get('.main-pane > .commit-pane');
    expect(wrapper.findAll('[data-testid="detail-panel"]')).toHaveLength(1);
    expect(pane.text()).toContain('コミット詳細（予測）');
    expect(pane.find(EDIT_MESSAGE).exists()).toBe(true);
    expect(pane.find('header button').exists()).toBe(false);
    await wrapper.get('[data-testid="main-tab-files"]').trigger('click');
    expect(pane.get('.files-pane').isVisible()).toBe(true);
    expect(pane.get<HTMLElement>('.metadata-pane').element.style.display).toBe('none');
    expect(pane.text()).toContain('plain.txt');
    await pane.get('[data-testid="only-rewrite-files"]').setValue(true);
    expect(pane.text()).not.toContain('plain.txt');
    expect(pane.findAll('button.replacement-badge').map((button) => button.text())).toEqual(['本文置換 #1', '本文置換 #2', 'パス置換 #3']);
    await pane.get('button.replacement-badge').trigger('click');
    expect(pane.get('[role="treeitem"][aria-selected="true"]').text()).toContain('本文置換 #1');
    await pane.get('.file-link').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-testid="plan-tab-file"]').classes()).toContain('active');
    await vi.waitFor(() => expect(wrapper.get(`.right ${MONACO}`).text()).toContain('new'));
    expect(wrapper.get('[data-testid="file-diff-kind"]').text()).toContain('差分');
    const badges = wrapper.findAll('.right button.replacement-badge');
    await badges[1]?.trigger('click');
    await flushPromises();
    expect(pane.find(MONACO).exists()).toBe(false);
    expect(api.calls.filter((call) => call.channel === 'history:fileContent').at(-1)?.args).toEqual([{
      viewId: 1,
      before: { side: 'left', path: replacement.oldPath, blob: replacement.oldBlob },
      after: { side: 'right', path: replacement.path, blob: replacement.newBlob },
      rule: { target: 'fileContent', number: 2 },
    }]);
    expect(wrapper.get('[data-testid="file-diff-kind"]').text()).toBe('本文置換 #2 の差分');
    await pane.get('[data-testid="all-files"]').setValue(true);
    await flushPromises();
    const folder = pane.get('[role="treeitem"][aria-expanded]');
    expect(folder.attributes('aria-expanded')).toBe('true');
    expect(pane.get('.file-link').text()).toBe('unchanged.txt');
    for (const label of ['全折りたたみ', '全展開']) {
      await pane.findAll('.tree-actions button').find((button) => button.text() === label)?.trigger('click');
      expect(folder.attributes('aria-expanded')).toBe(String(label === '全展開'));
    }
    await wrapper.get('[data-testid="file-delete-search"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-testid="plan-tab-delete"]').classes()).toContain('active');
    expect(wrapper.get('[data-testid="path-result"]').text()).toContain(RENAMED_FROM);
    expect(api.calls).toContainEqual({ channel: 'plan:searchPaths', args: [{ query: RENAMED_FROM, mode: 'exact', limit: 200 }] });
    await wrapper.get('[data-testid="plan-tab-file"]').trigger('click');
    await vi.waitFor(() => expect(wrapper.get(`.right ${MONACO}`).text()).toContain('new'));
    await wrapper.get('.right [data-testid="replace-pattern"]').setValue('new');
    await wrapper.get('form.file-search').trigger('submit');
    expect(wrapper.get('[data-testid="file-search-count"]').text()).toContain('1 箇所');
    expect(wrapper.get(`.right ${MONACO}`).text()).toContain('new 1');
    await wrapper.get('[data-testid="add-file-search-rule"]').trigger('click');
    expect(wrapper.get('[data-testid="plan-tab-replace"]').classes()).toContain('active');
    expect(usePlanStore().draft?.replaceRules.at(-1)).toMatchObject({ pattern: 'new', enabled: false, replacement: '' });
    await wrapper.get('[data-testid="main-tab-metadata"]').trigger('click');
    usePlanStore().edit((recipe) => { recipe.commitEdits[SHA] = { message: 'updated' }; });
    await vi.waitFor(() => expect(api.calls.some(
      ({ channel, args }) => channel === 'history:detail' && args[0] === 2 && args[1] === 'right',
    )).toBe(true));
    expect(pane.get<HTMLTextAreaElement>(EDIT_MESSAGE).element.value).toBe('updated');
    wrapper.unmount();
  });

  it('左右の詳細がグラフと同じ仕切り位置を共有し、予測側に入力欄を表示する', async () => {
    installApi();
    const wrapper = mount(HistoryCompare, { props: { source: 'plan', rightTitle: '予測' } });
    await flushPromises();
    await wrapper.get('[data-testid="graph-row"]').trigger('click');
    await flushPromises();
    const [left, right] = wrapper.findAll('[data-testid="detail-panel"]');
    expect(left?.text()).toContain('編集元');
    expect(left?.find('textarea').exists()).toBe(false);
    expect(right?.text()).toContain('予測');
    expect(right?.get('textarea').element.value).toBe('m\n');
    Object.defineProperty(wrapper.get('.compare-panes').element, 'clientWidth', { value: 400 });
    await wrapper.get('.detail .vertical').trigger('keydown', { key: 'ArrowRight' });
    expect(left?.attributes('style')).toMatch(/54(?:\.0)?%/);
    expect(wrapper.get('.compare-panes .pane').attributes('style')).toBe(left?.attributes('style'));
    wrapper.unmount();
  });
});
