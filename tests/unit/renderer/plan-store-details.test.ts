import type { DryRunResult, RecipeIssue, RewriteRecipe, VerificationIssue } from '@shared/types';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setApi } from '../../../src/renderer/api';
import { usePlanStore } from '../../../src/renderer/stores/plan';
import { createFakeApi, type FakeApi, type FakeHandlers, FakeIpcFailure } from '../../helpers/fake-api';
import { sessionView } from '../../helpers/session-view';

const FAILED = '失敗しました';
const RECIPE_ISSUE: RecipeIssue = { code: 'NO_BRANCH_SELECTED', message: '対象ブランチを選んでください' };
const VERIFICATION_ISSUE: VerificationIssue = { code: 'EMPTY_COMMAND', taskId: 't1', message: 'コマンドが空です' };

/** Dry-Run の結果。 */
function dryRunResult(): DryRunResult {
  return {
    recipeRevision: 1,
    totals: { commits: 1, direct: 1, propagated: 0, reused: 0, dropped: 0, squashed: 0 },
    commits: [],
    deletedPaths: [],
    ruleHits: {},
    warnings: [],
    refMap: [],
    verificationTargets: [],
    blocked: false,
  };
}

/** 失敗を返すハンドラ。 */
function fail(code: string, details?: unknown): () => never {
  return () => {
    throw new FakeIpcFailure({ code, message: FAILED, ...(details === undefined ? {} : { details }) });
  };
}

/** 偽の API を差し込み、下書きを読み込んだストアを返す。 */
function setup(handlers: FakeHandlers = {}): { api: FakeApi; plan: ReturnType<typeof usePlanStore> } {
  const api = createFakeApi({ 'plan:validate': () => [], ...handlers });
  setApi(api);
  const plan = usePlanStore();
  plan.syncFromSession(sessionView({ recipe: { revision: 1 } }));
  return { api, plan };
}

/** 最後の Dry-Run 要求の番号。 */
function dryRunRequestOf(api: FakeApi): number {
  const call = api.calls.filter((entry) => entry.channel === 'plan:dryRun').at(-1);
  return call?.args[1] as number;
}

/** 下書きを編集する。 */
function editDraft(plan: ReturnType<typeof usePlanStore>): void {
  plan.edit((recipe) => {
    recipe.emptyCommitPolicy = 'keep';
  });
}

/** 解決を外から制御できる Promise。 */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('plan ストアの詳細', () => {
  beforeEach(() => setActivePinia(createPinia()));
  afterEach(() => {
    setApi(null);
    vi.useRealTimers();
  });

  it('リプレイから計画中へ戻ったら Dry-Run の結果を捨てる', async () => {
    const { plan } = setup({ 'plan:dryRun': () => dryRunResult() });
    await plan.runDryRun();
    plan.syncFromSession(sessionView({ state: 'PLANNING', recipe: { revision: 1 } }));
    expect(plan.dryRun).not.toBeNull();
    plan.syncFromSession(sessionView({ state: 'REPLAYING', recipe: { revision: 1 } }));
    plan.syncFromSession(sessionView({ state: 'PLANNING', recipe: { revision: 1 } }));
    expect(plan.dryRun).toBeNull();
    expect(plan.dryRunStale).toBe(false);
  });

  it('外部で新しい版数が保存されたら Dry-Run の結果を古いものとして扱う', async () => {
    const { plan } = setup({ 'plan:dryRun': () => dryRunResult() });
    plan.syncFromSession(sessionView({ recipe: { revision: 1 } }));
    expect(plan.dryRunStale).toBe(false);
    await plan.runDryRun();
    plan.syncFromSession(sessionView({ recipe: { revision: 2 } }));
    expect(plan.dryRunStale).toBe(true);
  });

  it('保存中のセッション更新ではレシピを読み直さず、検証設定だけを同期する', async () => {
    const saving = deferred<RewriteRecipe>();
    const { plan } = setup({ 'plan:save': () => saving.promise });
    editDraft(plan);
    const pending = plan.save();
    const external = sessionView({ recipe: { revision: 5 } });
    external.session.verification.mode = 'all_commits';
    plan.syncFromSession(external);
    expect(plan.baseRevision).toBe(1);
    expect(plan.externalUpdate).toBe(false);
    expect(plan.verification?.mode).toBe('all_commits');
    saving.resolve({ ...(plan.draft as RewriteRecipe), revision: 2 });
    expect(await pending).toBe(true);
    expect(plan.baseRevision).toBe(2);
  });

  it('編集中でも古い版数の更新は外部更新として扱わない', () => {
    const { plan } = setup();
    editDraft(plan);
    plan.syncFromSession(sessionView({ recipe: { revision: 1 } }));
    expect(plan.externalUpdate).toBe(false);
    expect(plan.dirty).toBe(true);
  });

  it('下書きがなければ編集・保存・Dry-Run・検証をしない', async () => {
    const api = createFakeApi({});
    setApi(api);
    const plan = usePlanStore();
    const change = vi.fn();
    plan.edit(change);
    expect(change).not.toHaveBeenCalled();
    expect(plan.dirty).toBe(false);
    expect(await plan.save()).toBe(false);
    expect(await plan.runDryRun()).toBe(false);
    await plan.validate();
    await plan.editVerification(change);
    expect(await plan.saveVerification()).toBe(false);
    expect(change).not.toHaveBeenCalled();
    expect(api.calls).toEqual([]);
  });

  it('編集から一定時間後に検証し、続けて編集したら最後の内容だけを検証する', async () => {
    vi.useFakeTimers();
    const validate = vi.fn(() => [RECIPE_ISSUE]);
    const { plan } = setup({ 'plan:validate': validate });
    editDraft(plan);
    await vi.advanceTimersByTimeAsync(299);
    plan.edit((recipe) => {
      recipe.emptyCommitPolicy = 'drop';
    });
    await vi.advanceTimersByTimeAsync(299);
    expect(validate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(validate).toHaveBeenCalledTimes(1);
    expect(validate.mock.calls[0]).toEqual([expect.objectContaining({ emptyCommitPolicy: 'drop' })]);
    expect(plan.issues).toEqual([RECIPE_ISSUE]);
  });

  it('検証に失敗したらメッセージを示す', async () => {
    const { plan } = setup({ 'plan:validate': fail('IO') });
    await plan.validate();
    expect(plan.message).toBe(FAILED);
  });

  it('Dry-Run 中は重ねて実行せず、自分の要求の進捗だけを表示する', async () => {
    const running = deferred<DryRunResult>();
    const { api, plan } = setup({ 'plan:dryRun': () => running.promise });
    const first = plan.runDryRun();
    expect(plan.dryRunning).toBe(true);
    expect(plan.dryRunProgress).toEqual({ phase: 'preparing' });
    expect(await plan.runDryRun()).toBe(false);
    const requestId = dryRunRequestOf(api);
    api.emit('dryRunProgress', { requestId: requestId + 1, progress: { phase: 'analyzing', processed: 9, total: 9 } });
    expect(plan.dryRunProgress).toEqual({ phase: 'preparing' });
    api.emit('dryRunProgress', { requestId, progress: { phase: 'analyzing', processed: 1, total: 2 } });
    expect(plan.dryRunProgress).toEqual({ phase: 'analyzing', processed: 1, total: 2 });
    running.resolve(dryRunResult());
    expect(await first).toBe(true);
    expect(plan.dryRunning).toBe(false);
    expect(plan.dryRunProgress).toBeNull();
    api.emit('dryRunProgress', { requestId, progress: { phase: 'analyzing', processed: 2, total: 2 } });
    expect(plan.dryRunProgress).toBeNull();
  });

  it('Dry-Run 中に下書きを編集したら結果を使わない', async () => {
    const running = deferred<DryRunResult>();
    const { plan } = setup({ 'plan:dryRun': () => running.promise });
    const pending = plan.runDryRun();
    editDraft(plan);
    running.resolve(dryRunResult());
    expect(await pending).toBe(false);
    expect(plan.dryRun).toBeNull();
  });

  it('Dry-Run の中止は通知にし、その他の失敗は結果を捨ててメッセージを示す', async () => {
    const { plan } = setup({ 'plan:dryRun': () => dryRunResult() });
    await plan.runDryRun();
    setApi(createFakeApi({ 'plan:dryRun': fail('DRY_RUN_CANCELLED') }));
    expect(await plan.runDryRun()).toBe(false);
    expect(plan.dryRunNotice).toBe(FAILED);
    expect(plan.dryRun).not.toBeNull();
    expect(plan.message).toBeNull();
    setApi(createFakeApi({ 'plan:dryRun': fail('IO') }));
    expect(await plan.runDryRun()).toBe(false);
    expect(plan.dryRunNotice).toBeNull();
    expect(plan.dryRun).toBeNull();
    expect(plan.dryRunStale).toBe(true);
    expect(plan.message).toBe(FAILED);
  });

  it('Dry-Run の中止を要求し、要求に失敗したら中止中の表示を戻す', async () => {
    const running = deferred<DryRunResult>();
    const cancel = vi.fn();
    const { api, plan } = setup({ 'plan:dryRun': () => running.promise, 'plan:cancelDryRun': cancel });
    await plan.cancelDryRun();
    expect(api.calls.some((entry) => entry.channel === 'plan:cancelDryRun')).toBe(false);
    const pending = plan.runDryRun();
    const requestId = dryRunRequestOf(api);
    await plan.cancelDryRun();
    expect(cancel).toHaveBeenCalledWith(requestId);
    expect(plan.dryRunStopping).toBe(true);
    await plan.cancelDryRun();
    expect(cancel).toHaveBeenCalledTimes(1);
    running.resolve(dryRunResult());
    await pending;
    expect(plan.dryRunStopping).toBe(false);

    const second = deferred<DryRunResult>();
    setApi(createFakeApi({ 'plan:dryRun': () => second.promise, 'plan:cancelDryRun': fail('IO') }));
    editDraft(plan);
    const again = plan.runDryRun();
    await plan.cancelDryRun();
    expect(plan.message).toBe(FAILED);
    expect(plan.dryRunStopping).toBe(false);
    second.resolve(dryRunResult());
    await again;
  });

  it('保存の失敗に問題の一覧があれば表示し、配列でない詳細は無視する', async () => {
    const { plan } = setup({ 'plan:save': fail('INVALID_RECIPE', [RECIPE_ISSUE]) });
    editDraft(plan);
    expect(await plan.save()).toBe(false);
    expect(plan.issues).toEqual([RECIPE_ISSUE]);
    expect(plan.externalUpdate).toBe(false);
    expect(plan.message).toBe(FAILED);
    setApi(createFakeApi({ 'plan:save': fail('IO', { reason: 'disk' }) }));
    expect(await plan.save()).toBe(false);
    expect(plan.issues).toEqual([RECIPE_ISSUE]);
  });

  it('検証設定の検証・保存の失敗はメッセージを示し、保存の失敗の問題一覧を表示する', async () => {
    const { plan } = setup({ 'verification:validate': fail('IO') });
    await plan.editVerification((config) => {
      config.mode = 'all_commits';
    });
    expect(plan.message).toBe(FAILED);
    expect(plan.verificationDirty).toBe(true);
    setApi(createFakeApi({ 'verification:save': fail('INVALID', [VERIFICATION_ISSUE]) }));
    expect(await plan.saveVerification()).toBe(false);
    expect(plan.verificationIssues).toEqual([VERIFICATION_ISSUE]);
    expect(plan.verificationDirty).toBe(true);
    setApi(createFakeApi({ 'verification:save': fail('IO', 'text') }));
    expect(await plan.saveVerification()).toBe(false);
    expect(plan.verificationIssues).toEqual([VERIFICATION_ISSUE]);
  });

  it('検証設定を編集中ならセッション更新で上書きしない', async () => {
    const { plan } = setup({ 'verification:validate': () => [] });
    await plan.editVerification((config) => {
      config.mode = 'all_commits';
    });
    plan.syncFromSession(sessionView({ recipe: { revision: 1 } }));
    expect(plan.verification?.mode).toBe('all_commits');
  });
});
