import { describe, expect, it } from 'vitest';
import { EMPTY_TREE_SHA, type TreeEntry } from '../../../../src/main/domain/git-object';
import { diffTreePaths, walkTreeDiff } from '../../../../src/main/domain/tree-diff';
import { MemoryRepo } from '../../../helpers/memory-repo';

type Change = [path: string, before: string | null, after: string | null];

/**
 * 変更を「パス・前後のモード」の一覧で集める。
 * @param repo リポジトリ
 * @param before 前の tree
 * @param after 後の tree
 * @returns パス順の変更一覧
 */
async function changes(repo: MemoryRepo, before: string | null, after: string | null): Promise<Change[]> {
  const out: Change[] = [];
  const modeOf = (entry: TreeEntry | undefined): string | null => entry?.mode ?? null;
  await walkTreeDiff(repo, before, after, (path, a, b) => out.push([path, modeOf(a), modeOf(b)]));
  return out.sort((x, y) => x[0].localeCompare(y[0]));
}

describe('tree の差分', () => {
  it('同じ tree なら何も読まずに差分なし', async () => {
    const repo = new MemoryRepo();
    const tree = repo.tree({ 'a.txt': 'a' });
    repo.readCount.clear();
    expect(await diffTreePaths(repo, tree, tree)).toEqual(new Set());
    expect(repo.readCount.size).toBe(0);
  });

  it('null・空 tree は中身なしとして読まずに扱う', async () => {
    const repo = new MemoryRepo();
    const tree = repo.tree({ 'a.txt': 'a', 'dir/b.txt': 'b' });
    expect(await changes(repo, null, tree)).toEqual([
      ['a.txt', null, '100644'],
      ['dir/b.txt', null, '100644'],
    ]);
    expect(await changes(repo, tree, EMPTY_TREE_SHA)).toEqual([
      ['a.txt', '100644', null],
      ['dir/b.txt', '100644', null],
    ]);
    expect(repo.readCount.get(EMPTY_TREE_SHA)).toBeUndefined();
  });

  it('追加・変更・削除・モードだけの変更を、入れ子のパスで返す', async () => {
    const repo = new MemoryRepo();
    const before = repo.tree({ 'keep.txt': 'k', 'edit.txt': 'v1', 'gone.txt': 'g', 'run.sh': 's', 'd/e/f.txt': 'f1' });
    const after = repo.tree({
      'keep.txt': 'k',
      'edit.txt': 'v2',
      'new.txt': 'n',
      'run.sh': { mode: '100755', content: 's' },
      'd/e/f.txt': 'f2',
    });
    expect(await changes(repo, before, after)).toEqual([
      ['d/e/f.txt', '100644', '100644'],
      ['edit.txt', '100644', '100644'],
      ['gone.txt', '100644', null],
      ['new.txt', null, '100644'],
      ['run.sh', '100644', '100755'],
    ]);
  });

  it('ファイルがディレクトリに置き換わると、ファイルの削除と中身の追加になる', async () => {
    const repo = new MemoryRepo();
    const before = repo.tree({ x: 'file', 'link.txt': { mode: '120000', content: 'target' } });
    const after = repo.tree({ 'x/y.txt': 'y', 'link.txt/z.txt': 'z' });
    expect(await changes(repo, before, after)).toEqual([
      ['link.txt', '120000', null],
      ['link.txt/z.txt', null, '100644'],
      ['x', '100644', null],
      ['x/y.txt', null, '100644'],
    ]);
  });

  it('変わっていないサブディレクトリは読まない', async () => {
    const repo = new MemoryRepo();
    const shared = repo.tree({ 'same.txt': 's' });
    const before = repo.tree({ 'top.txt': '1', lib: { mode: '40000', sha: shared } });
    const after = repo.tree({ 'top.txt': '2', lib: { mode: '40000', sha: shared } });
    repo.readCount.clear();
    expect(await diffTreePaths(repo, before, after)).toEqual(new Set(['top.txt']));
    expect(repo.readCount.get(shared)).toBeUndefined();
  });

  it.each<[string, (repo: MemoryRepo) => string]>([
    ['存在しない', () => 'f'.repeat(40)],
    ['tree でない', (repo) => repo.blob('not a tree')],
  ])('%s オブジェクトは理由付きで失敗する', async (_name, make) => {
    const repo = new MemoryRepo();
    const sha = make(repo);
    await expect(diffTreePaths(repo, null, sha)).rejects.toThrow(`tree オブジェクトを読み出せません: ${sha}`);
  });
});
