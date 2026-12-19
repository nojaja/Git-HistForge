import type { HistoryViewInfo, SessionView } from '@shared/types';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import { setApi } from '../../../src/renderer/api';
import InterventionPanel from '../../../src/renderer/components/InterventionPanel.vue';
import { usePlanStore } from '../../../src/renderer/stores/plan';
import { useSessionStore } from '../../../src/renderer/stores/session';
import CompleteView from '../../../src/renderer/views/CompleteView.vue';
import PlanView from '../../../src/renderer/views/PlanView.vue';
import ReplayView from '../../../src/renderer/views/ReplayView.vue';
import { createFakeApi, type FakeApi, type FakeHandlers, FakeIpcFailure } from '../../helpers/fake-api';
import { sessionView } from '../../helpers/session-view';

const AT = '2026-01-01T00:00:00.000Z';
const EXTERNAL_UPDATE = '[data-testid="external-update"]';
const GRAPH_VIEWPORT = '[data-testid="graph-viewport"]';

const historyInfo: HistoryViewInfo = {
  viewId: 1,
  source: 'plan',
  mode: 'aligned',
  left: { rowCount: 0, laneCount: 0 },
  right: { rowCount: 0, laneCount: 0 },
  predictionError: null,
};

/**
 * 履歴表示などの共通の偽の処理に、テストごとの処理を加えた API を設定する。
 * @param handlers テストごとの処理
 * @returns API
 */
function installApi(handlers: FakeHandlers = {}): FakeApi {
  const api = createFakeApi({
    'history:open': () => historyInfo,
    'history:rows': () => [],
    'history:search': () => [],
    'plan:validate': () => [],
    'replay:changes': () => [],
    'log:read': () => [],
    ...handlers,
  });
  setApi(api);
  return api;
}

/**
 * 開いているワークスペースを設定する。
 * @param view ワークスペース
 */
function openWorkspace(view: SessionView): void {
  useSessionStore().view = view;
  usePlanStore().syncFromSession(view);
}

/**
 * 確認ダイアログの応答を差し替える。
 * @param answer 応答
 * @returns 差し替えた関数
 */
function stubConfirm(answer: boolean) {
  const confirm = vi.fn(() => answer);
  vi.stubGlobal('confirm', confirm);
  return confirm;
}

/** 非同期の更新を待つ。 */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await nextTick();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('画面', () => {
  beforeEach(() => setActivePinia(createPinia()));
  afterEach(() => {
    setApi(null);
    vi.unstubAllGlobals();
  });

  it('Plan: 下書きがある間に外部更新されたらバナーを出し、最新を読み込める（G7）', async () => {
    installApi();
    openWorkspace(sessionView({ recipe: { revision: 1 } }));
    const wrapper = mount(PlanView);
    const plan = usePlanStore();
    plan.edit((recipe) => {
      recipe.emptyCommitPolicy = 'keep';
    });
    await settle();
    expect(wrapper.find('[data-testid="unsaved"]').exists()).toBe(true);

    const latest = sessionView({ recipe: { revision: 2 } });
    useSessionStore().view = latest;
    plan.syncFromSession(latest);
    await settle();
    expect(wrapper.find(EXTERNAL_UPDATE).exists()).toBe(true);

    await wrapper.find(`${EXTERNAL_UPDATE} button`).trigger('click');
    expect(plan.dirty).toBe(false);
    expect(plan.baseRevision).toBe(2);
    expect(wrapper.find(EXTERNAL_UPDATE).exists()).toBe(false);
  });

  it('Plan: 比較表示は切り替えるたびに予測グラフを出し入れできる', async () => {
    installApi();
    openWorkspace(sessionView());
    const wrapper = mount(PlanView);
    await settle();
    const toggle = wrapper.get('[data-testid="compare-toggle"]');
    for (const [checked, graphs] of [
      [true, 2],
      [false, 1],
      [true, 2],
    ] as const) {
      await toggle.setValue(checked);
      await settle();
      expect((toggle.element as HTMLInputElement).checked).toBe(checked);
      expect(wrapper.findAll(GRAPH_VIEWPORT)).toHaveLength(graphs);
    }
  });

  it('Plan: ブランチの選択と置換ルールの追加は下書きになり、保存を呼べる', async () => {
    const api = installApi({ 'plan:save': (recipe) => ({ ...recipe, revision: recipe.revision + 1 }) });
    openWorkspace(sessionView());
    const wrapper = mount(PlanView);
    await settle();
    // 履歴グラフ（比較表示 OFF の既定では編集元のみ）が描画される（型専用 import で部品が消えた不具合の回帰確認）
    expect(wrapper.findAll(GRAPH_VIEWPORT)).toHaveLength(1);

    await wrapper.find('[data-testid="add-replace-rule"]').trigger('click');
    expect(wrapper.findAll('[data-testid="replace-rule"]')).toHaveLength(1);
    const develop = wrapper.findAll('.branches input[type="checkbox"]')[0];
    await develop?.setValue(true);
    expect(usePlanStore().draft?.selectedBranches).toContain('develop');

    await wrapper.find('[data-testid="save-recipe"]').trigger('click');
    await settle();
    expect(api.calls.some((call) => call.channel === 'plan:save')).toBe(true);
    expect(wrapper.find('[data-testid="start-replay"]').attributes('disabled')).toBeDefined();
  });

  it('介入パネル: 未解消のまま確定しようとしたら確認のうえ強制する', async () => {
    const resolved: boolean[] = [];
    installApi({
      'replay:resolve': (force) => {
        resolved.push(force);
        if (!force) throw new FakeIpcFailure({ code: 'CONFLICT_UNRESOLVED', message: '未解消です' });
        return undefined;
      },
    });
    stubConfirm(true);
    const wrapper = mount(InterventionPanel, {
      props: {
        state: 'PAUSED_CONFLICT',
        pause: { reason: 'conflict', kind: 'merge_conflict', files: ['src/a.ts'], collisions: [], at: AT },
        currentMessage: null,
      },
    });
    await settle();
    expect(wrapper.find('[data-testid="pause-reason"]').text()).toContain('コンフリクト');

    await wrapper.find('[data-testid="action-resolve"]').trigger('click');
    await settle();
    expect(resolved).toEqual([false, true]);
  });

  it('介入パネル: 検証失敗時は失敗したタスクを表示し、スキップは確認を取り消せる', async () => {
    const api = installApi({ 'replay:skip': () => undefined });
    stubConfirm(false);
    const wrapper = mount(InterventionPanel, {
      props: {
        state: 'PAUSED_VERIFY_FAILED',
        pause: {
          reason: 'verify_failed',
          taskId: 't1',
          taskName: 'build',
          exitCode: 2,
          timedOut: false,
          killedByUser: false,
          at: AT,
        },
        currentMessage: 'msg',
      },
    });
    expect(wrapper.find('[data-testid="pause-reason"]').text()).toContain('build');
    await wrapper.find('[data-testid="action-skip"]').trigger('click');
    await settle();
    expect(api.calls.some((call) => call.channel === 'replay:skip')).toBe(false);
  });

  it('Replay: 最終化は確認のうえで実行する', async () => {
    const api = installApi({ 'replay:finalize': () => undefined });
    const confirm = stubConfirm(true);
    openWorkspace(
      sessionView({
        state: 'READY_TO_FINALIZE',
        session: {
          replay: {
            recipeRevision: 1,
            totalCommits: 4,
            confirmedCount: 4,
            startedAt: AT,
            finishedAt: null,
            current: null,
            pause: null,
          },
        },
      }),
    );
    const wrapper = mount(ReplayView);
    await settle();
    expect(wrapper.find('[data-testid="replay-progress"]').text()).toContain('4 / 4');

    await wrapper.find('[data-testid="finalize"]').trigger('click');
    await settle();
    expect(confirm).toHaveBeenCalledWith(
      '出力リポジトリから旧オブジェクトを除去します（.source-mirror/ と元リポジトリは保持されます）。この操作は取り消せません',
    );
    expect(api.calls.some((call) => call.channel === 'replay:finalize')).toBe(true);
  });

  it('Complete: 安全性バッジとソースミラーの注意を表示し、出力リポジトリをターミナルで開ける（G9）', async () => {
    const api = installApi({ 'external:open': () => undefined, 'replay:reset': () => undefined });
    openWorkspace(
      sessionView({
        state: 'COMPLETED',
        session: {
          result: {
            commitsBefore: 3,
            commitsAfter: 2,
            dropped: 1,
            squashed: 0,
            manuallyModified: 0,
            mergesBecameNonMerge: 0,
            tagsRetargeted: 0,
            verifyRuns: 2,
            verifySkipped: 0,
            firstChangedCommits: [],
            refMap: [{ ref: 'refs/heads/main', from: 'a'.repeat(40), to: 'c'.repeat(40) }],
            purgeVerified: true,
            remoteVerifiedEmpty: true,
          },
        },
      }),
    );
    const wrapper = mount(CompleteView);
    expect(wrapper.find('[data-testid="remote-badge"]').text()).toContain('未設定（確認済み）');
    expect(wrapper.find('[data-testid="purge-badge"]').exists()).toBe(true);
    const warning = wrapper.find('[data-testid="mirror-warning"]');
    expect(warning.text()).toContain('.source-mirror/');

    await warning.find('button').trigger('click');
    await settle();
    expect(api.calls.find((call) => call.channel === 'external:open')?.args).toEqual(['workspace', 'folder']);

    await wrapper.get('[data-testid="open-terminal"]').trigger('click');
    await settle();
    expect(api.calls.filter((call) => call.channel === 'external:open').at(-1)?.args).toEqual([
      'outputRepo',
      'terminal',
    ]);
    expect(wrapper.find('.main-pane [data-testid="summary-grid"]').exists()).toBe(true);
    expect(wrapper.find('.left .history-compare').exists()).toBe(true);
    expect(wrapper.find('.right .tabs').exists()).toBe(true);
    const confirm = stubConfirm(false);
    const reset = wrapper.get('[data-testid="rebuild"]');
    await reset.trigger('click');
    expect(api.calls.some((call) => call.channel === 'replay:reset')).toBe(false);
    confirm.mockReturnValue(true);
    await reset.trigger('click');
    await settle();
    expect(api.calls.some((call) => call.channel === 'replay:reset')).toBe(true);
  });
});
