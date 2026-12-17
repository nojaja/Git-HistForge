import { describe, expect, it } from 'vitest';
import { formatPersonLine, parseCommit, parsePersonLine } from '../../../../src/main/domain/commit-object';
import {
  buildTreeFromFiles,
  EMPTY_TREE_SHA,
  hashGitObject,
  parseTree,
  serializeTree,
} from '../../../../src/main/domain/git-object';

const SHA_1 = '1'.repeat(40);
const SHA_2 = '2'.repeat(40);

describe('git オブジェクトの ID 計算と tree', () => {
  it('git と同じ方式でオブジェクト ID を計算する', () => {
    // `printf 'hello\n' | git hash-object --stdin`
    expect(hashGitObject('blob', Buffer.from('hello\n'))).toBe('ce013625030ba8dba906f756967f9e9ca394464a');
    expect(hashGitObject('tree', Buffer.alloc(0))).toBe(EMPTY_TREE_SHA);
    expect(buildTreeFromFiles([])).toBe(EMPTY_TREE_SHA);
  });

  it('tree を git の並び順（サブツリーは名前 + "/"）で組み立て、解析で元に戻せる', () => {
    const content = serializeTree([
      { mode: '100644', name: 'a.txt', sha: SHA_1 },
      { mode: '40000', name: 'a', sha: SHA_2 },
      { mode: '100644', name: 'a-b', sha: SHA_1 },
    ]);
    expect(parseTree(content).map((entry) => entry.name)).toEqual(['a-b', 'a.txt', 'a']);
  });

  it('平坦なファイル一覧から作った tree の ID は、階層ごとに組み立てた ID と一致する', () => {
    const blob = hashGitObject('blob', Buffer.from('x'));
    const sub = hashGitObject('tree', serializeTree([{ mode: '100644', name: 'b.txt', sha: blob }]));
    const root = hashGitObject(
      'tree',
      serializeTree([
        { mode: '40000', name: 'dir', sha: sub },
        { mode: '100755', name: '日本語.sh', sha: blob },
      ]),
    );
    const objects = new Map<string, Buffer>();
    const built = buildTreeFromFiles(
      [
        { path: '日本語.sh', mode: '100755', sha: blob },
        { path: 'dir/b.txt', mode: '100644', sha: blob },
      ],
      (sha, content) => objects.set(sha, content),
    );
    expect(built).toBe(root);
    expect([...objects.keys()].sort()).toEqual([root, sub].sort());
  });

  it('解析できない tree はエラー', () => {
    expect(() => parseTree(Buffer.from('100644 broken'))).toThrow(/tree/);
  });
});

describe('コミットオブジェクトの解析', () => {
  const signed = Buffer.from(
    [
      `tree ${SHA_1}`,
      `parent ${SHA_2}`,
      `parent ${SHA_1}`,
      'author 山田 太郎 <taro@example.com> 1700000000 +0900',
      'committer Bot <bot@example.com> 1700000100 +051800',
      'encoding ISO-8859-1',
      'gpgsig -----BEGIN PGP SIGNATURE-----',
      ' line2',
      ' -----END PGP SIGNATURE-----',
      '',
      'Subject',
      '',
      'Body',
    ].join('\n'),
  );

  it('tree・親（順序どおり）・人物行・encoding・署名・メッセージを取り出す', () => {
    const commit = parseCommit(signed);
    expect(commit).toMatchObject({
      tree: SHA_1,
      parents: [SHA_2, SHA_1],
      author: { name: '山田 太郎', email: 'taro@example.com', date: '1700000000 +0900' },
      committer: { name: 'Bot', email: 'bot@example.com', date: '1700000100 +051800' },
      encoding: 'ISO-8859-1',
      signed: true,
    });
    expect(commit.message.toString()).toBe('Subject\n\nBody');
  });

  it('複数行のヘッダ（署名）を1つのヘッダとして保持する', () => {
    const commit = parseCommit(signed);
    expect(commit.headers).toHaveLength(7);
    expect(commit.headers[6]?.toString()).toBe(
      'gpgsig -----BEGIN PGP SIGNATURE-----\n line2\n -----END PGP SIGNATURE-----',
    );
  });

  it('tree のないオブジェクトはエラー', () => {
    expect(() => parseCommit(Buffer.from('author a <b> 1 +0000\n\nmsg'))).toThrow(/tree/);
  });

  it.each([
    ['Name <mail@example.com> 1 +0000', { name: 'Name', email: 'mail@example.com', date: '1 +0000' }],
    ['<only@example.com> 1 +0000', { name: '', email: 'only@example.com', date: '1 +0000' }],
    ['broken-line', { name: 'broken-line', email: '', date: '' }],
  ])('人物行 "%s" を解析し、組み立て直せる', (line, expected) => {
    const person = parsePersonLine(line);
    expect(person).toEqual(expected);
    if (expected.email !== '') expect(formatPersonLine(person).trim()).toBe(line.trim());
  });
});
