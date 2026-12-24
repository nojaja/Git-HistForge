import type { ReplaceRule, RewriteRecipe, VerificationConfig } from '@shared/types';
import { describe, expect, it } from 'vitest';
import { planReplay, type ReplayPlan, selectVerificationTargets } from '../../../../src/main/domain/replay-planner';
import { createDefaultRecipe, createDefaultVerificationConfig } from '../../../../src/main/domain/session-defaults';
import type { SquashGroup } from '../../../../src/main/domain/squash';
import { MemoryRepo } from '../../../helpers/memory-repo';

const SECRET = 'secret.bin';
const DELETE_SECRET = { id: 'del', enabled: true, kind: 'path' as const, pattern: SECRET };

/** 既定レシピに変更を加える。 */
function recipe(overrides: Partial<RewriteRecipe> = {}): RewriteRecipe {
  return { ...createDefaultRecipe(['main']), ...overrides };
}

/** テスト用の置換ルール。 */
function rule(id: string, pattern: string, replacement: string, targets: Partial<ReplaceRule['targets']>): ReplaceRule {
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

/** 計画を実行する。 */
function plan(
  repo: MemoryRepo,
  order: string[],
  overrides: Partial<RewriteRecipe> = {},
  squashGroups: SquashGroup[] = [],
): Promise<ReplayPlan> {
  return planReplay({ reader: repo, order, recipe: recipe(overrides), squashGroups });
}

/** 元コミットごとの [outcome, mapsTo] を取り出す。 */
function outcomes(result: ReplayPlan): Array<[string, string | null]> {
  return result.commits.map((commit) => [commit.outcome, commit.mapsTo]);
}

describe('リプレイ計画（Dry-Run）: 空コミットのドロップ（docs/domain.md 3.3）', () => {
  const repo = new MemoryRepo();
  const c1 = repo.commit({ files: { README: 'r' } });
  const c2 = repo.commit({ files: { README: 'r', [SECRET]: 's1' }, parents: [c1] });
  const c3 = repo.commit({ files: { README: 'r2', [SECRET]: 's1' }, parents: [c2] });
  const c4 = repo.commit({ files: { README: 'r2', [SECRET]: 's2' }, parents: [c3] });
  const c5 = repo.commit({ files: { README: 'r3' }, parents: [c4] });
  const order = [c1, c2, c3, c4, c5];

  it('削除により差分ゼロとなったコミットをドロップし、子は直近の有効な祖先へつなぐ', async () => {
    const result = await plan(repo, order, { deleteRules: [DELETE_SECRET] });
    expect(outcomes(result)).toEqual([
      ['reused', c1],
      ['dropped_empty', c1],
      ['rewritten', c3],
      ['dropped_empty', c3],
      ['rewritten', c5],
    ]);
    expect(result.byOrig.get(c3)?.newParents).toEqual([c1]);
    expect(result.byOrig.get(c5)?.newParents).toEqual([c3]);
    expect(result.warnings).toContainEqual(expect.objectContaining({ code: 'DROPPED_COMMITS', commits: [c2, c4] }));
  });

  it('削除対象パスと、そのパスを含むコミット数（延べ）を集計する', async () => {
    const result = await plan(repo, order, { deleteRules: [DELETE_SECRET] });
    expect(result.deletedPaths).toEqual([{ path: SECRET, ruleIds: ['del'], commits: 3 }]);
  });

  it('自身の差分が削除ルールの影響を受けたコミットだけを直接変更とする', async () => {
    const result = await plan(repo, order, { deleteRules: [DELETE_SECRET] });
    expect(result.commits.filter((commit) => commit.direct).map((commit) => commit.origSha)).toEqual([c2, c4, c5]);
    expect(result.byOrig.get(c5)?.changes).toMatchObject({ deletions: true, content: false, parents: true });
  });

  it('空コミットを保持する設定ではドロップしない', async () => {
    const result = await plan(repo, order, { deleteRules: [DELETE_SECRET], emptyCommitPolicy: 'keep' });
    expect(result.commits.map((commit) => commit.outcome)).toEqual([
      'reused',
      'rewritten',
      'rewritten',
      'rewritten',
      'rewritten',
    ]);
  });

  it('元から空のコミットは保持するが、親がドロップされた場合はドロップする', async () => {
    const r = new MemoryRepo();
    const e1 = r.commit({ files: { a: '1' } });
    const e2 = r.commit({ files: { a: '1' }, parents: [e1], message: 'originally empty' });
    const e3 = r.commit({ files: { a: '1', [SECRET]: 'x' }, parents: [e2] });
    const e4 = r.commit({ files: { a: '1', [SECRET]: 'x' }, parents: [e3], message: 'originally empty after dropped' });
    const result = await plan(r, [e1, e2, e3, e4], { deleteRules: [DELETE_SECRET] });
    expect(outcomes(result)).toEqual([
      ['reused', e1],
      ['reused', e2],
      ['dropped_empty', e2],
      ['dropped_empty', e2],
    ]);
  });

  it('ルートコミットの生成ツリーが空になった場合はドロップし、対応先は null とする', async () => {
    const r = new MemoryRepo();
    const root = r.commit({ files: { [SECRET]: 'x' } });
    const next = r.commit({ files: { [SECRET]: 'x', a: '1' }, parents: [root] });
    const result = await plan(r, [root, next], { deleteRules: [DELETE_SECRET] });
    expect(outcomes(result)).toEqual([
      ['dropped_empty', null],
      ['rewritten', next],
    ]);
    expect(result.byOrig.get(next)?.newParents).toEqual([]);
  });
});

describe('リプレイ計画: 縮退マージ（docs/domain.md 2.2.1）', () => {
  it('一方の親がすべてドロップされて冗長になった親を除き、差分ゼロなら剪定する', async () => {
    const r = new MemoryRepo();
    const base = r.commit({ files: { a: '1' } });
    const side = r.commit({ files: { a: '1', [SECRET]: 'x' }, parents: [base] });
    const main = r.commit({ files: { a: '2' }, parents: [base] });
    const merge = r.commit({ files: { a: '2', [SECRET]: 'x' }, parents: [main, side] });
    const result = await plan(r, [base, side, main, merge], { deleteRules: [DELETE_SECRET] });
    expect(result.byOrig.get(merge)).toMatchObject({ outcome: 'dropped_empty', mapsTo: main, becameNonMerge: true });
  });

  it('非マージ化して差分があれば非マージコミットとして残し、警告する', async () => {
    const r = new MemoryRepo();
    const base = r.commit({ files: { a: '1' } });
    const side = r.commit({ files: { a: '1', [SECRET]: 'x' }, parents: [base] });
    const main = r.commit({ files: { a: '2' }, parents: [base] });
    const merge = r.commit({ files: { a: '3', [SECRET]: 'x' }, parents: [main, side] });
    const result = await plan(r, [base, side, main, merge], { deleteRules: [DELETE_SECRET] });
    expect(result.byOrig.get(merge)).toMatchObject({ outcome: 'rewritten', newParents: [main], becameNonMerge: true });
    expect(result.byOrig.get(merge)?.changes.degenerateParentsTrimmed).toBe(true);
    expect(result.warnings).toContainEqual(
      expect.objectContaining({ code: 'MERGE_BECOMES_NON_MERGE', commits: [merge] }),
    );
  });

  it('元から冗長な親を持つマージ（--no-ff）は保持する', async () => {
    const r = new MemoryRepo();
    const n0 = r.commit({ files: { a: '1' } });
    const n1 = r.commit({ files: { a: '2' }, parents: [n0] });
    const noff = r.commit({ files: { a: '2' }, parents: [n0, n1] });
    const result = await plan(r, [n0, n1, noff], { deleteRules: [DELETE_SECRET] });
    expect(result.byOrig.get(noff)).toMatchObject({ outcome: 'reused', newParents: [n0, n1], becameNonMerge: false });
  });
});

describe('リプレイ計画: Squash（docs/domain.md 3.2）', () => {
  it('統合グループを1コミットにまとめ、親は起点の親、子は統合後コミットへつなぐ', async () => {
    const r = new MemoryRepo();
    const a = r.commit({ files: { f: '1' } });
    const b = r.commit({ files: { f: '2' }, parents: [a] });
    const c = r.commit({ files: { f: '3' }, parents: [b] });
    const d = r.commit({ files: { f: '4' }, parents: [c] });
    const result = await plan(r, [a, b, c, d], {}, [{ members: [b, c], final: c }]);
    expect(outcomes(result)).toEqual([
      ['reused', a],
      ['squashed_into_next', c],
      ['squash_result', c],
      ['rewritten', d],
    ]);
    expect(result.byOrig.get(c)).toMatchObject({ newParents: [a], direct: true });
  });

  it('統合結果が差分ゼロなら空コミット設定に従ってドロップする', async () => {
    const r = new MemoryRepo();
    const a = r.commit({ files: { f: '1' } });
    const b = r.commit({ files: { f: '1', x: 'tmp' }, parents: [a] });
    const c = r.commit({ files: { f: '1' }, parents: [b] });
    const dropped = await plan(r, [a, b, c], {}, [{ members: [b, c], final: c }]);
    expect(outcomes(dropped)).toEqual([
      ['reused', a],
      ['dropped_empty', a],
      ['dropped_empty', a],
    ]);
    const kept = await plan(r, [a, b, c], { emptyCommitPolicy: 'keep' }, [{ members: [b, c], final: c }]);
    expect(kept.byOrig.get(c)?.outcome).toBe('squash_result');
  });
});

describe('リプレイ計画: メタデータ・署名・旧ハッシュ参照', () => {
  it('人名・メールの置換と個別編集はメタデータの直接変更になる', async () => {
    const r = new MemoryRepo();
    const a = r.commit({ files: { f: '1' }, author: 'Old Name <old@example.com>' });
    const b = r.commit({ files: { f: '2' }, parents: [a] });
    const byRule = await plan(r, [a, b], {
      replaceRules: [rule('n', 'Old Name', 'New Name', { authorCommitter: true })],
    });
    expect(byRule.commits.map((commit) => [commit.direct, commit.changes.metadata])).toEqual([
      [true, true],
      [false, false],
    ]);
    const byEdit = await plan(r, [a, b], { commitEdits: { [b]: { message: 'edited\n' } } });
    expect(byEdit.commits.map((commit) => commit.outcome)).toEqual(['reused', 'rewritten']);
    expect(byEdit.byOrig.get(b)?.direct).toBe(true);
  });

  it('署名付きコミットは影響がなくても書き換わり（署名破棄）、子孫の親が変わる', async () => {
    const r = new MemoryRepo();
    const a = r.commit({ files: { f: '1' }, signed: true });
    const b = r.commit({ files: { f: '2' }, parents: [a] });
    const result = await plan(r, [a, b]);
    expect(result.byOrig.get(a)).toMatchObject({ outcome: 'rewritten', signatureDropped: true, direct: false });
    expect(result.byOrig.get(b)).toMatchObject({ outcome: 'rewritten', direct: false });
    expect(result.byOrig.get(b)?.changes.parents).toBe(true);
  });

  it('メッセージ中の旧ハッシュを解決し、解決できないものを理由付きで警告する', async () => {
    const r = new MemoryRepo();
    const a = r.commit({ files: { f: '1', [SECRET]: 'x' } });
    const dropped = r.commit({ files: { f: '1', [SECRET]: 'y' }, parents: [a] });
    const b = r.commit({
      files: { f: '2', [SECRET]: 'y' },
      parents: [dropped],
      message: `Revert ${a.slice(0, 7)}; see ${dropped.slice(0, 10)} and deadbee1234`,
    });
    const result = await plan(r, [a, dropped, b], { deleteRules: [DELETE_SECRET] });
    expect(result.byOrig.get(b)?.changes.metadata).toBe(true);
    expect(result.byOrig.get(b)?.direct).toBe(false);
    const unresolved = result.warnings.filter((warning) => warning.code === 'UNRESOLVED_HASH');
    expect(unresolved).toEqual([
      expect.objectContaining({ commit: b, token: dropped.slice(0, 10), reason: 'dropped' }),
      expect.objectContaining({ commit: b, token: 'deadbee1234', reason: 'not_found' }),
    ]);
  });

  it('旧ハッシュ書き換えを無効にするとメッセージは変わらない', async () => {
    const r = new MemoryRepo();
    const a = r.commit({ files: { f: '1', [SECRET]: 'x' } });
    const b = r.commit({ files: { f: '2', [SECRET]: 'x' }, parents: [a], message: `see ${a.slice(0, 8)}` });
    const result = await plan(r, [a, b], { deleteRules: [DELETE_SECRET], rewriteCommitHashesInMessages: false });
    expect(result.byOrig.get(b)?.changes.metadata).toBe(false);
  });
});

describe('リプレイ計画: 置換のヒットと警告', () => {
  it('置換がヒットしたコミット・ファイル・ルールごとの件数を集計する', async () => {
    const r = new MemoryRepo();
    const fileA = 'src/a.ts';
    const fileB = 'src/b.ts';
    const a = r.commit({ files: { [fileA]: 'acme acme' } });
    const b = r.commit({ files: { [fileA]: 'acme acme', [fileB]: 'acme' }, parents: [a] });
    const result = await plan(r, [a, b], { replaceRules: [rule('c', 'acme', 'nova', { fileContent: true })] });
    for (const [sha, path] of [
      [a, fileA],
      [b, fileB],
    ] as const) {
      expect(result.byOrig.get(sha)).toMatchObject({
        replacementRuleNumbers: [1],
        changedFiles: [{ path, kinds: ['content'], replacement: { oldPath: path, path, contentRuleNumbers: [1] } }],
      });
    }
    expect(result.ruleHits).toEqual({ c: { commits: 2, occurrences: 3 } });
  });

  it('パス置換による衝突を警告する', async () => {
    const r = new MemoryRepo();
    const a = r.commit({ files: { 'old.txt': '1', 'new.txt': '2' } });
    const result = await plan(r, [a], { replaceRules: [rule('p', 'old', 'new', { filePath: true })] });
    expect(result.warnings).toContainEqual(
      expect.objectContaining({ code: 'PATH_COLLISION', commit: a, path: 'new.txt', sources: ['new.txt', 'old.txt'] }),
    );
  });
});

describe('検証対象の選択（docs/specs/verification-tasks.md 第2節）', () => {
  const r = new MemoryRepo();
  const a = r.commit({ files: { f: '1' } });
  const b = r.commit({ files: { f: '1', [SECRET]: 'x' }, parents: [a] });
  const c = r.commit({ files: { f: '2', [SECRET]: 'x' }, parents: [b] });
  const d = r.commit({ files: { f: '3', [SECRET]: 'y' }, parents: [c] });
  const tasks: VerificationConfig['tasks'] = [
    {
      id: 't',
      name: 'test',
      enabled: true,
      sourceType: 'in_repo',
      command: 'npm test',
      workingSubDir: '.',
      env: {},
      timeoutSec: 300,
    },
  ];

  it.each<[VerificationConfig['mode'], string[], string[]]>([
    ['impacted_and_descendants', [], ['c', 'd']],
    ['directly_modified_only', [], ['d']],
    ['all_commits', [], ['a', 'c', 'd']],
    ['manual_selection', ['a', 'b'], ['a']],
  ])('%s モードの対象コミット', async (mode, manual, expected) => {
    const ids: Record<string, string> = { a, b, c, d };
    const result = await planReplay({
      reader: r,
      order: [a, b, c, d],
      recipe: recipe({ deleteRules: [DELETE_SECRET] }),
      squashGroups: [],
    });
    const config: VerificationConfig = {
      ...createDefaultVerificationConfig(),
      mode,
      manualSelection: manual.map((key) => ids[key] as string),
      tasks,
    };
    expect(selectVerificationTargets(result, config)).toEqual(expected.map((key) => ids[key]));
  });

  it('有効な検証タスクがなければ対象なし', async () => {
    const result = await planReplay({ reader: r, order: [a, b], recipe: recipe(), squashGroups: [] });
    expect(selectVerificationTargets(result, { ...createDefaultVerificationConfig(), mode: 'all_commits' })).toEqual(
      [],
    );
  });
});
