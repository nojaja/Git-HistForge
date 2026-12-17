import { open, readFile, truncate } from 'node:fs/promises';

/**
 * 1. 処理名: JSONL 破損エラー
 * 2. 処理概要: 最終行以外の行が JSON として解析できないことを表す例外。
 * 3. 実装理由: 強制終了による末尾の書きかけ（復旧可能）と、それ以外の破損（復旧不能）を区別するため。
 */
export class JsonlCorruptError extends Error {
  /**
   * 1. 処理名: JSONL 破損エラー生成
   * 2. 処理概要: ファイルと破損した行番号からエラーを生成する。
   * 3. 実装理由: どの行が壊れているかを利用者に示すため。
   * @param path ファイルパス
   * @param line 破損した行番号（1始まり）
   */
  constructor(
    readonly path: string,
    readonly line: number,
  ) {
    super(`JSONL ファイルの ${line} 行目を解析できません: ${path}`);
    this.name = 'JsonlCorruptError';
  }
}

/**
 * 1. 処理名: JSONL 読み込み結果
 * 2. 処理概要: 解析できたレコードと、切り捨てた末尾の書きかけ部分のバイト数。
 * 3. 実装理由: 再開時に末尾の書きかけを検出し、修復の要否を判断するため。
 */
export interface JsonlReadResult<T> {
  records: T[];
  truncatedBytes: number;
}

/**
 * 1. 処理名: 追記レコードの書き込み
 * 2. 処理概要: レコードを1行の JSON として追記し、ディスクへ同期する。
 * 3. 実装理由: commit-map.jsonl・execution-log.jsonl を追記専用で確実に記録するため（docs/architecture.md 3章）。
 * @param path ファイルパス
 * @param record 追記するレコード
 */
export async function appendJsonl(path: string, record: unknown): Promise<void> {
  const handle = await open(path, 'a');
  try {
    await handle.write(`${JSON.stringify(record)}\n`, null, 'utf8');
    await handle.datasync();
  } finally {
    await handle.close();
  }
}

/**
 * 1. 処理名: 有効な末尾位置の検出
 * 2. 処理概要: 改行で終わる行を順に解析し、改行で終わっていない末尾と、解析できない最終行を書きかけとみなす。
 *    それ以外の行が解析できなければ JsonlCorruptError を投げる。
 * 3. 実装理由: 強制終了で途中まで書かれた最終行だけを安全に切り捨てるため。
 * @param path ファイルパス（エラー表示用）
 * @param content ファイル内容
 * @returns 解析できたレコードと、有効な内容のバイト長
 */
function parseJsonl(path: string, content: Buffer): { records: unknown[]; validLength: number } {
  const records: unknown[] = [];
  let offset = 0;
  for (let line = 1; ; line++) {
    const newline = content.indexOf(0x0a, offset);
    if (newline === -1) break;
    try {
      records.push(JSON.parse(content.subarray(offset, newline).toString('utf8')));
    } catch {
      if (newline === content.length - 1) break;
      throw new JsonlCorruptError(path, line);
    }
    offset = newline + 1;
  }
  return { records, validLength: offset };
}

/**
 * 1. 処理名: JSONL 読み込み
 * 2. 処理概要: JSONL ファイルを読み込み、末尾の書きかけを除いたレコードを返す。ファイルがなければ空。
 * 3. 実装理由: 再開時に commit-map.jsonl から確定済みの状態を復元するため。
 * @param path ファイルパス
 * @returns レコードと切り捨てたバイト数
 */
export async function readJsonl<T = unknown>(path: string): Promise<JsonlReadResult<T>> {
  let content: Buffer;
  try {
    content = await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { records: [], truncatedBytes: 0 };
    throw error;
  }
  const { records, validLength } = parseJsonl(path, content);
  return { records: records as T[], truncatedBytes: content.length - validLength };
}

/**
 * 1. 処理名: JSONL 末尾の修復
 * 2. 処理概要: 末尾の書きかけ部分を切り詰め、切り詰めたバイト数を返す。
 * 3. 実装理由: 書きかけの行の後ろへ新しいレコードを追記して破損を広げないようにするため。
 * @param path ファイルパス
 * @returns 切り詰めたバイト数
 */
export async function repairJsonlTail(path: string): Promise<number> {
  const content = await readFile(path);
  const { validLength } = parseJsonl(path, content);
  if (validLength < content.length) await truncate(path, validLength);
  return content.length - validLength;
}
