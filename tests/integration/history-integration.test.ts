import { mkdir, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { HistoryIntegrationMode } from '@shared/types/integration';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { prepareHistoryIntegration, publishHistoryIntegration } from '../../src/main/infra/history-integration';
import { createControllerFixture } from '../helpers/app-controller-fixture';
import { createTestRepo } from '../helpers/git-repo';
import { createTempDir } from '../helpers/temp-dir';

const MERGE_ARGS = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'merge', '--no-ff', '-m'] as const;
const INSERT_IN_PRIMARY = 'primary-insert';
const APPEND_TO_PRIMARY = 'primary-tail';
const APPEND_TO_ADDED = 'added-tail';

/** ミラーのファイル一覧とバイト列を記録する。 */
async function snapshot(dir: string): Promise<Map<string, Buffer>> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile());
  return new Map(
    await Promise.all(
      files.map(async (entry) => {
        const file = join(entry.parentPath, entry.name);
        return [file, await readFile(file)] as const;
      }),
    ),
  );
}

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((dispose) => dispose()));
});

/** 4 通りのつなぎ方で使う2本の履歴を作成する。 */
async function setupPlacements(dispose: Array<() => Promise<void>>) {
  const primary = await createTestRepo();
  const imported = await createTestRepo();
  const workspace = await createTempDir();
  const { controller } = createControllerFixture(workspace.path);
  dispose.push(primary.cleanup, imported.cleanup, workspace.cleanup);
  dispose.unshift(() => controller.shutdown());
  const a0 = await primary.commit({ 'shared.txt': 'base' }, 'A0');
  const a1 = await primary.commit({ 'feature-a.txt': 'A1' }, 'A1');
  const a2 = await primary.commit({ 'feature-a.txt': 'A2' }, 'A2');
  await primary.run(['switch', '-c', 'side-a', a1]);
  const side = await primary.commit({ 'side-a.txt': 'A side' }, 'A side');
  await primary.run(['switch', 'main']);
  await primary.run([...MERGE_ARGS, 'A merge', 'side-a']);
  const aTip = await primary.run(['rev-parse', 'HEAD']);
  await primary.run(['switch', '-c', 'conflict', a0]);
  const conflict = await primary.commit({ 'shared.txt': 'changed by A' }, 'A conflict');
  await primary.run(['switch', 'main']);
  const b0 = await imported.commit({ 'shared.txt': 'base', 'b.txt': 'B0' }, 'B0');
  const b1 = await imported.commit({ 'shared.txt': 'changed by B' }, 'B1');
  await controller.createWorkspace({ sourceUri: primary.path, parentDir: workspace.path, workspaceName: 'ws' });
  const source = await controller.addIntegrationSource(imported.path);
  return {
    primary,
    controller,
    sourceId: source.id,
    b1,
    a2,
    side,
    aTip,
    conflict,
    cases: {
      [INSERT_IN_PRIMARY]: {
        base: a0,
        start: b0,
        end: b1,
        continueThrough: aTip,
        expected: [b0, b1, a1, a2, side, aTip],
      },
      [APPEND_TO_PRIMARY]: { base: aTip, start: b0, end: b1, expected: [b0, b1] },
      'added-cutoff': { base: b0, start: a1, end: aTip, expected: [a1, a2, side, aTip] },
      [APPEND_TO_ADDED]: { base: b1, start: a1, end: aTip, expected: [a1, a2, side, aTip] },
    },
  };
}

describe('4 通りのつなぎ方', () => {
  const dispose: Array<() => Promise<void>> = [];
  let fixture: Awaited<ReturnType<typeof setupPlacements>>;
  beforeAll(async () => {
    fixture = await setupPlacements(dispose);
  });
  afterAll(async () => {
    for (const release of dispose) await release();
  });

  it.each([INSERT_IN_PRIMARY, APPEND_TO_PRIMARY, 'added-cutoff', APPEND_TO_ADDED] as const)(
    '%s の履歴を出力する',
    async (mode) => {
      const { controller, primary, sourceId, b1, aTip, a2, side, cases } = fixture;
      const { expected, ...selection } = cases[mode];
      const preview = await controller.saveIntegration({
        mode,
        sourceId,
        sourceBranch: '',
        branch: 'stitched',
        ...selection,
      });
      const byOrigin = new Map(preview.commits.map((commit) => [commit.from, commit]));
      expect([...byOrigin.keys()].sort()).toEqual([...expected].sort());
      expect(preview.commits.at(-1)?.from).toBe(expected.at(-1));
      expect(preview.commits[0]?.parents).toEqual([selection.base]);
      const path = await controller.publishIntegration();
      const history = await primary.git.runText(['rev-list', 'HEAD'], { cwd: path });
      expect(history.trim().split('\n')).toContain(selection.base);
      expect(history.trim().split('\n').includes(b1)).toBe(mode === APPEND_TO_ADDED);
      if (mode !== INSERT_IN_PRIMARY) return;
      const show = (file: string) => primary.git.runText(['show', `HEAD:${file}`], { cwd: path });
      expect(await show('feature-a.txt')).toBe('A2');
      expect(await show('shared.txt')).toBe('changed by B');
      expect(await show('b.txt')).toBe('B0');
      expect(byOrigin.get(aTip)?.parents).toEqual([byOrigin.get(a2)?.to, byOrigin.get(side)?.to]);
    },
  );

  it('A の後続に競合がある場合はファイルを報告して計画を保持する', async () => {
    const { controller, sourceId, cases, conflict } = fixture;
    const { base, start, end } = cases[INSERT_IN_PRIMARY];
    const previous = controller.currentView()?.session.historyIntegration;
    await expect(
      controller.saveIntegration({
        mode: INSERT_IN_PRIMARY,
        sourceId,
        sourceBranch: '',
        branch: 'conflicting',
        base,
        start,
        end,
        continueThrough: conflict,
      }),
    ).rejects.toThrow(/shared\.txt/);
    expect(controller.currentView()?.session.historyIntegration).toEqual(previous);
  });
});

describe('複数編集元からの履歴統合', () => {
  it.each<HistoryIntegrationMode>([APPEND_TO_PRIMARY, APPEND_TO_ADDED])(
    '統合する B の履歴にも編集レシピを一度適用する (%s)',
    async (mode) => {
      const primary = await createTestRepo();
      const added = await createTestRepo();
      const workspace = await createTempDir();
      const { controller } = createControllerFixture(workspace.path);
      const replacement = 'token-token';
      const removedPath = 'remove.txt';
      cleanup.push(async () => {
        await controller.shutdown();
        await Promise.all([primary.cleanup(), added.cleanup(), workspace.cleanup()]);
      });
      const a = await primary.commit({ 'a.txt': 'token' }, 'A');
      const firstB = await added.commit({ 'first.txt': 'token', [removedPath]: 'private' }, 'B first token');
      const b = await added.commit({ 'b.txt': 'token' }, 'B token');
      const view = await controller.createWorkspace({
        sourceUri: primary.path,
        parentDir: workspace.path,
        workspaceName: 'work',
      });
      const source = await controller.addIntegrationSource(added.path);
      const fromB = mode === APPEND_TO_ADDED;
      const recipe = {
        ...view.session.recipe,
        replaceRules: [
          {
            id: 'replace',
            enabled: true,
            pattern: 'token',
            replacement,
            isRegex: false,
            caseSensitive: true,
            targets: { fileContent: true, commitMessage: true, filePath: false, authorCommitter: false },
          },
        ],
        deleteRules: [{ id: 'delete', enabled: true, kind: 'path' as const, pattern: removedPath }],
      };
      await controller.configureIntegration({
        mode,
        sourceId: source.id,
        base: fromB ? b : a,
        start: fromB ? '' : b,
        end: b,
        sourceBranch: '',
        branch: 'joined',
      });
      const prediction = await controller.dryRun(recipe);
      expect(prediction.integrationError).toBeUndefined();
      const integrated = prediction.integration;
      const predictedB = (fromB ? integrated?.retained : integrated?.commits)?.find(({ from }) => from === b);
      expect(predictedB?.subject).toBe(`B ${replacement}`);
      expect(prediction.deletedPaths).toContainEqual({
        path: removedPath,
        commits: fromB ? 2 : 1,
        ruleIds: ['delete'],
      });
      expect(
        integrated?.retained?.some(({ from, subject }) => from === firstB && subject === `B first ${replacement}`),
      ).toBe(fromB);
      const history = controller.history();
      const graph = await history.open({ source: 'plan', mode: 'independent', recipe });
      const rows = await history.rows({ viewId: graph.viewId, side: 'right', start: 0, count: graph.right.rowCount });
      const files = await history.treeFiles(
        graph.viewId,
        'right',
        rows.findIndex(({ sha }) => sha === predictedB?.to),
      );
      expect(files.map(({ path }) => path)).toEqual(['b.txt', 'first.txt']);
      const rowB = rows.findIndex(({ sha }) => sha === predictedB?.to);
      expect(rows[rowB]?.badges).toEqual(expect.arrayContaining(['replacement', 'parents']));
      expect(rows.some(({ integration, badges }) => integration && badges.includes('deletions'))).toBe(true);
      expect(await history.search({ viewId: graph.viewId, side: 'right', query: 'ファイル削除', regex: false, caseSensitive: false })).not.toEqual([]);
      const detail = await history.commitDetail(graph.viewId, 'right', rowB);
      const replaced = detail?.files.find(({ path }) => path === 'b.txt')?.replacement;
      expect(replaced).toBeDefined();
      expect(detail?.sourceFiles?.map(({ path }) => path)).toContain('b.txt');
      const content = await history.fileContent({
        viewId: graph.viewId,
        before: { side: 'left', blob: replaced?.oldBlob ?? null, path: 'b.txt' },
        after: { side: 'right', blob: replaced?.newBlob ?? null, path: 'b.txt' },
      });
      expect(content).toMatchObject({ kind: 'text', before: { text: 'token' }, after: { text: replacement } });
      await controller.saveRecipe(recipe, recipe.revision);
      await controller.runReplay({ kind: 'start' });
      await controller.runReplay({ kind: 'finalize' });
      const output = view.paths.outputRepo;
      expect((await primary.git.runText(['rev-parse', 'joined'], { cwd: output })).trim()).toBe(
        integrated?.branches.joined,
      );
      expect(await primary.git.runText(['show', fromB ? 'joined^:b.txt' : 'joined:b.txt'], { cwd: output })).toBe(
        replacement,
      );
      expect(await primary.git.runText(['show', fromB ? 'joined:a.txt' : 'joined^:a.txt'], { cwd: output })).toBe(
        replacement,
      );
      expect(await added.run(['show', `HEAD:${removedPath}`])).toBe('private');
    },
  );
  it('B の末尾を土台に A の選択済み全ブランチを統合する', async () => {
    const primary = await createTestRepo();
    const added = await createTestRepo();
    const workspace = await createTempDir();
    cleanup.push(primary.cleanup, added.cleanup, workspace.cleanup);
    const { controller } = createControllerFixture(workspace.path);
    const root = await primary.commit({ 'a.txt': 'root' }, 'root');
    await primary.run(['branch', 'side']);
    await primary.commit({ 'a.txt': 'main' }, 'main');
    await primary.run(['switch', 'side']);
    const tail = await primary.commit({ 'side.txt': 'side' }, 'side');
    await primary.run(['switch', 'main']);
    const base = await added.commit({ 'b.txt': 'base' }, 'base');
    try {
      const view = await controller.createWorkspace({
        sourceUri: primary.path,
        parentDir: workspace.path,
        workspaceName: 'work',
      });
      const source = await controller.addIntegrationSource(added.path);
      await controller.configureIntegration({
        sourceId: source.id,
        mode: APPEND_TO_ADDED,
        base,
        start: '',
        sourceBranch: '',
        branch: 'joined',
      });
      const prediction = await controller.dryRun(view.session.recipe);
      expect(prediction.integration?.commits.find(({ from }) => from === root)?.parents).toEqual([base]);
      const sideTip = prediction.integration?.commits.find(({ from }) => from === tail)?.to;
      expect(prediction.integration?.branches['joined-side']).toBe(sideTip);
      await controller.runReplay({ kind: 'start' });
      await controller.runReplay({ kind: 'finalize' });
      const output = view.paths.outputRepo;
      expect((await primary.git.runText(['rev-parse', 'refs/heads/joined-side'], { cwd: output })).trim()).toBe(
        sideTip,
      );
    } finally {
      await controller.shutdown();
    }
  });

  it('B の末尾に予測の指定位置をつなぎ既存の A ブランチだけを付け替える', async () => {
    const primary = await createTestRepo();
    const added = await createTestRepo();
    const workspace = await createTempDir();
    cleanup.push(primary.cleanup, added.cleanup, workspace.cleanup);
    const { controller } = createControllerFixture(workspace.path);
    const before = await primary.commit({ 'a.txt': 'before' }, 'before');
    await primary.run(['branch', 'side']);
    const start = await primary.commit({ 'a.txt': 'start' }, 'start');
    await primary.commit({ 'a.txt': 'end' }, 'end');
    const base = await added.commit({ 'b.txt': 'base' }, 'base');
    try {
      const view = await controller.createWorkspace({
        sourceUri: primary.path,
        parentDir: workspace.path,
        workspaceName: 'work',
      });
      const source = await controller.addIntegrationSource(added.path);
      await controller.configureIntegration({
        sourceId: source.id,
        mode: APPEND_TO_ADDED,
        base,
        start,
        sourceBranch: '',
        branch: 'main',
        targetBranch: 'main',
      });
      const inputs = [
        added.path,
        join(view.paths.root, '.source-mirror'),
        join(view.paths.root, '.source-mirrors', source.id),
      ];
      const originalFiles = await Promise.all(inputs.map(snapshot));
      const prediction = await controller.dryRun(view.session.recipe);
      expect(prediction.integration?.commits[0]).toMatchObject({ from: start, parents: [base] });
      const history = controller.history();
      const graph = await history.open({ source: 'plan', mode: 'aligned' });
      const rows = await history.rows({ viewId: graph.viewId, side: 'right', start: 0, count: graph.right.rowCount });
      expect(rows[graph.integrationBaseIndex ?? -1]?.sha).toBe(base);
      const main = prediction.integration?.branches.main;
      expect(rows.filter(({ refs }) => refs.includes('refs/heads/main')).map(({ sha }) => sha)).toEqual([main]);
      expect(rows.map(({ sha }) => sha)).toEqual([main, prediction.integration?.commits[0]?.to, base]);
      const attached = await history.commitDetail(graph.viewId, 'right', 1);
      expect(attached).toMatchObject({ sha: rows[1]?.sha, parents: [base], message: 'start\n' });
      const boundary = attached?.files.find(({ path }) => path === 'b.txt');
      expect(boundary).toMatchObject({ status: 'D', newBlob: null });
      expect(
        await history.fileDiff({
          viewId: graph.viewId,
          before: { side: 'right', path: 'b.txt', blob: boundary?.oldBlob ?? null },
          after: { side: 'right', path: 'b.txt', blob: null },
        }),
      ).toMatchObject({ kind: 'text', patch: expect.stringContaining('-base') });
      const retained = await history.commitDetail(graph.viewId, 'right', 2);
      expect(retained).toMatchObject({ sha: base, parents: [], message: 'base\n' });
      expect((await history.treeFiles(graph.viewId, 'right', 2)).map(({ path }) => path)).toEqual(['b.txt']);
      const outputGraph = await history.open({ source: 'plan', mode: 'independent', integrationScope: 'output' });
      const outputRows = await history.rows({
        viewId: outputGraph.viewId,
        side: 'right',
        start: 0,
        count: outputGraph.right.rowCount,
      });
      expect(outputRows.map(({ sha }) => sha)).toHaveLength(4);
      expect(outputRows.find(({ refs }) => refs.includes('refs/heads/side'))?.sha).toBe(before);
      const beforeGraph = await history.open({ source: 'plan', mode: 'independent', integrationScope: 'before' });
      const beforeRows = await history.rows({
        viewId: beforeGraph.viewId,
        side: 'right',
        start: 0,
        count: beforeGraph.right.rowCount,
      });
      expect(beforeRows.map(({ sha }) => sha)).toContain(start);
      expect(beforeRows.map(({ sha }) => sha)).not.toContain(base);
      await controller.runReplay({ kind: 'start' });
      await controller.runReplay({ kind: 'finalize' });
      const output = view.paths.outputRepo;
      expect((await primary.git.runText(['rev-parse', 'main', 'side'], { cwd: output })).trim().split('\n')).toEqual([
        main,
        before,
      ]);
      const published = (await primary.git.runText(['rev-list', '--all'], { cwd: output })).trim().split('\n');
      expect(outputRows.map(({ sha }) => sha).sort()).toEqual(published.sort());
      expect(await added.run(['rev-parse', 'HEAD'])).toBe(base);
      expect(await Promise.all(inputs.map(snapshot))).toEqual(originalFiles);
    } finally {
      await controller.shutdown();
    }
  });

  it('追加編集元の削除は登録とミラーだけを取り除く', async () => {
    const primary = await createTestRepo();
    const added = await createTestRepo();
    const workspace = await createTempDir();
    cleanup.push(primary.cleanup, added.cleanup, workspace.cleanup);
    const { controller } = createControllerFixture(workspace.path);
    await primary.commit({ 'a.txt': 'A' }, 'init');
    const base = await added.commit({ 'b.txt': 'B' }, 'init');
    try {
      const view = await controller.createWorkspace({
        sourceUri: primary.path,
        parentDir: workspace.path,
        workspaceName: 'sandbox',
      });
      const source = await controller.addIntegrationSource(added.path);
      await controller.configureIntegration({
        sourceId: source.id,
        mode: APPEND_TO_ADDED,
        base,
        start: '',
        sourceBranch: '',
        branch: 'attached',
      });
      const history = controller.history();
      const graph = await history.open({ source: 'plan', sourceId: source.id, mode: 'independent' });
      const request = { viewId: graph.viewId, side: 'left' as const, start: 0, count: 10 };
      expect(await history.rows(request)).toHaveLength(1);
      await controller.removeIntegrationSource(source.id);
      await expect(history.rows(request)).rejects.toThrow();
      expect(controller.currentView()?.session.additionalSources).toEqual([]);
      expect(controller.currentView()?.session.historyIntegration).toBeUndefined();
      expect(await readdir(join(view.paths.root, '.source-mirrors'))).toEqual([]);
      expect(await added.run(['rev-parse', 'HEAD'])).toBe(base);
    } finally {
      await controller.shutdown();
    }
  });

  it('Squash 後の予測コミットへつなぎ、通常のリプレイと最終化で統合ブランチを出力する', async () => {
    const primary = await createTestRepo();
    const added = await createTestRepo();
    const workspace = await createTempDir();
    cleanup.push(primary.cleanup, added.cleanup, workspace.cleanup);
    const { controller } = createControllerFixture(workspace.path);
    await primary.commit({ 'base.txt': 'A' }, 'initial');
    const into = await primary.commit({ 'a.txt': 'middle' }, 'middle');
    const base = await primary.commit({ 'a.txt': 'last' }, 'last');
    const from = await added.commit({ 'b.txt': 'B' }, 'import');
    try {
      const view = await controller.createWorkspace({
        sourceUri: primary.path,
        parentDir: workspace.path,
        workspaceName: 'work',
      });
      const source = await controller.addIntegrationSource(added.path);
      const recipe = view.session.recipe;
      const saved = await controller.saveRecipe(
        {
          ...recipe,
          squashes: [{ commit: base, into, metadataFrom: 'B', message: null }],
        },
        recipe.revision,
      );
      await controller.configureIntegration({
        sourceId: source.id,
        mode: APPEND_TO_PRIMARY,
        base,
        start: from,
        end: from,
        sourceBranch: '',
        branch: 'joined',
      });
      const prediction = await controller.dryRun(saved);
      const expectedParent = prediction.commits.find(({ origSha }) => origSha === base)?.newSha;
      expect(prediction.integrationError).toBeUndefined();
      expect(expectedParent).not.toBe(base);
      expect(prediction.integration?.commits[0]?.parents).toEqual([expectedParent]);
      const history = controller.history();
      const graph = await history.open({ source: 'plan', mode: 'aligned' });
      const rows = await history.rows({ viewId: graph.viewId, side: 'right', start: 0, count: 100 });
      expect(rows).toEqual(
        expect.arrayContaining([expect.objectContaining({ integration: true, refs: ['refs/heads/joined'] })]),
      );
      await controller.runReplay({ kind: 'start' });
      await controller.runReplay({ kind: 'finalize' });
      const output = view.paths.outputRepo;
      expect((await primary.git.runText(['rev-parse', 'refs/heads/joined^'], { cwd: output })).trim()).toBe(
        expectedParent,
      );
    } finally {
      await controller.shutdown();
    }
  });

  it('追加編集元の履歴を閲覧し、ブランチ途中で選んだ B=T の断面を再開後に出力する', async () => {
    const primary = await createTestRepo();
    const imported = await createTestRepo();
    const workspace = await createTempDir('histforge-integration-session-');
    const { controller } = createControllerFixture(workspace.path);
    cleanup.push(primary.cleanup, imported.cleanup, workspace.cleanup);
    const base = await primary.commit({ 'shared.txt': 'same' }, 'base');
    const start = await imported.commit({ 'shared.txt': 'same' }, 'start');
    const branchTip = await imported.commit({ 'after-end.txt': 'outside the range' }, 'later on the same branch');
    try {
      const view = await controller.createWorkspace({
        sourceUri: primary.path,
        parentDir: workspace.path,
        workspaceName: 'ws',
        repoDirName: 'out',
      });
      const added = await controller.addIntegrationSource(imported.path);
      const second = await controller.addIntegrationSource(primary.path);
      const request = { sourceId: added.id, base, start, end: start, sourceBranch: '', branch: 'integrated' };
      const history = controller.history();
      const graph = await history.open({ source: 'plan', sourceId: added.id, mode: 'independent' });
      expect(graph.sourceId).toBe(added.id);
      const rows = await history.rows({ viewId: graph.viewId, side: 'left', start: 0, count: 10 });
      expect(rows.map((row) => row.sha)).toEqual([branchTip, start]);
      expect(rows[0]?.refs).toContain('refs/heads/main');
      expect(await history.commitDetail(graph.viewId, 'left', 0)).toMatchObject({
        sha: branchTip,
        parents: [start],
        files: [expect.objectContaining({ path: 'after-end.txt' })],
      });
      expect(
        await history.search({
          viewId: graph.viewId,
          side: 'left',
          query: 'start',
          regex: false,
          caseSensitive: false,
        }),
      ).toEqual([1]);
      const preview = await controller.saveIntegration(request);
      expect(preview.changes).toEqual([]);
      expect(preview.commits).toHaveLength(1);
      await expect(
        controller.saveIntegration({ sourceId: added.id, base, start, sourceBranch: 'unknown', branch: 'integrated' }),
      ).rejects.toThrow('ブランチがありません');
      await imported.commit({ 'later.txt': 'outside the snapshot' }, 'later');
      await controller.closeWorkspace();
      const restored = await controller.openWorkspace(view.paths.root);
      expect(restored.session.additionalSources?.map(({ id }) => id)).toEqual([added.id, second.id]);
      expect(restored.session.historyIntegration).toMatchObject({ request, tip: start, published: false });
      const interrupted = controller.publishIntegration();
      controller.cancelIntegrationOutput();
      await expect(interrupted).rejects.toThrow('統合出力を中止しました');
      await controller.saveVerification({
        ...restored.session.verification,
        mode: 'all_commits',
        tasks: [
          {
            id: 'check',
            name: '検証用タスク',
            enabled: true,
            sourceType: 'in_repo',
            command: 'node -e "process.exit(17)"',
            workingSubDir: '.',
            env: {},
            timeoutSec: 20,
          },
        ],
      });
      await expect(controller.publishIntegration()).rejects.toThrow('検証用タスク');
      expect(controller.currentView()?.session.historyIntegration?.published).toBe(false);
      await controller.saveVerification(restored.session.verification);
      const path = await controller.publishIntegration();
      expect((await imported.git.runText(['rev-parse', 'HEAD', 'HEAD^'], { cwd: path })).trim().split('\n')).toEqual([
        preview.commits[0]?.to,
        base,
      ]);
      expect(await controller.publishIntegration()).toBe(path);
      expect(await controller.saveIntegration(request)).toEqual(preview);
      expect(await controller.publishIntegration()).toBe(path);
    } finally {
      await controller.shutdown();
    }
  });

  it('ミラーを変更せず、開始断面と後続のマージを保持したブランチだけを出力する', async () => {
    const primary = await createTestRepo();
    const imported = await createTestRepo();
    const workspace = await createTempDir('histforge-integration-');
    cleanup.push(primary.cleanup, imported.cleanup, workspace.cleanup);
    const base = await primary.commit({ 'primary.txt': 'primary' }, 'base');
    const excluded = await imported.commit({ 'excluded.txt': 'excluded' }, 'excluded');
    const start = await imported.commit({ 'excluded.txt': null, 'start.bin': Buffer.from([0, 255]) }, 'start');
    await imported.run(['branch', 'side', start]);
    const main = await imported.commit({ 'main.txt': 'main' }, 'main');
    await imported.run(['switch', 'side']);
    const side = await imported.commit({ 'side.txt': 'side' }, 'side');
    await imported.run(['switch', 'main']);
    await imported.run([...MERGE_ARGS, 'merge side', 'side']);
    const tip = await imported.run(['rev-parse', 'HEAD']);
    await imported.run(['switch', '-c', 'older', excluded]);
    await imported.commit({ 'outside.txt': 'outside' }, 'outside');
    await imported.run(['switch', '-c', 'invalid', tip]);
    await imported.run([...MERGE_ARGS, 'older merge', 'older']);
    const outsideTip = await imported.run(['rev-parse', 'HEAD']);
    const [one, two, stage, output] = ['one', 'two', 'stage', 'output'].map((name) => join(workspace.path, name)) as [
      string,
      string,
      string,
      string,
    ];
    await primary.run(['clone', '--mirror', '--no-hardlinks', primary.path, one]);
    await imported.run(['clone', '--mirror', '--no-hardlinks', imported.path, two]);
    const before = await Promise.all([snapshot(one), snapshot(two)]);
    await mkdir(stage);
    await mkdir(output);
    const git = primary.git;
    const plan = await prepareHistoryIntegration(git, {
      primary: one,
      source: two,
      stage,
      base,
      start,
      tip,
      branch: 'integrated',
    });
    const mapped = new Map(plan.commits.map((commit) => [commit.from, commit.to]));
    expect(plan.commits).toHaveLength(4);
    expect(plan.commits[0]?.parents).toEqual([base]);
    expect(plan.commits.at(-1)?.parents).toEqual([mapped.get(main), mapped.get(side)]);
    expect(plan.changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ status: 'D', path: 'primary.txt' }),
        expect.objectContaining({ status: 'A', path: 'start.bin' }),
      ]),
    );
    await publishHistoryIntegration(git, stage, output, 'integrated');
    const run = (args: string[]) => git.runText(args, { cwd: output });
    for (const commit of plan.commits) {
      expect((await run(['rev-parse', `${commit.to}^{tree}`])).trim()).toBe(
        await imported.run(['rev-parse', `${commit.from}^{tree}`]),
      );
    }
    expect((await run(['for-each-ref', '--format=%(refname)'])).trim()).toBe('refs/heads/integrated');
    expect(await run(['remote'])).toBe('');
    expect(await readFile(join(output, 'start.bin'))).toEqual(Buffer.from([0, 255]));
    expect(await run(['status', '--porcelain'])).toBe('');
    await expect(run(['cat-file', '-e', excluded])).rejects.toThrow();
    await run(['fsck', '--full']);
    expect(await Promise.all([snapshot(one), snapshot(two)])).toEqual(before);
    const rejected = join(workspace.path, 'rejected');
    await mkdir(rejected);
    await expect(
      prepareHistoryIntegration(git, {
        primary: one,
        source: two,
        stage: rejected,
        base,
        start,
        tip: outsideTip,
        branch: 'invalid',
      }),
    ).rejects.toThrow(/移行範囲外の親があります/);
    await expect(git.runText(['show-ref', '--verify', 'refs/heads/invalid'], { cwd: rejected })).rejects.toThrow();
  });
});
