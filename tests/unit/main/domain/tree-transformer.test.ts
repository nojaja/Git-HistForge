import type { DeleteRule, ReplaceRule } from '@shared/types';
import { describe, expect, it } from 'vitest';
import { compileReplaceRules } from '../../../../src/main/domain/replace';
import { TreeTransformer } from '../../../../src/main/domain/tree-transformer';
import { type MemoryFile, MemoryRepo } from '../../../helpers/memory-repo';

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

  it.each<[string, Record<string, MemoryFile>, [string, string], { path: string; sources: string[] }]>([
    [
      'ファイルとディレクトリが同じパスになる',
      { 'a.txt': '1', 'b/c.txt': '2' },
      ['a.txt', 'b'],
      { path: 'b', sources: ['a.txt', 'b/c.txt'] },
    ],
    [
      '同じ内容でもモードが異なるファイルが同じパスになる',
      { 'old.sh': { mode: '100755', content: 'x' }, 'new.sh': 'x' },
      ['old', 'new'],
      { path: 'new.sh', sources: ['new.sh', 'old.sh'] },
    ],
  ])('%s場合も衝突とする', async (_title, files, [from, to], collision) => {
    const repo = new MemoryRepo();
    const result = await transformer(repo, { replace: [replace('p', from, to, { filePath: true })] }).transform(
      repo.tree(files),
    );
    expect(result.collisions).toEqual([collision]);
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

describe('ツリー変換: 注意事項・キャッシュ・衝突の詳細', () => {
  const NO_FINDINGS = { submodules: [], lfs: false, nonUtf8Regex: [], invalidRenames: [], nonUtf8Names: [] };

  it('注意事項のない通常のツリーは、すべての注意事項が空になる', async () => {
    const repo = new MemoryRepo();
    const tree = repo.tree({ 'a.txt': 'a', 'b.dat': Buffer.from([0x61, 0x00]) });
    const result = await transformer(repo, { replace: [replace('r', 'a', 'b', { fileContent: true })] }).transform(
      tree,
    );
    expect(result.findings).toEqual(NO_FINDINGS);
  });

  it('サブディレクトリの注意事項（非UTF-8 名・非UTF-8 への正規表現・不正なパス置換）を集める', async () => {
    const repo = new MemoryRepo();
    const tree = repo.tree({
      'top\uFFFD.txt': 'x',
      'dir/bad\uFFFD.txt': 'x',
      'dir/sjis.txt': Buffer.from([0x93, 0xfa, 0x41]),
      'dir/x/a.txt': '1',
    });
    const result = await transformer(repo, {
      replace: [
        replace('r', 'A', 'B', { fileContent: true }, { isRegex: true }),
        replace('p', 'x/', '../', { filePath: true }),
      ],
    }).transform(tree);
    expect(result.findings).toEqual({
      ...NO_FINDINGS,
      nonUtf8Regex: ['dir/sjis.txt'],
      invalidRenames: ['dir/x/a.txt'],
      nonUtf8Names: ['dir/bad\uFFFD.txt', 'top\uFFFD.txt'],
    });
  });

  it('置換で空のパス要素ができる場合は不正なパス置換として元のパスに残す', async () => {
    const repo = new MemoryRepo();
    const tree = repo.tree({ 'x/a.txt': '1' });
    const result = await transformer(repo, { replace: [replace('p', 'a.txt', '', { filePath: true })] }).transform(
      tree,
    );
    expect(result.findings.invalidRenames).toEqual(['x/a.txt']);
    expect(result.files.map((file) => file.path)).toEqual(['x/a.txt']);
  });

  it('パスのヒット件数はヒットしたルールだけを持つ', async () => {
    const repo = new MemoryRepo();
    const tree = repo.tree({ 'old.txt': '1' });
    const result = await transformer(repo, {
      replace: [replace('p', 'old', 'new', { filePath: true }), replace('q', 'zzz', 'y', { filePath: true })],
    }).transform(tree);
    expect(result.files[0]?.pathHits).toEqual({ p: 1 });
  });

  it('LFS ポインタとサブディレクトリの .gitattributes の filter=lfs を本文置換の対象でも検出する', async () => {
    const repo = new MemoryRepo();
    const rules = { replace: [replace('r', 'zzz', 'y', { fileContent: true })] };
    const pointer = await transformer(repo, rules).transform(repo.tree({ 'big.bin': LFS_POINTER }));
    expect(pointer.findings.lfs).toBe(true);
    const attributes = await transformer(repo, {}).transform(repo.tree({ 'sub/.gitattributes': '*.psd filter=lfs\n' }));
    expect(attributes.findings.lfs).toBe(true);
    const plain = await transformer(repo, {}).transform(repo.tree({ 'sub/x.gitattributes': '*.psd filter=lfs\n' }));
    expect(plain.findings.lfs).toBe(false);
  });

  it('本文置換ルールがなければ通常ファイルの blob を読まない', async () => {
    const repo = new MemoryRepo();
    const tree = repo.tree({ 'a.txt': 'unread' });
    await transformer(repo, {}).transform(tree);
    expect(repo.readCount.get(repo.blob('unread'))).toBeUndefined();
  });

  it('別のディレクトリにある同名・同内容のファイルは blob の変換結果を共有する', async () => {
    const repo = new MemoryRepo();
    const tree = repo.tree({ 'a/x.txt': 'acme', 'b/x.txt': 'acme' });
    const result = await transformer(repo, {
      replace: [replace('r', 'acme', 'nova', { fileContent: true })],
    }).transform(tree);
    expect(repo.readCount.get(repo.blob('acme'))).toBe(1);
    expect(result.treeSha).toBe(repo.tree({ 'a/x.txt': 'nova', 'b/x.txt': 'nova' }));
  });

  it('衝突はパス順に並べ、ディレクトリと重なったファイルは生成ツリーから除く', async () => {
    const repo = new MemoryRepo();
    const tree = repo.tree({ 'z.txt': '1', 'b/c.txt': '2', 'yold.txt': '3', 'ynew.txt': '4' });
    const result = await transformer(repo, {
      replace: [replace('p', 'z.txt', 'b', { filePath: true }), replace('q', 'yold', 'ynew', { filePath: true })],
    }).transform(tree);
    expect(result.collisions).toEqual([
      { path: 'b', sources: ['b/c.txt', 'z.txt'] },
      { path: 'ynew.txt', sources: ['ynew.txt', 'yold.txt'] },
    ]);
    expect(result.treeSha).toBe(repo.tree({ 'b/c.txt': '2', 'ynew.txt': '4' }));
  });
});
