import { describe, expect, it } from 'vitest';
import { findHashTokens, ShaPrefixIndex } from '../../../../src/main/domain/hash-reference';
import { inferRepoName, parseSourceUri } from '../../../../src/main/domain/source-uri';
import { findCaseCollisions, windowsPathProblem } from '../../../../src/main/domain/windows-path';

describe('入力 URI の解析（docs/specs/workspace-and-session.md 3.2）', () => {
  it.each([
    ['https://github.com/org/repo.git', 'https'],
    ['git@github.com:org/repo.git', 'ssh'],
    ['ssh://git@example.com:2222/org/repo.git', 'ssh'],
    ['C:\\dev\\my-repo', 'local'],
    ['D:/dev/my-repo', 'local'],
    ['\\\\server\\share\\repo', 'local'],
    ['/home/user/my-repo', 'local'],
    ['file:///home/user/my-repo', 'local'],
  ])('%s は %s として受け付ける', (input, kind) => {
    expect(parseSourceUri(`  ${input} `)).toEqual({ ok: true, kind, uri: input });
  });

  it.each([
    ['', 'EMPTY'],
    ['https://user:token@github.com/org/repo.git', 'HAS_CREDENTIALS'],
    ['https://token@github.com/org/repo.git', 'HAS_CREDENTIALS'],
    ['ssh://git:secret@example.com/repo.git', 'HAS_CREDENTIALS'],
    ['http://example.com/repo.git', 'UNSUPPORTED_SCHEME'],
    ['ftp://example.com/repo.git', 'UNSUPPORTED_SCHEME'],
    ['relative/path', 'RELATIVE_PATH'],
  ])('%s は %s エラー', (input, code) => {
    expect(parseSourceUri(input)).toMatchObject({ ok: false, code });
  });

  it.each([
    ['https://github.com/org/repo.git', 'repo'],
    ['git@github.com:org/my-app.git', 'my-app'],
    ['C:\\dev\\my repo\\', 'my_repo'],
    ['/', 'repo'],
  ])('%s からリポジトリ名 %s を推定する', (input, expected) => {
    expect(inferRepoName(input)).toBe(expected);
  });
});

describe('メッセージ中のハッシュ参照（docs/domain.md 2.2.2）', () => {
  const full = 'abcdef0123456789abcdef0123456789abcdef01';
  const index = new ShaPrefixIndex([
    full,
    'abcdef1111111111111111111111111111111111',
    '1234567aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  ]);

  it('単語境界で区切られた 7〜40 桁の16進文字列を抽出する', () => {
    const tokens = findHashTokens(Buffer.from(`Revert ${full}. fixes abcdef0, see x1234567y and 123456 and ABCDEF0`));
    expect(tokens.map((token) => token.token)).toEqual([full, 'abcdef0']);
  });

  it.each([
    ['abcdef0', { kind: 'unique', sha: full }],
    ['abcdef', { kind: 'ambiguous' }],
    ['1234567', { kind: 'unique', sha: '1234567aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }],
    ['fffffff', { kind: 'not_found' }],
    ['0000000', { kind: 'not_found' }],
  ])('%s の解決結果は %o', (prefix, expected) => {
    expect(index.resolve(prefix)).toEqual(expected);
  });
});

describe('Windows 非互換パス', () => {
  it.each([
    ['src/aux.c', 'RESERVED_NAME'],
    ['CON', 'RESERVED_NAME'],
    ['docs/a:b.md', 'INVALID_CHARACTER'],
    ['dir./file', 'TRAILING_DOT_OR_SPACE'],
    ['src/main.ts', null],
    ['auxiliary/x', null],
  ])('%s → %s', (path, expected) => {
    expect(windowsPathProblem(path)).toBe(expected);
  });

  it('大文字小文字だけが異なるパスの組を返す', () => {
    expect(findCaseCollisions(['README.md', 'readme.md', 'src/a.ts', 'Src/b.ts'])).toEqual([
      ['README.md', 'readme.md'],
    ]);
  });
});
