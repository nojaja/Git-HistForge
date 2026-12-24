import type { FileContent, FileDiffRequest } from '@shared/types';
import { describe, expect, it } from 'vitest';
import { highlightText, searchFile } from '../../../src/renderer/file-search';
import { newReplaceCondition } from '../../../src/renderer/replace-condition';

const request: FileDiffRequest = {
  viewId: 1,
  before: { side: 'left', path: 'src/old.ts', blob: 'a' },
  after: { side: 'right', path: 'src/new.ts', blob: 'b' },
};
const content: FileContent = {
  kind: 'text',
  before: { text: 'one\r\nTOKEN TOKEN\r\n', encoding: 'utf8' },
  after: { text: 'one\ntoken\n', encoding: 'utf8' },
};

describe('ファイル内容の検索検証', () => {
  it('置換と同じ正規表現・大小区別・変更後パスの glob で本文の一致位置を返す', () => {
    const condition = {
      ...newReplaceCondition(),
      pattern: '\\btoken\\b',
      isRegex: true,
      caseSensitive: false,
      fileGlobFilter: '**/new.ts',
    };
    expect(searchFile(condition, request, content)).toMatchObject({
      before: [
        { start: 5, end: 10 },
        { start: 11, end: 16 },
      ],
      after: [{ start: 4, end: 9 }],
    });
    expect(searchFile({ ...condition, fileGlobFilter: '**/old.ts' }, request, content).before).toEqual([]);
  });

  it('本文と別にパス、コミットメッセージ、作成者の一致位置を返す', () => {
    const condition = {
      ...newReplaceCondition(),
      pattern: 'old',
      targets: { fileContent: false, filePath: true, commitMessage: true, authorCommitter: true },
    };
    const person = { name: 'old name', email: 'a@mail', date: '' };
    const result = searchFile(condition, request, content, {
      message: 'old message',
      author: person,
      committer: { ...person, name: 'new name' },
    });
    expect(result.fields.map(({ label }) => label)).toEqual(['変更前のパス', 'メッセージ', '作成者名']);
  });
});

describe('ファイル内容の検索検証の詳細', () => {
  const contentOnly = { ...newReplaceCondition(), pattern: 'x' };

  it.each<[string, Partial<ReturnType<typeof newReplaceCondition>>, string]>([
    ['空のパターン', { pattern: '' }, '検索パターンを入力してください'],
    [
      '対象なし',
      { targets: { fileContent: false, filePath: false, commitMessage: false, authorCommitter: false } },
      '検索対象を選んでください',
    ],
    [
      '不正な glob',
      { fileGlobFilter: '/abs/**' },
      '先頭に / は付けず、リポジトリルートからの相対パスで指定してください',
    ],
  ])('%s はエラーにする', (_title, change, message) => {
    expect(() => searchFile({ ...contentOnly, ...change }, request, content)).toThrow(message);
  });

  it('Latin-1 として読んだ本文は、単純文字列を UTF-8 のバイト列で探し、正規表現も適用する', () => {
    const utf8 = Array.from(new TextEncoder().encode('済'), (byte) => String.fromCharCode(byte)).join('');
    const latin1: FileContent = {
      kind: 'text',
      before: { text: `a${utf8}b`, encoding: 'latin1' },
      after: { text: 'xyz', encoding: 'latin1' },
    };
    expect(searchFile({ ...contentOnly, pattern: '済' }, request, latin1).before).toEqual([{ start: 1, end: 4 }]);
    expect(searchFile({ ...contentOnly, pattern: 'y.', isRegex: true }, request, latin1).after).toEqual([
      { start: 1, end: 3 },
    ]);
  });

  it('本文のない内容・片側だけの内容では、ない側の一致を空にする', () => {
    const binary = { kind: 'binary' } as unknown as FileContent;
    expect(searchFile(contentOnly, request, binary)).toMatchObject({ before: [], after: [] });
    expect(searchFile(contentOnly, request, null)).toMatchObject({ before: [], after: [] });
    const added: FileContent = { kind: 'text', before: null, after: { text: 'x', encoding: 'utf8' } };
    expect(searchFile(contentOnly, request, added)).toMatchObject({ before: [], after: [{ start: 0, end: 1 }] });
  });

  it('削除されたファイルは変更前のパスで glob を照合する', () => {
    const deleted: FileDiffRequest = { ...request, after: { ...request.after, blob: null } };
    const both: FileContent = { kind: 'text', before: { text: 'x', encoding: 'utf8' }, after: null };
    expect(searchFile({ ...contentOnly, fileGlobFilter: '**/old.ts' }, deleted, both).before).toEqual([
      { start: 0, end: 1 },
    ]);
    expect(searchFile({ ...contentOnly, fileGlobFilter: '**/new.ts' }, deleted, both).before).toEqual([]);
  });

  it('パスが同じならパスを1項目で、作成者・コミッターは名前とメールの4項目で探す', () => {
    const same: FileDiffRequest = { ...request, before: { ...request.after, side: 'left' } };
    const condition = {
      ...newReplaceCondition(),
      pattern: 'new',
      targets: { fileContent: false, filePath: true, commitMessage: false, authorCommitter: true },
    };
    const person = { name: 'new', email: 'new@mail', date: '' };
    const result = searchFile(condition, same, content, { message: 'new', author: person, committer: person });
    expect(result.fields).toEqual([
      { label: 'パス', text: 'src/new.ts', matches: [{ start: 4, end: 7 }] },
      { label: '作成者名', text: 'new', matches: [{ start: 0, end: 3 }] },
      { label: '作成者メール', text: 'new@mail', matches: [{ start: 0, end: 3 }] },
      { label: 'コミッター名', text: 'new', matches: [{ start: 0, end: 3 }] },
      { label: 'コミッターメール', text: 'new@mail', matches: [{ start: 0, end: 3 }] },
    ]);
    expect(
      searchFile({ ...condition, targets: { ...condition.targets, filePath: false } }, same, content).fields,
    ).toEqual([]);
  });

  it.each<[number, number, boolean]>([
    [2000, 2000, false],
    [2001, 2000, true],
  ])('本文の一致が %s 件なら %s 件までを返す（切り詰め: %s）', (count, expected, truncated) => {
    const many: FileContent = { kind: 'text', before: null, after: { text: 'x'.repeat(count), encoding: 'utf8' } };
    const result = searchFile(contentOnly, request, many);
    expect(result.after).toHaveLength(expected);
    expect(result.after.at(-1)).toEqual({ start: expected - 1, end: expected });
    expect(result.truncated).toBe(truncated);
  });

  it('一致位置で文字列を分けて強調表示用の断片にする', () => {
    expect(
      highlightText({
        label: 'l',
        text: 'abcabc',
        matches: [
          { start: 1, end: 2 },
          { start: 4, end: 6 },
        ],
      }),
    ).toEqual([
      { text: 'a', matched: false },
      { text: 'b', matched: true },
      { text: 'ca', matched: false },
      { text: 'bc', matched: true },
      { text: '', matched: false },
    ]);
  });
});
