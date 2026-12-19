import type { HistoryViewInfo, RecentWorkspace, SessionView } from '@shared/types';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import { normalizeUiPreferences } from '../../../src/main/domain/app-settings';
import App from '../../../src/renderer/App.vue';
import { setApi } from '../../../src/renderer/api';
import InterventionPanel from '../../../src/renderer/components/InterventionPanel.vue';
import LogViewer from '../../../src/renderer/components/LogViewer.vue';
import { usePlanStore } from '../../../src/renderer/stores/plan';
import { usePreferencesStore } from '../../../src/renderer/stores/preferences';
import { useSessionStore } from '../../../src/renderer/stores/session';
import CompleteView from '../../../src/renderer/views/CompleteView.vue';
import PlanView from '../../../src/renderer/views/PlanView.vue';
import StartView from '../../../src/renderer/views/StartView.vue';
import { createFakeApi, type FakeApi, type FakeHandlers } from '../../helpers/fake-api';
import { sessionView } from '../../helpers/session-view';

const historyInfo: HistoryViewInfo = {
  viewId: 1,
  source: 'plan',
  mode: 'aligned',
  left: { rowCount: 0, laneCount: 0 },
  right: { rowCount: 0, laneCount: 0 },
  predictionError: null,
};

/**
 * テスト用の偽 API を設定する。
 * @param handlers 個別ハンドラ
 * @returns FakeApi
 */
function setupApi(handlers: FakeHandlers = {}): FakeApi {
  const api = createFakeApi({
    'history:open': () => historyInfo,
    'history:rows': () => [],
    'history:search': () => [],
    'plan:validate': () => [],
    'replay:changes': () => [],
    'log:read': () => [],
    'settings:getUiPreferences': () => normalizeUiPreferences(undefined),
    'settings:setUiPreferences': (prefs) => prefs,
    ...handlers,
  });
  setApi(api);
  return api;
}

/** 非同期描画の完了を待つ。 */
async function flush(): Promise<void> {
  for (let i = 0; i < 4; i++) await nextTick();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('UI/UX 改善仕様（docs/specs/gui-views.md）', () => {
  beforeEach(() => setActivePinia(createPinia()));
  afterEach(() => {
    setApi(null);
    vi.unstubAllGlobals();
  });

  it('App: ヘッダーが6ページ目モックのデザイン（ブランドアイコン・パス2行・接続線付き4ステップ・歯車付き設定ボタン）を再現する', async () => {
    setupApi();
    useSessionStore().view = sessionView({ state: 'PLANNING' });
    const wrapper = mount(App);
    await flush();

    const brandIcon = wrapper.find('[data-testid="brand-icon"]');
    expect(brandIcon.exists()).toBe(true);
    expect(brandIcon.element.tagName).toBe('IMG');
    expect(brandIcon.attributes('src')).toBeTruthy();
    expect(wrapper.find('[data-testid="workspace-folder-icon"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="workspace-root"]').text()).toBe('/ws');

    const stepper = wrapper.find('[data-testid="workflow-stepper"]');
    expect(stepper.exists()).toBe(true);
    expect(stepper.findAll('.step-item')).toHaveLength(4);
    expect(stepper.findAll('[data-testid="step-connector"]')).toHaveLength(3);
    expect(stepper.find('[data-testid="step-start"]').classes()).toContain('done');
    expect(stepper.find('[data-testid="step-start"] [data-testid="step-done-icon"]').exists()).toBe(true);
    expect(stepper.find('[data-testid="step-plan"]').classes()).toContain('active');
    expect(stepper.find('[data-testid="step-replay"] [data-testid="step-pending-icon"]').exists()).toBe(true);

    expect(wrapper.find('[data-testid="open-settings"] [data-testid="settings-icon"]').exists()).toBe(true);
  });

  it('StartView: 非破壊案内・作成先パスプレビュー・前回保存先補完・COMPLETED削除ボタンを備える', async () => {
    const recentCompleted: RecentWorkspace = {
      path: 'C:\\workspaces\\done-repo',
      state: 'COMPLETED',
      openedAt: '2026-01-01T00:00:00.000Z',
      progress: { confirmed: 10, total: 10 },
    };
    const api = setupApi({ 'workspace:listRecent': () => [recentCompleted], 'workspace:rebuild': () => sessionView() });
    const confirm = vi.fn(() => true);
    vi.stubGlobal('confirm', confirm);

    const prefs = usePreferencesStore();
    prefs.ui = { ...normalizeUiPreferences(undefined), lastParentDir: 'C:\\workspaces' };
    const session = useSessionStore();
    session.recent = [recentCompleted];

    const wrapper = mount(StartView);
    await flush();

    expect(wrapper.find('[data-testid="non-destructive-notice"]').exists()).toBe(true);
    expect((wrapper.get('[data-testid="parent-dir"]').element as HTMLInputElement).value).toBe('C:\\workspaces');

    const source = wrapper.get('[data-testid="source-uri"]');
    const name = wrapper.get<HTMLInputElement>('[data-testid="workspace-name"]');
    await source.setValue('https://example.com/team/first.git');
    expect(name.element.value).toBe('first');
    await source.setValue('git@example.com:team/second.git');
    expect(name.element.value).toBe('second');
    await name.setValue('my-repo');
    await source.setValue('C:\\repos\\third');
    expect(name.element.value).toBe('my-repo');
    expect(wrapper.get('[data-testid="workspace-path-preview"]').text()).toContain('my-repo');

    const discardBtn = wrapper.find('[data-testid="discard-workspace"]');
    expect(discardBtn.exists()).toBe(true);
    await discardBtn.trigger('click');
    await flush();
    expect(api.calls.some((c) => c.channel === 'workspace:discard')).toBe(true);
    const rebuild = wrapper.get('[data-testid="rebuild-workspace"]');
    confirm.mockReturnValueOnce(false);
    await rebuild.trigger('click');
    expect(api.calls.some((c) => c.channel === 'workspace:rebuild')).toBe(false);
    await rebuild.trigger('click');
    await flush();
    expect(api.calls).toContainEqual({ channel: 'workspace:rebuild', args: [recentCompleted.path] });
    expect(session.screen).toBe('plan');
  });

  it('PlanView: 左右リサイズハンドル・検索付きブランチDropdown・タブエラーバッジを表示する', async () => {
    setupApi();
    const view: SessionView = sessionView();
    useSessionStore().view = view;
    const plan = usePlanStore();
    plan.syncFromSession(view);
    plan.issues = [{ code: 'EMPTY_PATTERN', message: '検索文字が空です', target: 'rule-1' }];
    plan.draft = {
      ...view.session.recipe,
      replaceRules: [
        {
          id: 'rule-1',
          enabled: true,
          pattern: '',
          replacement: 'x',
          isRegex: false,
          caseSensitive: true,
          targets: { fileContent: true, filePath: false, commitMessage: false, authorCommitter: false },
        },
      ],
    };

    const wrapper = mount(PlanView);
    await flush();

    expect(wrapper.find('[data-testid="plan-split-handle"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="tab-error-badge-replace"]').text()).toBe('1');

    await wrapper.get('[data-testid="branch-dropdown-trigger"]').trigger('click');
    await wrapper.get('[data-testid="branch-search"]').setValue('dev');
    const items = wrapper.findAll('[data-testid="branch-option"]');
    expect(items).toHaveLength(1);
    expect(items[0]?.text()).toContain('develop');
  });

  it('Replay: LogViewerはダーク表示、InterventionPanelは3ステップガイドを表示する', () => {
    setupApi();
    const logWrapper = mount(LogViewer, { props: { records: [] } });
    expect(logWrapper.find('.log-dark').exists()).toBe(true);

    const intervWrapper = mount(InterventionPanel, {
      props: {
        state: 'PAUSED_VERIFY_FAILED',
        pause: {
          reason: 'verify_failed',
          taskId: 'task-1',
          taskName: 'npm test',
          exitCode: 1,
          timedOut: false,
          killedByUser: false,
          at: '2026-01-01T00:00:00.000Z',
        },
        currentMessage: 'test commit',
      },
    });
    expect(intervWrapper.find('[data-testid="intervention-step-1"]').exists()).toBe(true);
    expect(intervWrapper.find('[data-testid="intervention-step-2"]').exists()).toBe(true);
    expect(intervWrapper.find('[data-testid="intervention-step-3"]').exists()).toBe(true);
  });

  it('CompleteView: 安全性カード・Summary Grid・ステップ式Pushガイドを表示する', () => {
    setupApi();
    useSessionStore().view = sessionView({
      state: 'COMPLETED',
      session: {
        result: {
          commitsBefore: 10,
          commitsAfter: 8,
          dropped: 1,
          squashed: 1,
          manuallyModified: 0,
          mergesBecameNonMerge: 0,
          tagsRetargeted: 1,
          verifyRuns: 5,
          verifySkipped: 0,
          refMap: [],
          firstChangedCommits: [],
          remoteVerifiedEmpty: true,
          purgeVerified: true,
        },
      },
    });
    const wrapper = mount(CompleteView);
    expect(wrapper.find('[data-testid="safety-card"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="summary-grid"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="push-guide"]').exists()).toBe(true);
  });
});
