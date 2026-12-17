import type { DryRunResult, RewriteRecipe } from '@shared/types';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setApi } from '../../../src/renderer/api';
import { usePlanStore } from '../../../src/renderer/stores/plan';
import { createFakeApi, type FakeApi, FakeIpcFailure } from '../../helpers/fake-api';
import { sessionView } from '../../helpers/session-view';

/**
 * Dry-Run の結果を作る。
 * @param blocked 開始を止める問題がある
 * @returns Dry-Run の結果
 */
function dryRunResult(blocked = false): DryRunResult {
  return {
    recipeRevision: 1,
    totals: { commits: 1, direct: 1, propagated: 0, reused: 0, dropped: 0, squashed: 0 },
    commits: [],
    deletedPaths: [],
    ruleHits: {},
    warnings: [],
    refMap: [],
    verificationTargets: [],
    blocked,
  };
}

describe('plan ストア（下書きと外部更新: G7）', () => {
  let api: FakeApi;

  beforeEach(() => {
    setActivePinia(createPinia());
    api = createFakeApi({
      'plan:validate': () => [],
      'plan:dryRun': () => dryRunResult(),
      'plan:save': (recipe: RewriteRecipe) => ({ ...recipe, revision: recipe.revision + 1 }),
    });
    setApi(api);
  });

  afterEach(() => setApi(null));

  it('下書きがなければ保存済みのレシピを読み込み、新しい版数も自動で表示する', () => {
    const plan = usePlanStore();
    plan.syncFromSession(sessionView({ recipe: { revision: 1 } }));
    expect(plan.draft?.revision).toBe(1);

    plan.syncFromSession(sessionView({ recipe: { revision: 2 } }));
    expect(plan.draft?.revision).toBe(2);
    expect(plan.externalUpdate).toBe(false);
  });

  it('下書きがあるときに新しい版数が保存されたら通知し、下書きは保持する', () => {
    const plan = usePlanStore();
    plan.syncFromSession(sessionView({ recipe: { revision: 1 } }));
    plan.edit((recipe) => {
      recipe.emptyCommitPolicy = 'keep';
    });

    plan.syncFromSession(sessionView({ recipe: { revision: 2 } }));
    expect(plan.externalUpdate).toBe(true);
    expect(plan.draft?.emptyCommitPolicy).toBe('keep');

    plan.keepDraft();
    expect(plan.externalUpdate).toBe(false);
    expect(plan.dirty).toBe(true);
  });

  it('最新を読み込むと下書きを破棄する', () => {
    const plan = usePlanStore();
    plan.syncFromSession(sessionView({ recipe: { revision: 1 } }));
    plan.edit((recipe) => {
      recipe.emptyCommitPolicy = 'keep';
    });
    const latest = sessionView({ recipe: { revision: 3 } });
    plan.reloadLatest(latest);

    expect(plan.dirty).toBe(false);
    expect(plan.baseRevision).toBe(3);
    expect(plan.draft?.emptyCommitPolicy).toBe(latest.session.recipe.emptyCommitPolicy);
  });

  it('保存が REVISION_CONFLICT なら外部更新として扱う', async () => {
    api = createFakeApi({
      'plan:save': () => {
        throw new FakeIpcFailure({ code: 'REVISION_CONFLICT', message: '更新されています' });
      },
    });
    setApi(api);
    const plan = usePlanStore();
    plan.syncFromSession(sessionView());
    plan.edit((recipe) => {
      recipe.emptyCommitPolicy = 'keep';
    });

    expect(await plan.save()).toBe(false);
    expect(plan.externalUpdate).toBe(true);
    expect(plan.message).toContain('更新されています');
  });

  it('保存すると版数が進み、未保存の表示が消える', async () => {
    const plan = usePlanStore();
    plan.syncFromSession(sessionView({ recipe: { revision: 1 } }));
    plan.edit((recipe) => {
      recipe.emptyCommitPolicy = 'keep';
    });

    expect(await plan.save()).toBe(true);
    expect(plan.dirty).toBe(false);
    expect(plan.baseRevision).toBe(2);
  });

  it.each([
    { name: '保存済みで最新の Dry-Run があれば開始できる', blocked: false, edit: false, expected: true },
    { name: '開始を止める問題があれば開始できない', blocked: true, edit: false, expected: false },
    { name: 'Dry-Run の後に編集したら開始できない', blocked: false, edit: true, expected: false },
  ])('$name', async ({ blocked, edit, expected }) => {
    setApi(createFakeApi({ 'plan:dryRun': () => dryRunResult(blocked), 'plan:validate': () => [] }));
    const plan = usePlanStore();
    plan.syncFromSession(sessionView());
    await plan.runDryRun();
    if (edit) {
      plan.edit((recipe) => {
        recipe.emptyCommitPolicy = 'keep';
      });
    }
    expect(plan.canStart).toBe(expected);
  });

  it('検証設定の不備を表示し、保存で下書きを確定する', async () => {
    const issue = { code: 'EMPTY_COMMAND' as const, taskId: 't1', message: 'コマンドが空です' };
    setApi(
      createFakeApi({
        'verification:validate': () => [issue],
        'verification:save': (config) => config,
      }),
    );
    const plan = usePlanStore();
    plan.syncFromSession(sessionView());
    await plan.editVerification((config) => {
      config.mode = 'all_commits';
    });
    expect(plan.verificationIssues).toEqual([issue]);
    expect(plan.verificationDirty).toBe(true);

    expect(await plan.saveVerification()).toBe(true);
    expect(plan.verificationDirty).toBe(false);
    expect(plan.verification?.mode).toBe('all_commits');
  });

  it('ワークスペースを閉じたら下書きを消す', () => {
    const plan = usePlanStore();
    plan.syncFromSession(sessionView());
    plan.syncFromSession(null);
    expect(plan.draft).toBeNull();
  });
});
