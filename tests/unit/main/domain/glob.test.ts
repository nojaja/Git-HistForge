import type { DeleteRule } from '@shared/types';
import { describe, expect, it } from 'vitest';
import {
  createDeleteMatcher,
  createGlobMatcher,
  validateDeleteRule,
  validatePathPattern,
} from '../../../../src/shared/git-glob';

/** テスト用の削除ルールを生成する。 */
function del(id: string, kind: DeleteRule['kind'], pattern: string, enabled = true): DeleteRule {
  return { id, kind, pattern, enabled };
}

const SECRET_PSD = 'assets/raw/secret.psd';

/** picomatch が解釈できない（長さの上限を超える）パターン。 */
const TOO_LONG_GLOB = 'a'.repeat(70_000);

describe('glob 照合（docs/domain.md 3.1.1）', () => {
  it.each([
    ['**/*.bin', 'a/b/c.bin', true],
    ['**/*.bin', 'c.bin', true],
    ['**/*.bin', '.cache/x.bin', true],
    ['*.bin', 'a/c.bin', false],
    ['*.bin', 'c.bin', true],
    ['build-cache/**', 'build-cache/a/b.o', true],
    ['build-cache/**', 'src/build-cache/a.o', false],
    ['src/*', 'src\\a', false],
    ['.env', '.env', true],
    ['**/.env', 'app/.env', true],
  ])('%s は %s に一致するか: %s', (pattern, path, expected) => {
    expect(createGlobMatcher(pattern)(path)).toBe(expected);
  });

  it.each([
    ['', 'EMPTY'],
    ['/abs/path', 'ABSOLUTE'],
    ['a\\b', 'BACKSLASH'],
    ['a/../b', 'DOT_SEGMENT'],
    ['./a', 'DOT_SEGMENT'],
  ])('パスパターン "%s" は %s エラー', (pattern, code) => {
    expect(validatePathPattern(pattern)).toBe(code);
  });

  it.each(['src/**/*.ts', '.github/workflows/*.yml', SECRET_PSD])('"%s" は有効', (pattern) => {
    expect(validatePathPattern(pattern)).toBeNull();
  });
});

describe('ファイル削除ルール（docs/specs/rewrite-rules-and-plan.md 2.3）', () => {
  const rules = [
    del('exact', 'path', SECRET_PSD),
    del('glob', 'glob', '**/*.bin'),
    del('off', 'glob', '**/*.log', false),
  ];

  it.each([
    [SECRET_PSD, 'exact'],
    ['assets/raw/secret.psd.bak', null],
    ['x/y/z.bin', 'glob'],
    ['debug.log', null],
    ['assets/raw', null],
  ])('%s → 一致したルール %s', (path, expected) => {
    expect(createDeleteMatcher(rules)(path)).toBe(expected);
  });

  it('完全パス指定は glob の特殊文字を文字どおりに扱う', () => {
    const matcher = createDeleteMatcher([del('lit', 'path', 'docs/[draft]*.md')]);
    expect(matcher('docs/[draft]*.md')).toBe('lit');
    expect(matcher('docs/d.md')).toBeNull();
  });

  it.each([
    [del('e', 'path', ''), 'EMPTY'],
    [del('a', 'glob', '/root/**'), 'ABSOLUTE'],
    [del('b', 'path', 'dir\\file'), 'BACKSLASH'],
  ])('不正なルール %o はエラー', (invalid, code) => {
    expect(validateDeleteRule(invalid)).toEqual([expect.objectContaining({ ruleId: invalid.id, code })]);
  });

  it.each([
    ['EMPTY', del('e', 'path', ''), 'パターンが空です'],
    ['ABSOLUTE', del('a', 'path', '/root/file'), '先頭に / は付けず、リポジトリルートからの相対パスで指定してください'],
    ['BACKSLASH', del('b', 'glob', 'dir\\*.md'), '区切り文字には / を使用してください（\\ は使用できません）'],
    ['DOT_SEGMENT', del('d', 'path', 'a/../b'), '. や .. のパス要素は使用できません'],
    ['INVALID_GLOB', del('g', 'glob', TOO_LONG_GLOB), 'glob パターンを解釈できません'],
  ])('%s のルールはエラー種別と利用者向けのメッセージを返す', (code, invalid, message) => {
    expect(validateDeleteRule(invalid)).toEqual([{ ruleId: invalid.id, code, message }]);
  });

  it('完全パスのルールは glob として解釈しない', () => {
    expect(validateDeleteRule(del('p', 'path', TOO_LONG_GLOB))).toEqual([]);
  });

  it('正しいルールはエラーなし', () => {
    expect(validateDeleteRule(del('ok', 'glob', '**/*.bin'))).toEqual([]);
  });
});
