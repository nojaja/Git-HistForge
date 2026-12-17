import { describe, expect, it } from 'vitest';
import { CatFileBatchParser } from '../../../../src/main/infra/cat-file-parser';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

describe('git cat-file --batch 出力の解析', () => {
  it('ヘッダと本文を解析する（本文中の改行・NUL を含む）', () => {
    const parser = new CatFileBatchParser();
    const body = Buffer.from('x\n\0y');
    const entries = parser.push(
      Buffer.concat([Buffer.from(`${SHA_A} blob ${body.length}\n`), body, Buffer.from('\n')]),
    );
    expect(entries).toEqual([{ kind: 'found', sha: SHA_A, type: 'blob', size: 4, content: body }]);
  });

  it('チャンクが途中で分割されても正しく組み立てる', () => {
    const parser = new CatFileBatchParser();
    const all = Buffer.from(`${SHA_A} commit 5\nhello\n${SHA_B} blob 2\nhi\n`);
    const results = [];
    for (const byte of all) {
      results.push(...parser.push(Buffer.from([byte])));
    }
    expect(results).toEqual([
      { kind: 'found', sha: SHA_A, type: 'commit', size: 5, content: Buffer.from('hello') },
      { kind: 'found', sha: SHA_B, type: 'blob', size: 2, content: Buffer.from('hi') },
    ]);
  });

  it('存在しないオブジェクトは missing として返す', () => {
    const parser = new CatFileBatchParser();
    expect(parser.push(Buffer.from('deadbeef missing\n'))).toEqual([{ kind: 'missing', name: 'deadbeef' }]);
  });

  it('解析できないヘッダはエラー', () => {
    const parser = new CatFileBatchParser();
    expect(() => parser.push(Buffer.from('garbage\n'))).toThrow(/cat-file/);
  });
});
