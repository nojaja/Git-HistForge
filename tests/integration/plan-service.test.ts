import { readFile, writeFile } from 'node:fs/promises';
import type { DryRunProgress, ReplaceRule, RewriteRecipe, SessionFile } from '@shared/types';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PlanService } from '../../src/main/services/plan-service';
import type { OpenedWorkspace } from '../../src/main/services/workspace-service';
import { createTestRepo, type TestRepo } from '../helpers/git-repo';
import { createTempDir } from '../helpers/temp-dir';
import { createWorkspaceService } from '../helpers/workspace-fixture';

const SECRET = 'assets/raw/secret.psd';
const README = 'README.md';
const PSD_GLOB = { id: 'psd', enabled: true, kind: 'glob' as const, pattern: '**/*.psd' };

/** テスト用の置換ルール。 */
function rule(overrides: Partial<ReplaceRule>): ReplaceRule {
  return {
    id: 'r',
    enabled: true,
    pattern: 'acme',
    replacement: 'nova',
    isRegex: false,
    caseSensitive: true,
    targets: { fileContent: true, filePath: false, commitMessage: false, authorCommitter: false },
    ...overrides,
  };
}

describe('PlanService（docs/specs/rewrite-rules-and-plan.md 第4節）', () => {
  let temp: Awaited<ReturnType<typeof createTempDir>>;
  let source: TestRepo;
  let fixture: ReturnType<typeof createWorkspaceService>;
  let workspace: OpenedWorkspace;
  let service: PlanService;
  const c: string[] = [];

  beforeAll(async () => {
    temp = await createTempDir('histforge-plan-');
    source = await createTestRepo();
    c.push(await source.commit({ [README]: 'acme\n', 'src/app.ts': 'acme();\n' }, 'init'));
    c.push(
      await source.commit(
        { [SECRET]: Buffer.from([0x38, 0x42, 0x00, 0x01]), 'bin.dat': Buffer.from('acme\0') },
        'add psd',
      ),
    );
    c.push(await source.commit({ [README]: 'acme v2\n' }, 'docs'));
    c.push(await source.commit({ [SECRET]: Buffer.from([0x38, 0x42, 0x00, 0x02]) }, 'update psd'));
    c.push(await source.commit({ [SECRET]: null, [README]: 'v3\n' }, `remove psd (see ${c[3]?.slice(0, 8)})`));
    await source.run(['tag', '-a', '-m', 'release', 'v1', c[2] as string]);
    await source.run(['tag', 'tree-tag', `${c[0]}^{tree}`]);
    await source.run(['update-ref', 'refs/notes/commits', c[0] as string]);
    await source.run(['checkout', '-q', '-b', 'feature', c[1] as string]);
    c.push(await source.commit({ 'feature.txt': 'f\n' }, 'feature'));
    await source.run(['tag', 'feature-tag', c[5] as string]);
    await source.run(['checkout', '-q', 'main']);
    fixture = createWorkspaceService(temp.path);
    workspace = await fixture.service.create({ sourceUri: source.path, parentDir: temp.path, workspaceName: 'ws' });
    service = new PlanService({ git: source.git, workspace });
  });

  afterAll(async () => {
    await source.cleanup();
    await temp.cleanup();
  });

  /** 現在のレシピに変更を加える。 */
  const recipe = (overrides: Partial<RewriteRecipe>): RewriteRecipe => ({
    ...workspace.store.current.recipe,
    ...overrides,
  });

  it.each<[string, string[]]>([
    ['secret', [SECRET]],
    ['**/*.ts', ['src/app.ts']],
    ['', [README, SECRET, 'bin.dat', 'feature.txt', 'src/app.ts']],
  ])('履歴（全ブランチ・削除済みを含む）のパスを「%s」で検索できる', async (query, paths) => {
    const result = await service.searchPaths({ query, limit: 100 });
    expect([...result.paths].sort()).toEqual([...paths].sort());
    expect(result.truncated).toBe(false);
  });

  it('不正な glob の検索は INVALID_QUERY で失敗する', async () => {
    await expect(service.searchPaths({ query: '/root/*', limit: 10 })).rejects.toMatchObject({ code: 'INVALID_QUERY' });
  });

  it('ルールがなければ全コミットを再利用し、参照は元の SHA を指す', async () => {
    const result = await service.dryRun();
    expect(result.totals).toEqual({ commits: 6, direct: 0, propagated: 0, reused: 6, dropped: 0, squashed: 0 });
    expect(result.blocked).toBe(false);
    expect(result.refMap).toContainEqual({ ref: 'refs/heads/main', from: c[4], to: c[4] });
    expect(result.refMap).toContainEqual({ ref: 'refs/tags/v1', from: c[2], to: c[2] });
  });

  it('対象コミットの進捗を通知し、停止後に同じレシピで再解析できる', async () => {
    const input = recipe({ selectedBranches: ['main'] });
    const abort = new AbortController();
    const reason = new Error('解析を停止しました');
    const progress: DryRunProgress[] = [];
    await expect(
      service.dryRun(input, {
        signal: abort.signal,
        onProgress: (update) => {
          if (update.phase === 'analyzing' && update.processed === 1) abort.abort(reason);
        },
      }),
    ).rejects.toBe(reason);
    const result = await service.dryRun(input, { onProgress: (update) => progress.push(update) });
    expect(result.totals.commits).toBe(5);
    expect(progress[0]).toEqual({ phase: 'preparing' });
    expect(progress).toContainEqual({ phase: 'analyzing', processed: 0, total: 5 });
    expect(progress.at(-2)).toEqual({ phase: 'analyzing', processed: 5, total: 5 });
    expect(progress.at(-1)).toEqual({ phase: 'summarizing' });
  });

  it('付け替え対象外の参照・タグを警告する', async () => {
    const result = await service.dryRun(recipe({ selectedBranches: ['main'] }));
    const byCode = Object.fromEntries(result.warnings.map((warning) => [warning.code, warning.refs]));
    expect(byCode).toMatchObject({
      TAG_NOT_COMMIT: ['refs/tags/tree-tag'],
      TAG_OUTSIDE_SELECTION: ['refs/tags/feature-tag'],
      REF_EXCLUDED: ['refs/notes/commits'],
    });
  });

  it('glob で指定したファイルを初回登録から最後まで削除対象として検出し、空になるコミットをドロップする', async () => {
    const result = await service.dryRun(recipe({ deleteRules: [PSD_GLOB], selectedBranches: ['main'] }));
    expect(result.deletedPaths).toEqual([{ path: SECRET, ruleIds: ['psd'], commits: 3 }]);
    expect(result.commits.map((commit) => [commit.origSha, commit.outcome])).toEqual([
      [c[0], 'reused'],
      [c[1], 'rewritten'],
      [c[2], 'rewritten'],
      [c[3], 'dropped_empty'],
      [c[4], 'rewritten'],
    ]);
    expect(result.warnings).toContainEqual(
      expect.objectContaining({ code: 'UNRESOLVED_HASH', commit: c[4], reason: 'dropped' }),
    );
    expect(result.refMap).toContainEqual({ ref: 'refs/tags/v1', from: c[2], to: result.commits[2]?.newSha });
  });

  it('本文置換はバイナリファイルを改変せず、テキストのヒットだけを数える', async () => {
    const result = await service.dryRun(recipe({ replaceRules: [rule({})], selectedBranches: ['main'] }));
    expect(result.ruleHits).toEqual({ r: { commits: 2, occurrences: 3 } });
    expect(result.commits[1]?.changedFiles).toEqual([]);
  });

  describe('レシピの保存', () => {
    it('検証エラーのあるレシピは保存しない', async () => {
      const base = workspace.store.current.recipe.revision;
      await expect(service.saveRecipe(recipe({ selectedBranches: [] }), base)).rejects.toMatchObject({
        code: 'INVALID_RECIPE',
        errors: [expect.objectContaining({ code: 'NO_BRANCH_SELECTED' })],
      });
      await expect(
        service.saveRecipe(recipe({ replaceRules: [rule({ isRegex: true, pattern: '(' })] }), base),
      ).rejects.toMatchObject({ code: 'INVALID_RECIPE' });
      expect(workspace.store.current.recipe.revision).toBe(base);
    });

    it('版数を1つ進めて保存し、古い版数を基にした保存は競合とする', async () => {
      const base = workspace.store.current.recipe.revision;
      const saved = await service.saveRecipe(recipe({ deleteRules: [PSD_GLOB] }), base);
      expect(saved.revision).toBe(base + 1);
      const onDisk = JSON.parse(await readFile(workspace.layout.sessionFile, 'utf8')) as SessionFile;
      expect(onDisk.recipe).toEqual(saved);
      await expect(service.saveRecipe(recipe({}), base)).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
    });

    it('PLANNING 以外ではレシピを保存できない', async () => {
      const session = JSON.parse(await readFile(workspace.layout.sessionFile, 'utf8')) as SessionFile;
      await writeFile(workspace.layout.sessionFile, JSON.stringify({ ...session, state: 'ABORTED' }));
      const aborted = await fixture.service.open(workspace.layout.root);
      const plan = new PlanService({ git: source.git, workspace: aborted });
      await expect(
        plan.saveRecipe(aborted.store.current.recipe, aborted.store.current.recipe.revision),
      ).rejects.toMatchObject({
        code: 'NOT_EDITABLE',
        message: '状態 ABORTED ではレシピを編集できません',
      });
    });
  });
});
