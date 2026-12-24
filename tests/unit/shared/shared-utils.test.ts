import { describe, expect, it } from 'vitest';
import { createReplaceRegex, type ReplaceCondition } from '../../../src/shared/replace-pattern';
import { inferRepoName } from '../../../src/shared/repo-name';
import { deleteRuleSchema, replaceRuleSchema } from '../../../src/shared/rule-schemas';
import { compareSemVer, formatSemVer } from '../../../src/shared/semver';

const TARGETS = { fileContent: true, filePath: false, commitMessage: false, authorCommitter: false };

/**
 * 照合条件を作る。
 * @param pattern 検索語
 * @param flags 正規表現・大文字小文字の区別
 * @returns 照合条件
 */
function condition(pattern: string, flags: { isRegex?: boolean; caseSensitive?: boolean } = {}): ReplaceCondition {
  return { pattern, isRegex: flags.isRegex ?? false, caseSensitive: flags.caseSensitive ?? true, targets: TARGETS };
}

describe('inferRepoName の境界', () => {
  it.each([
    ['HTTPS://example.com/Org/Repo.GIT', 'Repo'],
    ['https://example.com/org/%E3%81%82.git', 'あ'],
    ['https://example.com/org/a%', 'repo'],
    ['C:/work/project.git///', 'project'],
    ['  /work/trimmed  ', 'trimmed'],
    ['/work/name...', 'name'],
    ['/work/a<b>c|d?e*f"g', 'a_b_c_d_e_f_g'],
    ['/work/my\trepo', 'my_repo'],
    ['/work/..', 'repo'],
    ['/work/.', 'repo'],
    ['ssh://example.com/org/.git', 'repo'],
    ['file:///C:/work/proj', 'proj'],
    ['host:org/sub', 'sub'],
  ])('%j からリポジトリ名 %j を推定する', (input, expected) => {
    expect(inferRepoName(input)).toBe(expected);
  });
});

describe('SemVer', () => {
  it.each([
    [{ major: 2, minor: 1, patch: 0 }, { major: 2, minor: 0, patch: 9 }, 1],
    [{ major: 2, minor: 1, patch: 3 }, { major: 2, minor: 1, patch: 4 }, -1],
    [{ major: 1, minor: 9, patch: 9 }, { major: 2, minor: 0, patch: 0 }, -1],
  ])('compareSemVer(%j, %j) の符号は %i', (a, b, sign) => {
    expect(Math.sign(compareSemVer(a, b))).toBe(sign);
  });

  it('formatSemVer はドット区切りにする', () => {
    expect(formatSemVer({ major: 2, minor: 38, patch: 1 })).toBe('2.38.1');
  });
});

describe('createReplaceRegex', () => {
  it('リテラルではメタ文字をすべてそのままの文字として照合する', () => {
    const literal = '.*+?^${}()|[]\\';
    const regex = createReplaceRegex(condition(literal), false);
    expect(`x${literal}y`.replace(regex, '#')).toBe('x#y');
    expect('axb'.replace(createReplaceRegex(condition('a.b'), false), '#')).toBe('axb');
  });

  it('正規表現ではパターンをそのまま使う', () => {
    expect('axb a.b'.replace(createReplaceRegex(condition('a.b', { isRegex: true }), false), '#')).toBe('# #');
  });

  it.each<[boolean, boolean, string]>([
    [false, true, 'g'],
    [true, true, 'gu'],
    [false, false, 'gi'],
    [true, false, 'giu'],
  ])('unicode=%s・大文字小文字を区別=%s のフラグは %s', (unicode, caseSensitive, flags) => {
    expect(createReplaceRegex(condition('a', { caseSensitive }), unicode).flags).toBe(flags);
  });
});

describe('ルールの入力形式', () => {
  const replaceRule = {
    id: 'r1',
    enabled: true,
    pattern: 'a',
    replacement: 'b',
    isRegex: false,
    caseSensitive: true,
    targets: TARGETS,
  };
  const deleteRule = { id: 'd1', enabled: true, kind: 'glob', pattern: '*.log' };

  it('置換ルールは必須項目と任意の fileGlobFilter を受け付ける', () => {
    expect(replaceRuleSchema.safeParse(replaceRule).success).toBe(true);
    expect(replaceRuleSchema.safeParse({ ...replaceRule, fileGlobFilter: '*.ts' }).success).toBe(true);
  });

  it.each<[string, unknown]>([
    ['空の id', { ...replaceRule, id: '' }],
    ['未知の項目', { ...replaceRule, extra: 1 }],
    ['targets の未知の項目', { ...replaceRule, targets: { ...TARGETS, other: true } }],
    ['targets の欠落', { ...replaceRule, targets: { fileContent: true } }],
    ['undefined の fileGlobFilter', { ...replaceRule, fileGlobFilter: undefined }],
    ['文字列でない replacement', { ...replaceRule, replacement: 1 }],
  ])('置換ルールの%sは拒否する', (_name, input) => {
    expect(replaceRuleSchema.safeParse(input).success).toBe(false);
  });

  it('削除ルールは path / glob を受け付ける', () => {
    expect(deleteRuleSchema.safeParse(deleteRule).success).toBe(true);
    expect(deleteRuleSchema.safeParse({ ...deleteRule, kind: 'path' }).success).toBe(true);
  });

  it.each<[string, unknown]>([
    ['未知の kind', { ...deleteRule, kind: 'regex' }],
    ['空の id', { ...deleteRule, id: '' }],
    ['未知の項目', { ...deleteRule, extra: true }],
    ['真偽値でない enabled', { ...deleteRule, enabled: 'yes' }],
  ])('削除ルールの%sは拒否する', (_name, input) => {
    expect(deleteRuleSchema.safeParse(input).success).toBe(false);
  });
});
