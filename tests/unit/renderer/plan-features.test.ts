import type {
  DryRunResult,
  HistoryRow,
  HistoryRowsRequest,
  HistoryViewInfo,
  PlannedCommit,
  UiPreferences,
} from '@shared/types';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { normalizeUiPreferences } from '../../../src/main/domain/app-settings';
import { setApi } from '../../../src/renderer/api';
import DeleteRulesTab from '../../../src/renderer/components/plan/DeleteRulesTab.vue';
import { usePlanStore } from '../../../src/renderer/stores/plan';
import { usePreferencesStore } from '../../../src/renderer/stores/preferences';
import { useSessionStore } from '../../../src/renderer/stores/session';
import PlanView from '../../../src/renderer/views/PlanView.vue';
import { createFakeApi, type FakeApi, type FakeHandlers, FakeIpcFailure } from '../../helpers/fake-api';
import { sessionView } from '../../helpers/session-view';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_C = 'c'.repeat(40);
const ROW_CHECK = '[data-testid="row-check"]';
const PATH_QUERY = '[data-testid="path-query"]';
const PATH_SEARCH = '[data-testid="path-search"]';
const SEARCH_PATHS = 'plan:searchPaths';
const ADD_ALL_PATHS = '[data-testid="add-all-paths"]';

/**
 * 履歴の1行を作る。
 * @param index 行番号
 * @param sha コミット SHA
 * @param refs 参照ラベル
 * @returns 行
 */
function historyRow(index: number, sha: string, refs: string[] = []): HistoryRow {
  return {
    index,
    sha,
    origSha: sha,
    placeholder: null,
    subject: `commit ${index}`,
    authorName: 'Alice',
    authorTime: 0,
    refs,
    layout: { lane: 0, color: 0, isMerge: false, hasRefs: refs.length > 0, segments: [] },
    badges: [],
    counterpart: index,
  };
}

const ROWS = [historyRow(0, SHA_A, ['refs/heads/main', 'refs/tags/v1']), historyRow(1, SHA_B), historyRow(2, SHA_C)];

let nextViewId = 0;

/**
 * 開くたびにビュー ID を変える履歴ビューの情報を返す。
 * @returns 情報
 */
const historyInfo = (): HistoryViewInfo => ({
  viewId: ++nextViewId,
  source: 'plan',
  mode: 'aligned',
  left: { rowCount: ROWS.length, laneCount: 1 },
  right: { rowCount: ROWS.length, laneCount: 1 },
  predictionError: null,
});

/**
 * 計画済みコミットを作る。
 * @param origSha 元コミット
 * @param outcome 結果
 * @param direct 直接変更
 * @returns 計画済みコミット
 */
function planned(origSha: string, outcome: PlannedCommit['outcome'], direct: boolean): PlannedCommit {
  return {
    origSha,
    index: 0,
    outcome,
    mapsTo: origSha,
    newSha: null,
    newTreeSha: null,
    newParents: [],
    changes: {
      deletions: false,
      paths: false,
      content: false,
      metadata: false,
      parents: false,
      degenerateParentsTrimmed: false,
    },
    direct,
    becameNonMerge: false,
    signatureDropped: false,
    changedFiles: [],
  };
}

/**
 * Dry-Run の結果を作る。
 * @param commits 計画済みコミット
 * @returns 結果
 */
function dryRunResult(commits: PlannedCommit[]): DryRunResult {
  return {
    recipeRevision: 0,
    totals: { commits: commits.length, direct: 0, propagated: 0, reused: 0, dropped: 0, squashed: 0 },
    commits,
    deletedPaths: [],
    ruleHits: {},
    warnings: [],
    refMap: [],
    verificationTargets: [],
    blocked: false,
  };
}

/**
 * 履歴表示などの共通の偽の処理に、テストごとの処理を加えた API を設定する。
 * @param handlers テストごとの処理
 * @returns API
 */
function installApi(handlers: FakeHandlers = {}): FakeApi {
  const api = createFakeApi({
    'history:open': historyInfo,
    'history:rows': (request: HistoryRowsRequest) => ROWS.slice(request.start, request.start + request.count),
    'history:search': () => [],
    'plan:validate': () => [],
    'verification:validate': () => [],
    'settings:setUiPreferences': (value: UiPreferences) => value,
    ...handlers,
  });
  setApi(api);
  return api;
}

/**
 * Plan 画面を開く。
 * @param manual 検証対象を手動指定にする
 * @returns 画面
 */
async function mountPlan(manual = false) {
  const view = sessionView();
  if (manual) view.session.verification.mode = 'manual_selection';
  view.session.verification.manualSelection = [SHA_B];
  useSessionStore().view = view;
  usePlanStore().syncFromSession(view);
  const wrapper = mount(PlanView);
  await flushPromises();
  return wrapper;
}

/**
 * 行の説明欄の参照ラベルを返す。
 * @param wrapper 画面
 * @returns ラベルの文字列
 */
function refLabels(wrapper: Awaited<ReturnType<typeof mountPlan>>): string[] {
  return wrapper.findAll('.ref-label').map((label) => label.text());
}

describe('Plan 画面の補助機能', () => {
  beforeEach(() => setActivePinia(createPinia()));
  afterEach(() => setApi(null));

  it('ドライラン解析が成功すると予測グラフを単独表示する', async () => {
    installApi({ 'plan:dryRun': () => dryRunResult([]) });
    const wrapper = await mountPlan();
    const source = '[aria-label="編集元"]';
    const prediction = '[aria-label="予測"]';
    expect(wrapper.find(source).exists()).toBe(true);
    await wrapper.get('[data-testid="dry-run"]').trigger('click');
    await flushPromises();
    expect(wrapper.find(source).exists()).toBe(false);
    expect(wrapper.find(prediction).exists()).toBe(true);
    wrapper.unmount();
  });

  it('ドライランの進捗を表示し、停止を要求すると新しい解析を開始できる', async () => {
    let rejectDryRun: ((reason: Error) => void) | undefined;
    const pending = new Promise<DryRunResult>((_resolve, reject) => {
      rejectDryRun = reject;
    });
    const api = installApi({
      'plan:dryRun': () => pending,
      'plan:cancelDryRun': () => undefined,
    });
    const wrapper = await mountPlan();
    const start = wrapper.get<HTMLButtonElement>('[data-testid="dry-run"]');
    await start.trigger('click');
    expect(start.element.disabled).toBe(true);
    const requestId = api.calls.find(({ channel }) => channel === 'plan:dryRun')?.args[1] as number;
    api.emit('dryRunProgress', { requestId, progress: { phase: 'analyzing', processed: 2, total: 7 } });
    await flushPromises();
    const bar = wrapper.get<HTMLProgressElement>('progress');
    expect([bar.element.value, bar.element.max]).toEqual([2, 7]);
    expect(wrapper.text()).toContain('2 / 7');
    await wrapper.get('[data-testid="cancel-dry-run"]').trigger('click');
    expect(api.calls).toContainEqual({ channel: 'plan:cancelDryRun', args: [requestId] });
    expect(wrapper.text()).toContain('解析を停止中…');
    expect(start.element.disabled).toBe(true);
    rejectDryRun?.(new FakeIpcFailure({ code: 'DRY_RUN_CANCELLED', message: 'ドライランを停止しました' }));
    await flushPromises();
    expect(wrapper.text()).toContain('ドライランを停止しました');
    expect(wrapper.find('progress').exists()).toBe(false);
    expect(start.element.disabled).toBe(false);
    expect(wrapper.find('[aria-label="編集元"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it('影響列に Dry-Run の結果（直接・波及・ドロップ・統合）を表示する', async () => {
    installApi();
    const wrapper = await mountPlan();
    usePlanStore().dryRun = dryRunResult([
      planned(SHA_A, 'rewritten', true),
      planned(SHA_B, 'rewritten', false),
      planned(SHA_C, 'dropped_empty', false),
    ]);
    await flushPromises();
    expect(wrapper.find('.graph-header .col-extra').text()).toBe('影響');
    expect(wrapper.findAll('.graph-row .col-extra').map((cell) => cell.text())).toEqual(['直接', '波及', 'ドロップ']);
  });

  it.each<[string, PlannedCommit['outcome'], string]>([
    ['再利用', 'reused', ''],
    ['統合元', 'squashed_into_next', '統合'],
    ['統合先', 'squash_result', '統合'],
  ])('影響列: %s （%s）の行は「%s」と表示する', async (_name, outcome, label) => {
    installApi();
    const wrapper = await mountPlan();
    usePlanStore().dryRun = dryRunResult([planned(SHA_A, outcome, false)]);
    await flushPromises();
    expect(wrapper.findAll('.graph-row .col-extra')[0]?.text()).toBe(label);
  });

  it('チェック列は手動指定モードのときだけ出る', async () => {
    installApi();
    const wrapper = await mountPlan(false);
    expect(wrapper.findAll(ROW_CHECK)).toHaveLength(0);
  });

  it('手動指定モードでは、チェック列で検証対象を加え・外せる', async () => {
    installApi();
    const wrapper = await mountPlan(true);
    const checks = wrapper.findAll(ROW_CHECK);
    expect(checks.map((check) => (check.element as HTMLInputElement).checked)).toEqual([false, true, false]);

    await checks[0]?.setValue(true);
    await checks[1]?.setValue(false);
    await flushPromises();
    const plan = usePlanStore();
    expect(plan.verification?.manualSelection).toEqual([SHA_A]);
    expect(plan.verificationDirty).toBe(true);
  });

  it('タグの表示を切り替えると、タグのラベルを出し入れして表示設定に保存する', async () => {
    const api = installApi();
    usePreferencesStore().ui = normalizeUiPreferences({});
    const wrapper = await mountPlan();
    expect(refLabels(wrapper)).toEqual(['main', 'v1']);

    await wrapper.get('[data-testid="show-tags"]').setValue(false);
    await flushPromises();
    expect(refLabels(wrapper)).toEqual(['main']);
    const saved = api.calls.find((entry) => entry.channel === 'settings:setUiPreferences');
    expect(saved?.args[0]).toMatchObject({ showTags: false });
  });
});

describe('削除ルールの履歴内パス検索', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    const view = sessionView();
    useSessionStore().view = view;
    usePlanStore().syncFromSession(view);
  });
  afterEach(() => setApi(null));

  it('検索結果のパスを削除ルールに加え、加えたものは追加済みにする', async () => {
    const api = installApi({
      [SEARCH_PATHS]: () => ({ paths: ['config/secret.key', 'src/a.ts'], total: 2, truncated: false }),
    });
    const wrapper = mount(DeleteRulesTab);
    await wrapper.get(PATH_QUERY).setValue('secret');
    await wrapper.get(PATH_SEARCH).trigger('submit');
    await flushPromises();
    expect(api.calls.find((entry) => entry.channel === SEARCH_PATHS)?.args).toEqual([{ query: 'secret', limit: 200 }]);

    const first = wrapper.findAll('[data-testid="path-result"]')[0];
    await first?.get('button').trigger('click');
    await flushPromises();
    expect(usePlanStore().draft?.deleteRules.map((rule) => [rule.kind, rule.pattern])).toEqual([
      ['path', 'config/secret.key'],
    ]);
    expect(first?.get('button').text()).toBe('追加済み');
  });

  it('glob の検索語はそのまま glob ルールとして加えられる', async () => {
    installApi();
    const wrapper = mount(DeleteRulesTab);
    expect(wrapper.find('[data-testid="add-glob-rule"]').exists()).toBe(false);
    await wrapper.get(PATH_QUERY).setValue('**/*.key');
    await wrapper.get('[data-testid="add-glob-rule"]').trigger('click');
    expect(usePlanStore().draft?.deleteRules.map((rule) => [rule.kind, rule.pattern])).toEqual([['glob', '**/*.key']]);
  });

  it('部分一致検索で選んだパスをまとめて追加し、全件追加は表示上限の外も対象にする', async () => {
    const paths = Array.from({ length: 201 }, (_, index) => `logs/file-${index}.log`);
    const api = installApi({
      [SEARCH_PATHS]: ({ limit }) => ({ paths: paths.slice(0, limit), total: paths.length, truncated: limit < paths.length }),
    });
    const wrapper = mount(DeleteRulesTab);
    await wrapper.get(PATH_QUERY).setValue('.log');
    await wrapper.get(PATH_SEARCH).trigger('submit');
    await flushPromises();

    const checks = wrapper.findAll<HTMLInputElement>('[data-testid="path-result"] input');
    await checks[0]?.setValue(true);
    await checks[2]?.setValue(true);
    await wrapper.get('[data-testid="add-selected-paths"]').trigger('click');
    const draft = usePlanStore().draft;
    expect(draft?.deleteRules.map((rule) => rule.pattern)).toEqual([paths[0], paths[2]]);

    await wrapper.get(ADD_ALL_PATHS).trigger('click');
    await flushPromises();
    expect(api.calls).toContainEqual({ channel: SEARCH_PATHS, args: [{ query: '.log', limit: 201 }] });
    expect(draft?.deleteRules).toHaveLength(201);
    expect(draft?.deleteRules[200]).toMatchObject({ kind: 'path', pattern: paths[200] });
    expect(wrapper.get(ADD_ALL_PATHS).attributes('disabled')).toBeDefined();
    wrapper.unmount();
  });

  it('glob の検索結果を全件追加しても表示されたパスへ展開しない', async () => {
    const api = installApi({
      [SEARCH_PATHS]: () => ({ paths: ['logs/app1.log', 'cache/app2.tmp'], total: 239, truncated: true }),
    });
    const wrapper = mount(DeleteRulesTab);
    const glob = '**/app[1-9].{log,tmp}';
    await wrapper.get(PATH_QUERY).setValue(glob);
    await wrapper.get(PATH_SEARCH).trigger('submit');
    await flushPromises();
    const add = wrapper.get(ADD_ALL_PATHS);
    expect(add.text()).toContain('239 件');
    await add.trigger('click');
    expect(usePlanStore().draft?.deleteRules).toMatchObject([{ kind: 'glob', pattern: glob }]);
    expect(api.calls.filter((entry) => entry.channel === SEARCH_PATHS)).toHaveLength(1);
    expect(add.attributes('disabled')).toBeDefined();

    await wrapper.get(PATH_QUERY).setValue('another');
    expect(wrapper.find(ADD_ALL_PATHS).exists()).toBe(false);
    wrapper.unmount();
  });

  it('検索に失敗したら理由を表示する', async () => {
    installApi({
      [SEARCH_PATHS]: () => {
        throw new Error('glob が不正です');
      },
    });
    const wrapper = mount(DeleteRulesTab);
    await wrapper.get(PATH_QUERY).setValue('[');
    await wrapper.get(PATH_SEARCH).trigger('submit');
    await flushPromises();
    expect(wrapper.find('.path-search .error').text()).toContain('glob が不正です');
  });
});
