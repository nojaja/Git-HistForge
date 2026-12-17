import type { DeleteRule, ReplaceRule } from '@shared/types';
import { describe, expect, it } from 'vitest';
import { compileReplaceRules } from '../../../../src/main/domain/replace';
import { TreeTransformer } from '../../../../src/main/domain/tree-transformer';
import { MemoryRepo } from '../../../helpers/memory-repo';

const LFS_POINTER = 'version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 3\n';

/** テスト用の置換ルール。 */
function replace(
  id: string,
  pattern: string,
  replacement: string,
  targets: Partial<ReplaceRule['targets']>,
  extra: Partial<ReplaceRule> = {},
): ReplaceRule {
  return {
    id,
    enabled: true,
    pattern,
    replacement,
    isRegex: false,
    caseSensitive: true,
    targets: { fileContent: false, filePath: false, commitMessage: false, authorCommitter: false, ...targets },
    ...extra,
  };
}

/** ルールからツリー変換器を作る。 */
function transformer(
  repo: MemoryRepo,
  rules: { replace?: ReplaceRule[]; delete?: DeleteRule[]; denylist?: string[] },
): TreeTransformer {
  return new TreeTransformer(repo, {
    compiled: compileReplaceRules(rules.replace ?? []).compiled,
    deleteRules: rules.delete ?? [],
    binaryExtensionDenylist: rules.denylist ?? [],
  });
}

describe('ツリー変換（docs/domain.md 第3節の適用順）', () => {
  it('ルールに該当しないツリーは元の ID のまま変更なしとする', async () => {
    const repo = new MemoryRepo();
    const tree = repo.tree({ 'a.txt': 'a', 'dir/b.txt': 'b' });
    const result = await transformer(repo, {}).transform(tree);
    expect(result).toMatchObject({ origTreeSha: tree, treeSha: tree, changed: false, deleted: [], collisions: [] });
    expect(result.files.map((file) => file.path)).toEqual(['a.txt', 'dir/b.txt']);
  });

  it('削除ルールに一致したファイルを除き、以降の置換を行わない', async () => {
    const repo = new MemoryRepo();
    const tree = repo.tree({ 'keep.txt': 'secret', 'assets/raw/x.bin': 'secret', 'y.bin': 'z' });
    const result = await transformer(repo, {
      delete: [{ id: 'd', enabled: true, kind: 'glob', pattern: '**/*.bin' }],
      replace: [replace('r', 'secret', 'public', { fileContent: true })],
    }).transform(tree);
    expect(result.deleted.map((file) => [file.path, file.ruleId])).toEqual([
      ['assets/raw/x.bin', 'd'],
      ['y.bin', 'd'],
    ]);
    expect(result.treeSha).toBe(repo.tree({ 'keep.txt': 'public' }));
    expect(result.changed).toBe(true);
  });

  it('パス置換でファイル・ディレクトリ名を変え、本文置換の fileGlobFilter は置換後のパスで照合する', async () => {
    const repo = new MemoryRepo();
    const tree = repo.tree({ 'acme/main.ts': 'acme()', 'acme/readme.md': 'acme' });
    const result = await transformer(repo, {
      replace: [
        replace('p', 'acme', 'nova', { filePath: true }),
        replace('c', 'acme', 'nova', { fileContent: true }, { fileGlobFilter: 'nova/*.ts' }),
      ],
    }).transform(tree);
    expect(result.treeSha).toBe(repo.tree({ 'nova/main.ts': 'nova()', 'nova/readme.md': 'acme' }));
    const main = result.files.find((file) => file.origPath === 'acme/main.ts');
    expect(main).toMatchObject({ path: 'nova/main.ts', pathHits: { p: 1 }, contentHits: { c: 1 } });
  });

  it.each([
    ['NUL を含むバイナリ', { 'a.dat': Buffer.from([0x61, 0x00, 0x61]) }, []],
    ['拡張子で除外', { 'a.psd': 'a' }, ['psd']],
    ['シンボリックリンク', { link: { mode: '120000', content: 'a' } }, []],
    ['LFS ポインタ', { 'big.bin': `${LFS_POINTER}a` }, []],
  ] as const)('%s は本文置換しない', async (_title, files, denylist) => {
    const repo = new MemoryRepo();
    const tree = repo.tree(files);
    const result = await transformer(repo, {
      replace: [replace('r', 'a', 'b', { fileContent: true })],
      denylist: [...denylist],
    }).transform(tree);
    expect(result.changed).toBe(false);
  });

  it('Submodule と LFS（ポインタ・.gitattributes の filter=lfs）を検出する', async () => {
    const repo = new MemoryRepo();
    const tree = repo.tree({
      'vendor/lib': { mode: '160000', sha: 'c'.repeat(40) },
      '.gitattributes': '*.psd filter=lfs diff=lfs merge=lfs -text\n',
    });
    const result = await transformer(repo, {}).transform(tree);
    expect(result.findings.submodules).toEqual(['vendor/lib']);
    expect(result.findings.lfs).toBe(true);
  });

  it('同じパスへ写像された異なる内容のファイルは衝突、同一 blob・同一モードは統合する', async () => {
    const repo = new MemoryRepo();
    const rule = [replace('p', 'old', 'new', { filePath: true })];
    const conflicting = repo.tree({ 'old.txt': '1', 'new.txt': '2' });
    expect((await transformer(repo, { replace: rule }).transform(conflicting)).collisions).toEqual([
      { path: 'new.txt', sources: ['new.txt', 'old.txt'] },
    ]);
    const identical = repo.tree({ 'old.txt': 'same', 'new.txt': 'same' });
    const merged = await transformer(repo, { replace: rule }).transform(identical);
    expect(merged.collisions).toEqual([]);
    expect(merged.treeSha).toBe(repo.tree({ 'new.txt': 'same' }));
  });

  it('ファイルとディレクトリが同じパスになる場合も衝突とする', async () => {
    const repo = new MemoryRepo();
    const tree = repo.tree({ 'a.txt': '1', 'b/c.txt': '2' });
    const result = await transformer(repo, { replace: [replace('p', 'a.txt', 'b', { filePath: true })] }).transform(
      tree,
    );
    expect(result.collisions).toEqual([{ path: 'b', sources: ['a.txt', 'b/c.txt'] }]);
  });

  it('不正なパスになる置換（空・先頭 / ・ .. 要素）を検出する', async () => {
    const repo = new MemoryRepo();
    const tree = repo.tree({ 'x/a.txt': '1' });
    const result = await transformer(repo, { replace: [replace('p', 'x/', '../', { filePath: true })] }).transform(
      tree,
    );
    expect(result.findings.invalidRenames).toEqual(['x/a.txt']);
  });

  it('変更のないサブツリーは複数のルートツリー間でキャッシュし、再読み込みしない', async () => {
    const repo = new MemoryRepo();
    const shared = { 'lib/a.txt': 'a', 'lib/b.txt': 'b' };
    const first = repo.tree({ ...shared, 'x.txt': '1' });
    const second = repo.tree({ ...shared, 'x.txt': '2' });
    const subject = transformer(repo, { replace: [replace('r', 'a', 'A', { fileContent: true })] });
    const libSha = repo.tree({ 'a.txt': 'a', 'b.txt': 'b' });
    await subject.transform(first);
    await subject.transform(second);
    expect(repo.readCount.get(libSha)).toBe(1);
    expect(repo.readCount.get(repo.blob('a'))).toBe(1);
  });

  it('非UTF-8 への正規表現適用・Windows 非互換パス・大文字小文字の衝突を報告する', async () => {
    const repo = new MemoryRepo();
    const tree = repo.tree({ 'sjis.txt': Buffer.from([0x93, 0xfa, 0x41]), 'aux.c': 'x', README: 'r', readme: 'r2' });
    const result = await transformer(repo, {
      replace: [replace('r', 'A', 'B', { fileContent: true }, { isRegex: true })],
    }).transform(tree);
    expect(result.findings.nonUtf8Regex).toEqual(['sjis.txt']);
    expect(result.windowsProblems).toEqual([{ path: 'aux.c', problem: 'RESERVED_NAME' }]);
    expect(result.caseCollisions).toEqual([['README', 'readme']]);
  });
});
