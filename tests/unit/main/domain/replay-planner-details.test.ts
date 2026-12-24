import type { PlannedCommit, ReplaceRule, RewriteRecipe, SquashDirective } from '@shared/types';
import { describe, expect, it } from 'vitest';
import { parseCommit } from '../../../../src/main/domain/commit-object';
import { planReplay, ReplayPlanner, type ReplayPlan } from '../../../../src/main/domain/replay-planner';
import { createDefaultRecipe } from '../../../../src/main/domain/session-defaults';
import type { SquashGroup } from '../../../../src/main/domain/squash';
import { MemoryRepo } from '../../../helpers/memory-repo';

const SECRET = 'secret.bin';
const DELETE_SECRET = { id: 'del', enabled: true, kind: 'path' as const, pattern: SECRET };
const NO_CHANGES: PlannedCommit['changes'] = {
  deletions: false,
  paths: false,
  content: false,
  metadata: false,
  parents: false,
  degenerateParentsTrimmed: false,
};

/** 既定レシピに変更を加える。 */
function recipe(overrides: Partial<RewriteRecipe> = {}): RewriteRecipe {
  return { ...createDefaultRecipe(['main']), ...overrides };
}

/** 計画を実行する。 */
function plan(
  repo: MemoryRepo,
  order: string[],
  overrides: Partial<RewriteRecipe> = {},
  squashGroups: SquashGroup[] = [],
): Promise<ReplayPlan> {
  return planReplay({ reader: repo, order, recipe: recipe(overrides), squashGroups });
}

/** 計画済みコミットを取り出す（なければ例外）。 */
function entryOf(result: ReplayPlan, sha: string): PlannedCommit {
  const entry = result.byOrig.get(sha);
  if (!entry) throw new Error(`計画されていません: ${sha}`);
  return entry;
}

/** 置換ルール（既定はメッセージ置換）。 */
function rule(
  id: string,
  pattern: string,
  replacement: string,
  targets: Partial<ReplaceRule['targets']> = { commitMessage: true },
): ReplaceRule {
  return {
    id,
    enabled: true,
    pattern,
    replacement,
    isRegex: false,
    caseSensitive: true,
    targets: { fileContent: false, filePath: false, commitMessage: false, authorCommitter: false, ...targets },
  };
}

/** Squash 指定。 */
function squash(commit: string, into: string, extra: Partial<SquashDirective> = {}): SquashDirective {
  return { commit, into, metadataFrom: 'B', message: null, ...extra };
}

describe('リプレイ計画の詳細: 復元とドロップの記録', () => {
  it('確定済みコミットを復元すると、変化なし・直接変更なしの計画として登録する', async () => {
    const repo = new MemoryRepo();
    const a = repo.commit({ files: { f: '1' } });
    const b = repo.commit({ files: { f: '2' }, parents: [a] });
    const target = new ReplayPlanner({ reader: repo, order: [a, b], recipe: recipe(), squashGroups: [] });
    await target.restore({
      origSha: b,
      outcome: 'rewritten',
      mapsTo: b,
      newSha: 'f'.repeat(40),
      newTreeSha: 'e'.repeat(40),
      newParents: [a],
    });
    expect(target.entryOf(b)).toEqual({
      origSha: b,
      outcome: 'rewritten',
      mapsTo: b,
      newSha: 'f'.repeat(40),
      newTreeSha: 'e'.repeat(40),
      newParents: [a],
      index: 1,
      changes: NO_CHANGES,
      direct: false,
      becameNonMerge: false,
      signatureDropped: false,
      changedFiles: [],
    });
  });

  it('ドロップした署名付きコミットは署名破棄として扱わず、置換ヒットがなければルール番号を持たない', async () => {
    const repo = new MemoryRepo();
    const a = repo.commit({ files: { f: '1' } });
    const b = repo.commit({ files: { f: '1', [SECRET]: 'x' }, parents: [a], signed: true });
    const result = await plan(repo, [a, b], { deleteRules: [DELETE_SECRET] });
    expect(entryOf(result, b)).toEqual({
      origSha: b,
      index: 1,
      outcome: 'dropped_empty',
      mapsTo: a,
      newSha: a,
      newTreeSha: entryOf(result, a).newTreeSha,
      newParents: [a],
      becameNonMerge: false,
      signatureDropped: false,
      changes: { ...NO_CHANGES, deletions: true },
      direct: true,
      changedFiles: [{ path: SECRET, kinds: ['deleted'], deletedBlob: repo.blob('x') }],
    });
  });

  it('元のコミットで消えたファイルは、親で削除ルールが消した blob を削除前の内容とする', async () => {
    const repo = new MemoryRepo();
    const a = repo.commit({ files: { f: '1', [SECRET]: 'old' } });
    const b = repo.commit({ files: { f: '2' }, parents: [a] });
    const result = await plan(repo, [a, b], { deleteRules: [DELETE_SECRET] });
    expect(entryOf(result, b).changedFiles).toEqual([
      { path: SECRET, kinds: ['deleted'], deletedBlob: repo.blob('old') },
    ]);
  });

  it('削除したサブモジュールは削除前の blob を持たない', async () => {
    const repo = new MemoryRepo();
    const a = repo.commit({ files: { f: '1' } });
    const b = repo.commit({ files: { f: '1', sub: { mode: '160000', sha: 'a'.repeat(40) } }, parents: [a] });
    const result = await plan(repo, [a, b], {
      deleteRules: [{ id: 'sub', enabled: true, kind: 'path', pattern: 'sub' }],
    });
    expect(entryOf(result, b).changedFiles).toEqual([{ path: 'sub', kinds: ['deleted'], deletedBlob: null }]);
  });

  it('置換ヒットのない後続コミットのファイルには置換の詳細を付けない', async () => {
    const repo = new MemoryRepo();
    const a = repo.commit({ files: { f: 'acme' } });
    const b = repo.commit({ files: { f: 'plain' }, parents: [a] });
    const result = await plan(repo, [a, b], {
      replaceRules: [rule('c', 'acme', 'nova', { fileContent: true })],
    });
    expect(entryOf(result, b).changedFiles).toEqual([{ path: 'f', kinds: ['content'] }]);
  });
});

describe('リプレイ計画の詳細: 空コミットとマージ', () => {
  it('元から空のルートコミットは保持する', async () => {
    const repo = new MemoryRepo();
    const a = repo.commit({ files: {} });
    const result = await plan(repo, [a]);
    expect(entryOf(result, a).outcome).toBe('reused');
  });

  it('生成ツリーが空になったマージコミットはドロップしない', async () => {
    const repo = new MemoryRepo();
    const a = repo.commit({ files: { f: '1' } });
    const b = repo.commit({ files: { g: '1' } });
    const m = repo.commit({ files: { [SECRET]: 'x' }, parents: [a, b] });
    const result = await plan(repo, [a, b, m], { deleteRules: [DELETE_SECRET] });
    expect(entryOf(result, m)).toMatchObject({ outcome: 'rewritten', newParents: [a, b] });
  });

  it('片方の親がドロップされて非マージ化したコミットは、ツリーが同じでも親の変化で書き換わる', async () => {
    const repo = new MemoryRepo();
    const a = repo.commit({ files: { f: '1' } });
    const b = repo.commit({ files: { f: '1', [SECRET]: 'x' }, parents: [a] });
    const m = repo.commit({ files: { f: '2' }, parents: [a, b] });
    const result = await plan(repo, [a, b, m], { deleteRules: [DELETE_SECRET] });
    expect(entryOf(result, m)).toMatchObject({
      outcome: 'rewritten',
      newParents: [a],
      becameNonMerge: true,
      changes: { parents: true, degenerateParentsTrimmed: true },
    });
  });

  it('メッセージ置換のヒットもルールごとの件数に数える', async () => {
    const repo = new MemoryRepo();
    const a = repo.commit({ files: { f: '1' }, message: 'acme and acme' });
    const result = await plan(repo, [a], { replaceRules: [rule('m', 'acme', 'nova')] });
    expect(result.ruleHits).toEqual({ m: { commits: 1, occurrences: 2 } });
    expect(entryOf(result, a).replacementRuleNumbers).toEqual([1]);
  });
});

describe('リプレイ計画の詳細: Squash', () => {
  const repo = new MemoryRepo();
  const a = repo.commit({ files: { f: '1' } });
  const b = repo.commit({ files: { f: '2' }, parents: [a], author: 'First <first@example.com>', message: 'one\n\n' });
  const c = repo.commit({
    files: { f: '3' },
    parents: [b],
    author: 'Middle <middle@example.com>',
    message: 'two acme',
    signed: true,
  });
  const d = repo.commit({ files: { f: '4' }, parents: [c], author: 'Last <last@example.com>', message: 'three' });
  const order = [a, b, c, d];
  const group: SquashGroup = { members: [b, c, d], final: d };

  /** Squash 結果のコミットを読み取る。 */
  async function squashedCommit(overrides: Partial<RewriteRecipe>): Promise<ReturnType<typeof parseCommit>> {
    const commits: Buffer[] = [];
    const sink = { add: (type: string, _sha: string, content: Buffer) => type === 'commit' && commits.push(content) };
    await planReplay({ reader: repo, order, recipe: recipe(overrides), squashGroups: [group], sink });
    const [content] = commits;
    if (!content) throw new Error('コミットが書き込まれていません');
    return parseCommit(content);
  }

  it('既定では最後のコミットのメタデータを使い、メッセージは末尾の改行を除いて空行区切りで連結する', async () => {
    const parsed = await squashedCommit({ squashes: [squash(c, b), squash(d, c)] });
    expect(parsed.author.name).toBe('Last');
    expect(parsed.message.toString('utf8')).toBe('one\n\ntwo acme\n\nthree\n');
  });

  it('統合後コミットの指定に従い、最初のコミットのメタデータと指定メッセージを使う', async () => {
    const parsed = await squashedCommit({
      squashes: [
        squash(c, b, { metadataFrom: 'B', message: 'other' }),
        squash(d, c, { metadataFrom: 'A', message: 'given' }),
      ],
    });
    expect(parsed.author.name).toBe('First');
    expect(parsed.message.toString('utf8')).toBe('given');
  });

  it('統合結果の記録は、メタデータと親の変化を持つ直接変更とし、署名破棄はメンバーごとに記録する', async () => {
    const result = await plan(repo, order, { replaceRules: [rule('m', 'acme', 'nova')] }, [group]);
    expect(result.commits.map((commit) => [commit.outcome, commit.signatureDropped, commit.becameNonMerge])).toEqual([
      ['reused', false, false],
      ['squashed_into_next', false, false],
      ['squashed_into_next', true, false],
      ['squash_result', false, false],
    ]);
    expect(entryOf(result, d)).toMatchObject({
      changes: { ...NO_CHANGES, metadata: true, parents: true },
      direct: true,
      replacementRuleNumbers: [1],
    });
    expect(result.ruleHits).toEqual({ m: { commits: 1, occurrences: 1 } });
  });

  it('メンバーの一部だけが元から空なら、統合結果が親と同じツリーのときドロップする', async () => {
    const r = new MemoryRepo();
    const p = r.commit({ files: { f: '1' } });
    const empty = r.commit({ files: { f: '1' }, parents: [p] });
    const secret = r.commit({ files: { f: '1', [SECRET]: 'x' }, parents: [empty] });
    const result = await plan(r, [p, empty, secret], { deleteRules: [DELETE_SECRET] }, [
      { members: [empty, secret], final: secret },
    ]);
    expect(result.commits.map((commit) => commit.outcome)).toEqual(['reused', 'dropped_empty', 'dropped_empty']);
  });
  it('Squash の前に読み込んだメンバーは読み込み直さず、削除したコミット数を二重に数えない', async () => {
    const r = new MemoryRepo();
    const p = r.commit({ files: { f: '1', [SECRET]: 'x' } });
    const b = r.commit({ files: { f: '2', [SECRET]: 'x' }, parents: [p] });
    const c = r.commit({ files: { f: '3', [SECRET]: 'x' }, parents: [b] });
    const result = await plan(r, [p, b, c], { deleteRules: [DELETE_SECRET] }, [{ members: [b, c], final: c }]);
    expect(result.deletedPaths.map((summary) => [summary.path, summary.commits])).toEqual([[SECRET, 3]]);
  });

  it('第1親でだけ名前が変わったファイルを削除したコミットは、パスの変更として記録する', async () => {
    const r = new MemoryRepo();
    const a = r.commit({ files: { f: '1', 'old.txt': 'x' } });
    const b = r.commit({ files: { f: '1' }, parents: [a] });
    const result = await plan(r, [a, b], { replaceRules: [rule('mv', 'old', 'new', { filePath: true })] });
    expect(entryOf(result, b).changes.paths).toBe(true);
    expect(entryOf(result, b).changedFiles.map((file) => [file.path, file.kinds])).toEqual([['old.txt', ['renamed']]]);
  });
});
