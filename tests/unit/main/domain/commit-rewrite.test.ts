import type { ReplaceRule } from '@shared/types';
import { describe, expect, it } from 'vitest';
import { parseCommit, type PersonLine } from '../../../../src/main/domain/commit-object';
import {
  addHits,
  buildCommitObject,
  rewriteHashReferences,
  rewriteMetadata,
  rewritePerson,
  samePerson,
} from '../../../../src/main/domain/commit-rewrite';
import { compileReplaceRules } from '../../../../src/main/domain/replace';

const TREE = 'a'.repeat(40);
const PERSON: PersonLine = { name: 'Name', email: 'name@example.com', date: '1700000000 +0900' };

/** メッセージ・人物置換のルールをコンパイルする。 */
function compiled(pattern: string, replacement: string): ReturnType<typeof compileReplaceRules>['compiled'] {
  const rule: ReplaceRule = {
    id: 'r',
    enabled: true,
    pattern,
    replacement,
    isRegex: false,
    caseSensitive: true,
    targets: { fileContent: false, filePath: false, commitMessage: true, authorCommitter: true },
  };
  return compileReplaceRules([rule]).compiled;
}

/** ヘッダ行からコミットを読む。 */
function commitOf(lines: string[], message = 'msg\n'): ReturnType<typeof parseCommit> {
  return parseCommit(Buffer.from(`${lines.join('\n')}\n\n${message}`));
}

describe('コミットメタデータの書き換え部品', () => {
  it('ヒット件数は 0 件のルールを加えず、既存の件数へ足し込む', () => {
    const target: Record<string, number> = { a: 1 };
    addHits(target, { a: 2, b: 0, c: 3 });
    expect(target).toEqual({ a: 3, c: 3 });
  });

  it('人物置換のルールがなければ元の人物行をそのまま返す', () => {
    const hits: Record<string, number> = {};
    expect(rewritePerson(PERSON, [], hits)).toBe(PERSON);
    expect(hits).toEqual({});
  });

  it('解決できる候補がなければ元のメッセージをそのまま返す', () => {
    const message = Buffer.from('no hashes here\n');
    const result = rewriteHashReferences(message, () => ({ kind: 'unresolved', reason: 'not_found' }));
    expect(result.message).toBe(message);
  });

  it.each<[string, Partial<PersonLine>]>([
    ['名前', { name: 'Other' }],
    ['メール', { email: 'other@example.com' }],
    ['日時', { date: '1 +0000' }],
  ])('%s だけが異なる人物行は同一ではない', (_label, change) => {
    expect(samePerson(PERSON, { ...PERSON, ...change })).toBe(false);
  });

  it('メッセージ置換のヒット件数を数える', () => {
    const parsed = commitOf([`tree ${TREE}`], 'acme acme\n');
    const result = rewriteMetadata(parsed, {
      messageRules: compiled('acme', 'nova'),
      personRules: [],
      lookupHash: null,
      edit: undefined,
    });
    expect(result.hits).toEqual({ r: 2 });
    expect(result.metadata.message.toString()).toBe('nova nova\n');
  });
});

describe('コミットオブジェクトの組み立て', () => {
  it('署名（sha1・sha256）と値のない parent ヘッダを除き、変わった committer だけを組み立て直す', () => {
    const author = 'author Name <name@example.com>1700000000 +0900';
    const parsed = commitOf([
      `tree ${TREE}`,
      'parent',
      author,
      'committer Name <name@example.com> 1700000000 +0900',
      'encoding UTF-8',
      'gpgsig -----BEGIN PGP SIGNATURE-----',
      ' sig',
      'gpgsig-sha256 -----BEGIN PGP SIGNATURE-----',
      ' sig2',
    ]);
    const content = buildCommitObject(parsed, {
      tree: TREE,
      parents: ['b'.repeat(40)],
      metadata: {
        author: parsed.author,
        committer: { ...parsed.committer, name: 'Bot' },
        message: parsed.message,
      },
    });
    expect(content.toString()).toBe(
      [
        `tree ${TREE}`,
        `parent ${'b'.repeat(40)}`,
        author,
        'committer Bot <name@example.com> 1700000000 +0900',
        'encoding UTF-8',
        '',
        'msg\n',
      ].join('\n'),
    );
  });
});
