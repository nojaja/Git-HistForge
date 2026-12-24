import type { RewriteRecipe } from '@shared/types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitCli } from '../../src/main/infra/git-cli';
import { PlanService } from '../../src/main/services/plan-service';
import { createControllerFixture } from '../helpers/app-controller-fixture';
import { createTestRepo } from '../helpers/git-repo';
import { createTempDir } from '../helpers/temp-dir';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dispose of cleanup.splice(0)) await dispose();
});

const OPEN_PLAN = { source: 'plan', mode: 'independent' } as const;

/**
 * 停止されるまで終わらないドライランに差し替え、受け取った停止要求を返す。
 * @returns ドライランに渡された停止要求
 */
function holdDryRuns(): AbortSignal[] {
  const signals: AbortSignal[] = [];
  vi.spyOn(PlanService.prototype, 'dryRun').mockImplementation(
    (_recipe, options) =>
      new Promise((_resolve, reject) => {
        const signal = options?.signal as AbortSignal;
        signals.push(signal);
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }),
  );
  return signals;
}

/**
 * 保存済みレシピと異なる（前回の解析を再利用しない）レシピを作る。
 * @param recipe 保存済みレシピ
 * @returns 削除ルールを加えたレシピ
 */
function otherRecipe(recipe: RewriteRecipe): RewriteRecipe {
  return { ...recipe, deleteRules: [{ id: 'd1', enabled: true, kind: 'path', pattern: 'secret.txt' }] };
}

/** 主編集元と追加編集元を登録したワークスペースを作る。 */
async function setup() {
  const primary = await createTestRepo();
  const added = await createTestRepo();
  const workspace = await createTempDir();
  const { controller } = createControllerFixture(workspace.path);
  cleanup.push(primary.cleanup, added.cleanup, workspace.cleanup);
  cleanup.unshift(() => controller.shutdown());
  await primary.commit({ 'a.txt': 'A0' }, 'A0');
  await primary.run(['switch', '-c', 'topic']);
  await primary.commit({ 'topic.txt': 'T0' }, 'T0');
  await primary.run(['switch', 'main']);
  await added.commit({ 'b.txt': 'B0' }, 'B0');
  const view = await controller.createWorkspace({
    sourceUri: primary.path,
    parentDir: workspace.path,
    workspaceName: 'ws',
  });
  const source = await controller.addIntegrationSource(added.path);
  return { primary, added, controller, view, source };
}

/** ミラーのブランチ・タグ（参照名と指す先）を読む。 */
async function mirrorRefs(mirror: string): Promise<string> {
  return new GitCli().runText(['for-each-ref', '--format=%(objectname) %(refname)'], { cwd: mirror });
}

describe('編集元の更新（Pull）', () => {
  it('主編集元の参照URIで進んだ履歴と追加・削除されたブランチ・タグを取り込む', async () => {
    const { primary, controller, view } = await setup();
    const a1 = await primary.commit({ 'a.txt': 'A1' }, 'A1');
    await primary.run(['tag', 'v1']);
    await primary.run(['branch', '-D', 'topic']);
    await primary.run(['branch', 'next']);

    const result = await controller.pullSource({ kind: 'primary' });

    expect(result).toMatchObject({
      changed: true,
      added: ['next'],
      updated: ['main'],
      removed: ['topic'],
      tagsChanged: 1,
      deselected: ['topic'],
    });
    const session = controller.currentView()?.session;
    expect(session?.source.refsSnapshot.heads).toEqual({ main: a1, next: a1 });
    expect(session?.source.refsSnapshot.tags.map((tag) => tag.name)).toEqual(['v1']);
    expect(session?.recipe.selectedBranches).toEqual(['main']);
    expect(session?.recipe.revision).toBe(view.session.recipe.revision + 1);
    if (!session) throw new Error('ワークスペースが閉じています');
    const dryRun = await controller.dryRun(session.recipe);
    expect(dryRun.commits.map((commit) => commit.origSha)).toContain(a1);
    expect(await mirrorRefs(view.paths.sourceMirror)).not.toContain('histforge-incoming');

    expect(await controller.pullSource({ kind: 'primary' })).toMatchObject({ changed: false, deselected: [] });
  });

  it('追加編集元を登録したリポジトリから更新し、統合計画を新しい計画として未出力に戻す', async () => {
    const { added, controller, source, view } = await setup();
    const other = await createTestRepo();
    cleanup.push(other.cleanup);
    const c0 = await other.commit({ 'c.txt': 'C0' }, 'C0');
    const otherSource = await controller.addIntegrationSource(other.path);
    const b0 = Object.values(source.heads)[0] as string;
    await controller.configureIntegration({
      mode: 'primary-tail',
      sourceId: source.id,
      base: view.session.source.refsSnapshot.heads['main'] as string,
      start: b0,
      sourceBranch: 'main',
      branch: 'stitched',
    });
    const saved = controller.currentView()?.session.historyIntegration;
    const b1 = await added.commit({ 'b.txt': 'B1' }, 'B1');

    const result = await controller.pullSource({ kind: 'additional', id: source.id });

    expect(result).toMatchObject({ changed: true, updated: ['main'], deselected: [] });
    expect(controller.currentView()?.session.additionalSources?.map(({ id, heads }) => [id, heads])).toEqual([
      [source.id, { main: b1 }],
      [otherSource.id, { main: c0 }],
    ]);
    const replanned = controller.currentView()?.session.historyIntegration;
    expect(replanned).toMatchObject({ tip: b1, published: false, request: saved?.request });
    expect(replanned?.id).not.toBe(saved?.id);
    expect(await controller.pullSource({ kind: 'additional', id: source.id })).toMatchObject({ changed: false });
    expect(controller.currentView()?.session.historyIntegration).toEqual(replanned);
  }, 60_000);

  it('ブランチの削除だけ・タグの追加だけでも更新として取り込み、既定ブランチが消えたら未設定にする', async () => {
    const { primary, controller } = await setup();
    await primary.run(['branch', '-D', 'topic']);
    expect(await controller.pullSource({ kind: 'primary' })).toMatchObject({ changed: true, removed: ['topic'] });
    expect(controller.currentView()?.session.source.defaultBranch).toBe('main');
    await primary.run(['tag', 'v2']);
    expect(await controller.pullSource({ kind: 'primary' })).toMatchObject({ changed: true, tagsChanged: 1 });
    await primary.run(['branch', '-m', 'main', 'trunk']);
    expect(await controller.pullSource({ kind: 'primary' })).toMatchObject({ added: ['trunk'], removed: ['main'] });
    expect(controller.currentView()?.session.source.defaultBranch).toBeNull();
  });

  it('取り込みに失敗した場合はミラーとセッションを変えず、開いていた履歴ビューを使える', async () => {
    const { primary, controller, view } = await setup();
    const opened = await controller.history().open(OPEN_PLAN);
    const before = await mirrorRefs(view.paths.sourceMirror);
    await primary.commit({ 'a.txt': 'A1' }, 'A1');
    await primary.cleanup();

    await expect(controller.pullSource({ kind: 'primary' })).rejects.toThrow();

    expect(await mirrorRefs(view.paths.sourceMirror)).toBe(before);
    expect(controller.currentView()?.session.source.refsSnapshot).toEqual(view.session.source.refsSnapshot);
    const rows = await controller.history().rows({ viewId: opened.viewId, side: 'left', start: 0, count: 10 });
    expect(rows).toHaveLength(2);
    await expect(controller.pullSource({ kind: 'additional', id: 'unknown' })).rejects.toThrow(
      '追加した編集元が見つかりません',
    );
  });
});

describe('Pull の後の履歴ビューとドライラン', () => {
  it('参照元が最新なら、開いていた履歴ビューと実行中のドライランをそのまま使える', async () => {
    const { controller, view } = await setup();
    const opened = await controller.history().open(OPEN_PLAN);
    const signals = holdDryRuns();
    const running = controller.dryRun(otherRecipe(view.session.recipe));
    running.catch(() => undefined);

    expect(await controller.pullSource({ kind: 'primary' })).toMatchObject({ changed: false });

    expect(signals.map((signal) => signal.aborted)).toEqual([false]);
    const rows = await controller.history().rows({ viewId: opened.viewId, side: 'left', start: 0, count: 10 });
    expect(rows).toHaveLength(2);
  });

  it('更新を取り込んだら、理由を示してドライランを止め、作り直す前のビュー ID を別のビューとして扱わない', async () => {
    const { primary, controller, view } = await setup();
    const opened = await controller.history().open(OPEN_PLAN);
    holdDryRuns();
    const running = controller.dryRun(otherRecipe(view.session.recipe));
    await primary.commit({ 'a.txt': 'A1' }, 'A1');

    expect(await controller.pullSource({ kind: 'primary' })).toMatchObject({ changed: true });

    await expect(running).rejects.toMatchObject({
      code: 'DRY_RUN_CANCELLED',
      message: '編集元を更新するため解析を停止しました',
    });
    vi.restoreAllMocks();
    const reopened = await controller.history().open(OPEN_PLAN);
    expect(reopened.viewId).not.toBe(opened.viewId);
    await expect(
      controller.history().rows({ viewId: opened.viewId, side: 'left', start: 0, count: 10 }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const rows = await controller.history().rows({ viewId: reopened.viewId, side: 'left', start: 0, count: 10 });
    expect(rows).toHaveLength(3);
  });
});
