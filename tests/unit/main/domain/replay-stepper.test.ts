import type { PlannedCommit, RewriteRecipe } from '@shared/types';
import { describe, expect, it, vi } from 'vitest';
import { parseCommit } from '../../../../src/main/domain/commit-object';
import type { GitObjectKind } from '../../../../src/main/domain/git-object';
import {
  isVerificationTarget,
  type ManualMerge,
  type MergeOutcome,
  type PlanInput,
  ReplayPlanner,
  type StepResult,
  type TreeMerger,
} from '../../../../src/main/domain/replay-planner';
import { createDefaultRecipe, createDefaultVerificationConfig } from '../../../../src/main/domain/session-defaults';
import { MemoryRepo } from '../../../helpers/memory-repo';

const README = 'README';

/** 書き込みを記録する受け口。 */
function recordingSink(): { add: (type: GitObjectKind, sha: string, content: Buffer) => void; types: string[] } {
  const types: string[] = [];
  return { types, add: (type) => types.push(type) };
}

/** 結果を返す合成器（呼び出しを記録する）。 */
function fakeMerger(outcome: (ours: string) => MergeOutcome): TreeMerger & { calls: Array<[string, ManualMerge[]]> } {
  const calls: Array<[string, ManualMerge[]]> = [];
  return {
    calls,
    merge: async (ours, merges) => {
      calls.push([ours, [...merges]]);
      return outcome(ours);
    },
  };
}

/** 計画器を作る。 */
function planner(repo: MemoryRepo, order: string[], extra: Partial<PlanInput> = {}): ReplayPlanner {
  const recipe: RewriteRecipe = { ...createDefaultRecipe(['main']), ...(extra.recipe ?? {}) };
  return new ReplayPlanner({ reader: repo, order, squashGroups: [], ...extra, recipe });
}

/** 計画結果から計画済みコミットを取り出す。 */
function plannedOf(result: StepResult): PlannedCommit[] {
  if (result.kind !== 'planned') throw new Error(`planned ではありません: ${result.kind}`);
  return result.commits;
}

describe('リプレイ計画器: 1コミットずつの計画（docs/specs/replay-and-intervention.md 2章）', () => {
  const repo = new MemoryRepo();
  const c1 = repo.commit({ files: { [README]: 'r1', 'src/a.txt': 'foo', 'lib/b.txt': 'b' } });
  const c2 = repo.commit({ files: { [README]: 'r2', 'src/a.txt': 'foo', 'lib/b.txt': 'b' }, parents: [c1] });
  const c3 = repo.commit({ files: { [README]: 'r3', 'src/a.txt': 'foo', 'lib/b.txt': 'b' }, parents: [c2] });
  const order = [c1, c2, c3];
  const manualTree = repo.tree({ [README]: 'manual', 'src/a.txt': 'foo', 'lib/b.txt': 'b' });
  const mergedTree = repo.tree({ [README]: 'merged', 'src/a.txt': 'foo', 'lib/b.txt': 'b' });

  it('新しく作った blob・tree・commit だけを受け口へ渡し、変更のないサブツリーは渡さない', async () => {
    const sink = recordingSink();
    const replaceFoo = {
      id: 'r',
      enabled: true,
      pattern: 'foo',
      replacement: 'bar',
      isRegex: false,
      caseSensitive: true,
      targets: { fileContent: true, filePath: false, commitMessage: false, authorCommitter: false },
    };
    const target = planner(repo, order, {
      sink,
      recipe: { ...createDefaultRecipe(['main']), replaceRules: [replaceFoo] },
    });
    const [commit] = plannedOf(await target.step(c1));
    expect(commit?.outcome).toBe('rewritten');
    expect(sink.types).toEqual(['blob', 'tree', 'tree', 'commit']);
  });

  it('手動で確定したツリーで計画し直すと書き換え・直接変更となり、子はその手動差分を合成する', async () => {
    const merger = fakeMerger(() => ({ kind: 'merged', tree: mergedTree }));
    const target = planner(repo, order, { merger });
    await target.step(c1);
    await target.step(c2);
    const [amended] = plannedOf(await target.step(c2, { tree: manualTree }));
    expect(amended).toMatchObject({ outcome: 'rewritten', newTreeSha: manualTree, direct: true });
    const result = await target.step(c3);
    expect(result).toMatchObject({ kind: 'planned', manual: false });
    const c2Tree = parseCommit((await repo.read(c2))?.content as Buffer).tree;
    const c3Tree = parseCommit((await repo.read(c3))?.content as Buffer).tree;
    expect(merger.calls).toEqual([[c3Tree, [{ base: c2Tree, theirs: manualTree }]]]);
    expect(plannedOf(result)[0]).toMatchObject({ outcome: 'rewritten', newTreeSha: mergedTree, newParents: [c2] });
  });

  it('合成でコンフリクトした場合は停止結果として新しい親とコンフリクトファイルを返す', async () => {
    const merger = fakeMerger((ours) => ({ kind: 'conflict', tree: ours, files: [README] }));
    const target = planner(repo, order, { merger });
    await target.step(c1);
    const [amended] = plannedOf(await target.step(c2, { tree: manualTree }));
    expect(await target.step(c3)).toEqual({
      kind: 'conflict',
      tree: expect.any(String),
      parents: [amended?.newSha],
      files: [README],
    });
    expect(target.entryOf(c3)).toBeUndefined();
  });

  it('合成器がないまま手動差分を持つ親に出会った場合は例外とする', async () => {
    const target = planner(repo, order);
    await target.step(c1);
    await target.step(c2, { tree: manualTree });
    await expect(target.step(c3)).rejects.toThrow('合成器');
  });

  it('確定済みコミットを復元してから続きを計画できる', async () => {
    const merger = fakeMerger(() => ({ kind: 'merged', tree: mergedTree }));
    const target = planner(repo, order, { merger });
    await target.restore({ origSha: c1, outcome: 'reused', mapsTo: c1, newSha: c1, newTreeSha: null, newParents: [] });
    await target.restore({
      origSha: c2,
      outcome: 'rewritten',
      mapsTo: c2,
      newSha: 'f'.repeat(40),
      newTreeSha: manualTree,
      newParents: [c1],
    });
    const [commit] = plannedOf(await target.step(c3));
    expect(merger.calls).toHaveLength(1);
    expect(commit?.newParents).toEqual([c2]);
    expect(commit?.newSha).not.toBe(c3);
  });

  it('手動確定時のメタデータ編集をレシピの個別編集より優先する', async () => {
    const target = planner(repo, order, {
      recipe: { ...createDefaultRecipe(['main']), commitEdits: { [c1]: { message: 'recipe\n', authorName: 'R' } } },
    });
    const sink = { add: vi.fn() };
    const withSink = planner(repo, order, {
      sink,
      recipe: { ...createDefaultRecipe(['main']), commitEdits: { [c1]: { message: 'recipe\n', authorName: 'R' } } },
    });
    await target.step(c1);
    const c1Tree = parseCommit((await repo.read(c1))?.content as Buffer).tree;
    await withSink.step(c1, { tree: c1Tree, edit: { message: 'manual\n' } });
    const written = sink.add.mock.calls.filter(([type]) => type === 'commit').at(-1)?.[2] as Buffer;
    const parsed = parseCommit(written);
    expect(parsed.message.toString()).toBe('manual\n');
    expect(parsed.author.name).toBe('R');
  });
});

describe('リプレイ計画器: パス衝突（docs/domain.md 第3節の 2）', () => {
  const repo = new MemoryRepo();
  const c1 = repo.commit({ files: { 'a.txt': 'A', 'b.txt': 'B' } });
  const renameA = {
    id: 'p',
    enabled: true,
    pattern: 'a.txt',
    replacement: 'b.txt',
    isRegex: false,
    caseSensitive: true,
    targets: { fileContent: false, filePath: true, commitMessage: false, authorCommitter: false },
  };
  const recipe = { ...createDefaultRecipe(['main']), replaceRules: [renameA] };

  it('リプレイでは衝突したコミットで停止し、衝突候補のファイルを返す', async () => {
    const result = await planner(repo, [c1], { recipe, pauseOnCollision: true }).step(c1);
    expect(result).toMatchObject({
      kind: 'collision',
      parents: [],
      collisions: [{ path: 'b.txt', sources: ['a.txt', 'b.txt'] }],
    });
    expect(result.kind === 'collision' ? result.files.map((file) => file.origPath) : []).toEqual(['a.txt', 'b.txt']);
  });

  it('Dry-Run では先頭の候補を採用して計画を続ける', async () => {
    const [commit] = plannedOf(await planner(repo, [c1], { recipe }).step(c1));
    expect(commit?.outcome).toBe('rewritten');
  });
});

describe('リプレイ計画器: Squash グループ', () => {
  const repo = new MemoryRepo();
  const a = repo.commit({ files: { [README]: 'a' } });
  const b = repo.commit({ files: { [README]: 'b' }, parents: [a] });
  const group = { members: [a, b], final: b };

  it('途中の構成コミットは保留し、最終コミットで構成コミットをまとめて返す', async () => {
    const target = planner(repo, [a, b], { squashGroups: [group] });
    expect(await target.step(a)).toEqual({ kind: 'deferred' });
    const commits = plannedOf(await target.step(b));
    expect(commits.map((commit) => commit.outcome)).toEqual(['squashed_into_next', 'squash_result']);
  });

  it('手動確定ツリーで計画し直すと統合後コミットのツリーが置き換わる', async () => {
    const manual = repo.tree({ [README]: 'manual' });
    const target = planner(repo, [a, b], { squashGroups: [group] });
    await target.step(a);
    await target.step(b);
    const commits = plannedOf(await target.step(b, { tree: manual }));
    expect(commits.map((commit) => commit.newTreeSha)).toEqual([manual, manual]);
  });
});

describe('検証対象の判定', () => {
  const base: PlannedCommit = {
    origSha: 'a'.repeat(40),
    index: 0,
    outcome: 'rewritten',
    mapsTo: 'a'.repeat(40),
    newSha: 'b'.repeat(40),
    newTreeSha: null,
    newParents: [],
    changes: {
      deletions: false,
      paths: false,
      content: false,
      metadata: false,
      parents: true,
      degenerateParentsTrimmed: false,
    },
    direct: false,
    becameNonMerge: false,
    signatureDropped: false,
    changedFiles: [],
  };
  const task = {
    id: 't',
    name: 'build',
    enabled: true,
    sourceType: 'in_repo' as const,
    command: 'npm test',
    workingSubDir: '.',
    env: {},
    timeoutSec: 300,
  };
  const config = { ...createDefaultVerificationConfig(), tasks: [task] };

  it.each([
    ['影響以降: 書き換え', { ...config }, base, true],
    ['影響以降: ドロップは対象外', { ...config }, { ...base, outcome: 'dropped_empty' as const }, false],
    [
      'すべて: 次へ統合されるコミットは対象外',
      { ...config, mode: 'all_commits' as const },
      { ...base, outcome: 'squashed_into_next' as const },
      false,
    ],
    ['直接変更のみ: 波及は対象外', { ...config, mode: 'directly_modified_only' as const }, base, false],
    ['手動指定', { ...config, mode: 'manual_selection' as const, manualSelection: [base.origSha] }, base, true],
    ['タスクなし', createDefaultVerificationConfig(), base, false],
  ])('%s', (_name, verification, commit, expected) => {
    expect(isVerificationTarget(commit, verification)).toBe(expected);
  });
});
