/** git のオブジェクト種別。 */
export type GitObjectType = 'blob' | 'tree' | 'commit' | 'tag';

/** `cat-file --batch` の1件分の応答。 */
export type CatFileEntry =
  | { kind: 'found'; sha: string; type: GitObjectType; size: number; content: Buffer }
  | { kind: 'missing'; name: string };

const HEADER_PATTERN = /^([0-9a-f]{40,64}) (blob|tree|commit|tag) (\d+)$/;
const MISSING_PATTERN = /^(\S+) missing$/;

/**
 * 1. 処理名: cat-file --batch 出力パーサ
 * 2. 処理概要: 任意の位置で分割されたバイト列を受け取り、ヘッダ行と本文（＋改行）単位の応答に組み立てる。
 * 3. 実装理由: 本文に改行や NUL を含むオブジェクトでも、ストリームから正確に切り出すため。
 */
export class CatFileBatchParser {
  private buffer: Buffer = Buffer.alloc(0);
  private header: { sha: string; type: GitObjectType; size: number } | null = null;

  /**
   * 1. 処理名: 受信データの投入
   * 2. 処理概要: 受信したバイト列を蓄積し、完成した応答をすべて返す。
   * 3. 実装理由: 標準出力の data イベントごとに呼び出すため。
   * @param chunk 受信したバイト列
   * @returns 完成した応答一覧
   */
  push(chunk: Buffer): CatFileEntry[] {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const entries: CatFileEntry[] = [];
    for (let entry = this.next(); entry !== null; entry = this.next()) {
      entries.push(entry);
    }
    return entries;
  }

  /**
   * 1. 処理名: 次の応答の切り出し
   * 2. 処理概要: 蓄積済みのバイト列から応答を1件切り出す。データが足りなければ null。
   * 3. 実装理由: ヘッダ待ちと本文待ちの2段階を順に処理するため。
   * @returns 応答または null
   */
  private next(): CatFileEntry | null {
    if (this.header === null) {
      const newline = this.buffer.indexOf(0x0a);
      if (newline === -1) return null;
      const line = this.buffer.subarray(0, newline).toString('utf8');
      this.buffer = this.buffer.subarray(newline + 1);
      const missing = MISSING_PATTERN.exec(line);
      if (missing) return { kind: 'missing', name: missing[1] as string };
      this.header = parseHeader(line);
    }
    const { size } = this.header;
    if (this.buffer.length < size + 1) return null;
    const content = Buffer.from(this.buffer.subarray(0, size));
    this.buffer = this.buffer.subarray(size + 1);
    const entry: CatFileEntry = { kind: 'found', ...this.header, content };
    this.header = null;
    return entry;
  }
}

/**
 * 1. 処理名: ヘッダ行の解析
 * 2. 処理概要: `<sha> <type> <size>` 形式のヘッダ行を解析する。
 * 3. 実装理由: 想定外の出力を検知して、誤った本文の切り出しを防ぐため。
 * @param line ヘッダ行
 * @returns SHA・種別・サイズ
 */
function parseHeader(line: string): { sha: string; type: GitObjectType; size: number } {
  const match = HEADER_PATTERN.exec(line);
  if (!match) throw new Error(`git cat-file の出力を解析できません: ${line}`);
  return { sha: match[1] as string, type: match[2] as GitObjectType, size: Number(match[3]) };
}
