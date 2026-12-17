import { open, readFile, rename } from 'node:fs/promises';

/** JSON ファイル読み込みエラーの種別。 */
export type JsonFileErrorCode = 'NOT_FOUND' | 'PARSE_ERROR';

/**
 * 1. 処理名: JSON ファイルエラー
 * 2. 処理概要: JSON ファイルが存在しない、または解析できないことを表す例外。
 * 3. 実装理由: session.json の破損時にクラッシュせずスタート画面へ戻すなど、種別に応じた対応をするため。
 */
export class JsonFileError extends Error {
  /**
   * 1. 処理名: JSON ファイルエラー生成
   * 2. 処理概要: 種別・パス・原因からエラーを生成する。
   * 3. 実装理由: エラー種別とファイルを構造的に参照できるようにするため。
   * @param code エラー種別
   * @param path ファイルパス
   * @param detail 原因の詳細
   */
  constructor(
    readonly code: JsonFileErrorCode,
    readonly path: string,
    detail: string,
  ) {
    super(`JSON ファイルを読み込めません（${code}）: ${path}: ${detail}`);
    this.name = 'JsonFileError';
  }
}

const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RENAME_RETRIES = 5;

/**
 * 1. 処理名: リトライ付きリネーム
 * 2. 処理概要: Windows でウイルス対策ソフト等が一時的にファイルを掴んでいる場合に、少し待ってリネームを再試行する。
 * 3. 実装理由: アトミック置換が一時的なロックで失敗しないようにするため。
 * @param from 元のパス
 * @param to 置換先のパス
 */
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (attempt >= RENAME_RETRIES || !RENAME_RETRY_CODES.has(code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
    }
  }
}

/**
 * 1. 処理名: JSON のアトミック書き込み
 * 2. 処理概要: 一時ファイル（`<path>.tmp`）へ書き込み・同期してから、元のファイルへリネームで置き換える。
 * 3. 実装理由: 強制終了時に session.json が壊れないようにするため（docs/architecture.md 3章）。
 * @param path 書き込み先
 * @param value 書き込む値
 */
export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.tmp`;
  const handle = await open(temporary, 'w');
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  await renameWithRetry(temporary, path);
}

/**
 * 1. 処理名: JSON ファイル読み込み
 * 2. 処理概要: JSON ファイルを読み込んで解析する。存在しない・解析できない場合は JsonFileError を投げる。
 * 3. 実装理由: 読み込み失敗の種別を呼び出し側で判別できるようにするため。型の検証は呼び出し側で行う。
 * @param path ファイルパス
 * @returns 解析した値
 */
export async function readJsonFile(path: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new JsonFileError('NOT_FOUND', path, 'ファイルがありません');
    throw error;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new JsonFileError('PARSE_ERROR', path, String(error));
  }
}
