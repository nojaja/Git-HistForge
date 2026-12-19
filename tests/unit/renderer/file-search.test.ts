import type { FileContent, FileDiffRequest } from '@shared/types';
import { describe, expect, it } from 'vitest';
import { searchFile } from '../../../src/renderer/file-search';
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
