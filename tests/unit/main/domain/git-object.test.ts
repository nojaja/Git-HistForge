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

/** 人物行のメールアドレス（試験用）。 */
const MAIL = 'mail@example.com';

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

  it.each([
    ['NUL が無い', Buffer.from('100644 broken')],
    ['空白が無い', Buffer.concat([Buffer.from('100644broken\0'), Buffer.alloc(20, 1)])],
    ['ID が 20 バイトに満たない', Buffer.concat([Buffer.from('100644 a\0'), Buffer.alloc(19, 1)])],
  ])('解析できない tree はエラー: %s', (_label, content) => {
    expect(() => parseTree(content)).toThrow('tree オブジェクトを解析できません');
  });

  it('ID がちょうど 20 バイトで終わる tree は解析できる', () => {
    const content = Buffer.concat([Buffer.from('100644 a\0'), Buffer.alloc(20, 0xab)]);
    expect(parseTree(content)).toEqual([{ mode: '100644', name: 'a', sha: 'ab'.repeat(20) }]);
  });

  it('ファイル同士は名前の末尾に "/" を付けずに並べる', () => {
    const content = serializeTree([
      { mode: '100644', name: 'a.txt', sha: SHA_1 },
      { mode: '100644', name: 'a', sha: SHA_2 },
    ]);
    expect(parseTree(content).map((entry) => entry.name)).toEqual(['a', 'a.txt']);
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

  it('SHA-256 の署名ヘッダ（gpgsig-sha256）も署名として扱う', () => {
    const commit = parseCommit(Buffer.from(`tree ${SHA_1}\ngpgsig-sha256 -----BEGIN PGP SIGNATURE-----\n sig\n\nmsg`));
    expect(commit.signed).toBe(true);
  });

  it('tree のないオブジェクトはエラー', () => {
    expect(() => parseCommit(Buffer.from('author a <b> 1 +0000\n\nmsg'))).toThrow(/tree/);
  });

  it('メッセージのないコミット・値のないヘッダー・人物の欠落は既定値で読む', () => {
    const commit = parseCommit(Buffer.from('\ntree t1\nencoding'));
    expect(commit).toMatchObject({
      tree: 't1',
      parents: [],
      author: { name: '', email: '', date: '' },
      committer: { name: '', email: '', date: '' },
      encoding: '',
      signed: false,
    });
    expect(commit.message.length).toBe(0);
    expect(commit.headers.map(String)).toEqual(['tree t1', 'encoding']);
  });

  it.each([
    ['Name <mail@example.com> 1 +0000', { name: 'Name', email: MAIL, date: '1 +0000' }],
    ['<only@example.com> 1 +0000', { name: '', email: 'only@example.com', date: '1 +0000' }],
    ['broken-line', { name: 'broken-line', email: '', date: '' }],
    ['Name <mail@example.com>', { name: 'Name', email: MAIL, date: '' }],
    ['First\nSecond <mail@example.com> 1 +0000', { name: 'First\nSecond', email: MAIL, date: '1 +0000' }],
  ])('人物行 "%s" を解析し、組み立て直せる', (line, expected) => {
    const person = parsePersonLine(line);
    expect(person).toEqual(expected);
    if (expected.email !== '') expect(formatPersonLine(person).trim()).toBe(line.trim());
  });
});
