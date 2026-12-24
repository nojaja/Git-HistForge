import type { ReplaceRule } from '@shared/types';
import { describe, expect, it } from 'vitest';
import {
  applyReplaceRules,
  compileReplaceRules,
  rulesForTarget,
  validateReplaceRule,
} from '../../../../src/main/domain/replace';

/** テスト用の置換ルールを生成する。 */
function rule(overrides: Partial<ReplaceRule> & Pick<ReplaceRule, 'pattern' | 'replacement'>): ReplaceRule {
  return {
    id: overrides.id ?? `r-${overrides.pattern}`,
    enabled: true,
    isRegex: false,
    caseSensitive: true,
    targets: { fileContent: true, filePath: false, commitMessage: false, authorCommitter: false },
    ...overrides,
  };
}

/** ルールを UTF-8 文字列へ適用した結果を文字列で返す。 */
function applyToText(text: string, rules: ReplaceRule[]): string {
  const { compiled, errors } = compileReplaceRules(rules);
  expect(errors).toEqual([]);
  return applyReplaceRules(Buffer.from(text, 'utf8'), compiled).bytes.toString('utf8');
}

describe('文字列置換ルール（docs/domain.md 3.1.1）', () => {
  it.each<[string, ReplaceRule[], string, string]>([
    ['単純文字列・大小区別あり', [rule({ pattern: 'Foo', replacement: 'Bar' })], 'Foo foo FOO Foo', 'Bar foo FOO Bar'],
    [
      '単純文字列・大小区別なし',
      [rule({ pattern: 'foo', replacement: 'Bar', caseSensitive: false })],
      'Foo foo FOO',
      'Bar Bar Bar',
    ],
    [
      '単純文字列の置換後文字列中の $ は特殊扱いしない',
      [rule({ pattern: 'price', replacement: '$1 $& $$', caseSensitive: false })],
      'PRICE',
      '$1 $& $$',
    ],
    [
      '正規表現とキャプチャグループ',
      [rule({ pattern: '(\\w+)@example\\.com', replacement: '$1@example.org', isRegex: true })],
      'a@example.com, b@example.com',
      'a@example.org, b@example.org',
    ],
    [
      '正規表現・大小区別なし',
      [rule({ pattern: 'secret-\\d+', replacement: 'X', isRegex: true, caseSensitive: false })],
      'SECRET-1 secret-22',
      'X X',
    ],
    [
      '複数ルールは登録順に逐次適用する',
      [
        rule({ id: 'a', pattern: 'alpha', replacement: 'beta' }),
        rule({ id: 'b', pattern: 'beta', replacement: 'gamma' }),
      ],
      'alpha beta',
      'gamma gamma',
    ],
    [
      '無効化したルールは適用しない',
      [rule({ pattern: 'keep', replacement: 'changed', enabled: false })],
      'keep',
      'keep',
    ],
    ['日本語の単純文字列', [rule({ pattern: '社外秘', replacement: '公開' })], '【社外秘】資料', '【公開】資料'],
  ])('%s', (_title, rules, input, expected) => {
    expect(applyToText(input, rules)).toBe(expected);
  });

  it('正規表現は multiline / dotAll を付与しない（^ は先頭のみ、. は改行に一致しない）', () => {
    const rules = [rule({ pattern: '^a.b', replacement: 'X', isRegex: true })];
    expect(applyToText('a\nb\na-b', rules)).toBe('a\nb\na-b');
    expect(applyToText('a-b\na-b', rules)).toBe('X\na-b');
  });

  it('ルールごとのヒット件数を返す', () => {
    const rules = [
      rule({ id: 'x', pattern: 'x', replacement: 'y' }),
      rule({ id: 'z', pattern: 'z', replacement: 'w' }),
    ];
    const { compiled } = compileReplaceRules(rules);
    const result = applyReplaceRules(Buffer.from('x x x'), compiled);
    expect(result.hits).toEqual({ x: 3, z: 0 });
    expect(result.changed).toBe(true);
  });

  it('ヒットしない場合は元のバイト列をそのまま返す', () => {
    const { compiled } = compileReplaceRules([rule({ pattern: 'none', replacement: 'x', isRegex: true })]);
    const input = Buffer.from('﻿abc\r\n', 'utf8');
    const result = applyReplaceRules(input, compiled);
    expect(result.changed).toBe(false);
    expect(Buffer.compare(result.bytes, input)).toBe(0);
  });

  it('UTF-8 の BOM と CRLF はヒット箇所以外変化しない（正規表現）', () => {
    const input = Buffer.from('﻿line1 old\r\nline2\r\n', 'utf8');
    const { compiled } = compileReplaceRules([rule({ pattern: 'o.d', replacement: 'new', isRegex: true })]);
    const result = applyReplaceRules(input, compiled);
    expect(result.bytes.toString('utf8')).toBe('﻿line1 new\r\nline2\r\n');
    expect([...result.bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
  });

  describe('非UTF-8（Shift_JIS 等）のファイル', () => {
    // "日本" (Shift_JIS: 93 FA 96 7B) + " token" + CRLF
    const sjis = Buffer.from([0x93, 0xfa, 0x96, 0x7b, 0x20, 0x74, 0x6f, 0x6b, 0x65, 0x6e, 0x0d, 0x0a]);

    it('単純文字列ルールはヒット箇所以外のバイト列・改行コードを変えない', () => {
      const { compiled } = compileReplaceRules([rule({ pattern: 'token', replacement: 'TOKEN' })]);
      const result = applyReplaceRules(sjis, compiled);
      expect([...result.bytes]).toEqual([0x93, 0xfa, 0x96, 0x7b, 0x20, 0x54, 0x4f, 0x4b, 0x45, 0x4e, 0x0d, 0x0a]);
      expect(result.nonUtf8Regex).toBe(false);
    });

    it('正規表現ルールはバイト透過で処理し、非UTF-8への正規表現適用として報告する', () => {
      const { compiled } = compileReplaceRules([rule({ pattern: 't(o)ken', replacement: 'T$1K', isRegex: true })]);
      const result = applyReplaceRules(sjis, compiled);
      expect([...result.bytes]).toEqual([0x93, 0xfa, 0x96, 0x7b, 0x20, 0x54, 0x6f, 0x4b, 0x0d, 0x0a]);
      expect(result.nonUtf8Regex).toBe(true);
    });

    it('置換後文字列の UTF-8 バイト列がそのまま書き込まれる', () => {
      const { compiled } = compileReplaceRules([rule({ pattern: 'token', replacement: '済', isRegex: true })]);
      const result = applyReplaceRules(sjis, compiled);
      expect([...result.bytes.subarray(5, 8)]).toEqual([...Buffer.from('済', 'utf8')]);
    });
  });

  describe('バリデーション', () => {
    it.each<[string, ReplaceRule, string]>([
      ['空パターン', rule({ pattern: '', replacement: 'x' }), 'EMPTY_PATTERN'],
      ['無効な正規表現', rule({ pattern: '(unclosed', replacement: 'x', isRegex: true }), 'INVALID_REGEX'],
      [
        '無効な fileGlobFilter',
        rule({ pattern: 'a', replacement: 'b', fileGlobFilter: '/abs/**' }),
        'INVALID_GLOB_FILTER',
      ],
    ])('%s はエラーになる', (_title, invalid, code) => {
      expect(validateReplaceRule(invalid)).toEqual([expect.objectContaining({ ruleId: invalid.id, code })]);
    });

    it('無効化されたルールのエラーも報告するが、コンパイル結果には含めない', () => {
      const invalid = rule({ pattern: '(', replacement: 'x', isRegex: true, enabled: false });
      const { compiled, errors } = compileReplaceRules([invalid, rule({ pattern: 'ok', replacement: 'x' })]);
      expect(errors).toHaveLength(1);
      expect(compiled.map((c) => c.id)).toEqual(['r-ok']);
    });

    it('正しいルールはエラーなし', () => {
      expect(validateReplaceRule(rule({ pattern: 'a+', replacement: 'b', isRegex: true }))).toEqual([]);
    });
  });

  describe('適用対象の選択', () => {
    const contentOnly = rule({ id: 'c', pattern: 'a', replacement: 'b' });
    const pathOnly = rule({
      id: 'p',
      pattern: 'a',
      replacement: 'b',
      targets: { fileContent: false, filePath: true, commitMessage: false, authorCommitter: false },
    });
    const filtered = rule({ id: 'f', pattern: 'a', replacement: 'b', fileGlobFilter: 'src/**/*.ts' });

    it('対象フラグでルールを絞り込む', () => {
      const { compiled } = compileReplaceRules([contentOnly, pathOnly]);
      expect(rulesForTarget(compiled, 'filePath').map((c) => c.id)).toEqual(['p']);
      expect(rulesForTarget(compiled, 'fileContent').map((c) => c.id)).toEqual(['c']);
      expect(rulesForTarget(compiled, 'commitMessage')).toEqual([]);
    });

    it.each([
      ['src/app/main.ts', ['c', 'f']],
      ['docs/readme.md', ['c']],
    ])('本文置換は fileGlobFilter をパス（%s）で照合する', (path, expected) => {
      const { compiled } = compileReplaceRules([contentOnly, filtered]);
      expect(rulesForTarget(compiled, 'fileContent', path).map((c) => c.id)).toEqual(expected);
    });
  });
});

describe('文字列置換ルールの詳細', () => {
  it('検証エラーは利用者向けのメッセージを持つ', () => {
    expect(validateReplaceRule(rule({ id: 'e', pattern: '', replacement: 'x' }))).toEqual([
      { ruleId: 'e', code: 'EMPTY_PATTERN', message: '検索パターンが空です' },
    ]);
    const [invalid] = validateReplaceRule(rule({ id: 'r', pattern: '(', replacement: 'x', isRegex: true }));
    expect(invalid?.message).toMatch(/^正規表現が不正です: SyntaxError: /);
  });

  it('正規表現は Unicode モードで検証し、Unicode モードで不正なエスケープを拒否する', () => {
    expect(validateReplaceRule(rule({ pattern: '\\q', replacement: 'x', isRegex: true }))).toEqual([
      expect.objectContaining({ code: 'INVALID_REGEX' }),
    ]);
  });

  it('UTF-8 の本文には Unicode モードで適用し、絵文字を1文字として扱う', () => {
    expect(applyToText('😀', [rule({ pattern: '^.$', replacement: 'x', isRegex: true })])).toBe('x');
  });

  it('有効なルールに検証エラーがあればコンパイル結果に含めない', () => {
    const { compiled, errors } = compileReplaceRules([rule({ pattern: '(', replacement: 'x', isRegex: true })]);
    expect(compiled).toEqual([]);
    expect(errors).toHaveLength(1);
  });

  it('fileGlobFilter は本文置換以外の対象の選択には使わない', () => {
    const { compiled } = compileReplaceRules([
      rule({
        id: 'p',
        pattern: 'a',
        replacement: 'b',
        fileGlobFilter: 'src/**',
        targets: { fileContent: false, filePath: true, commitMessage: false, authorCommitter: false },
      }),
    ]);
    expect(rulesForTarget(compiled, 'filePath').map((c) => c.id)).toEqual(['p']);
  });

  it.each<[string, ReplaceRule, Buffer, boolean]>([
    ['単純文字列', rule({ pattern: 'zzz', replacement: 'y' }), Buffer.from('abc'), false],
    ['UTF-8 への正規表現', rule({ pattern: 'z+', replacement: 'y', isRegex: true }), Buffer.from('abc'), false],
    ['非UTF-8 への正規表現', rule({ pattern: 'z+', replacement: 'y', isRegex: true }), Buffer.from([0x93, 0xfa]), true],
  ])('%s がヒットしなければ入力のバイト列そのものを返す', (_title, target, input, nonUtf8Regex) => {
    const { compiled } = compileReplaceRules([target]);
    const result = applyReplaceRules(input, compiled);
    expect(result.bytes).toBe(input);
    expect(result.changed).toBe(false);
    expect(result.nonUtf8Regex).toBe(nonUtf8Regex);
  });

  it('ヒットしても内容が変わらなければ変更なしとする', () => {
    const { compiled } = compileReplaceRules([rule({ pattern: 'a', replacement: 'a', isRegex: true })]);
    const result = applyReplaceRules(Buffer.from('abc'), compiled);
    expect(result.hits).toEqual({ 'r-a': 1 });
    expect(result.changed).toBe(false);
  });
});
