import type { GitRawDate, Sha } from '@shared/types';

/**
 * 1. 処理名: 人物行
 * 2. 処理概要: author / committer / tagger 行の氏名・メール・生の日時表記。
 * 3. 実装理由: 氏名・メールへの置換ルール適用と、日時のバイト単位の保持を両立するため（docs/domain.md 2.3）。
 */
export interface PersonLine {
  name: string;
  email: string;
  /** `<email>` の後ろの生の日時表記（非標準タイムゾーンもそのまま）。 */
  date: GitRawDate;
}

/**
 * 1. 処理名: 解析済みコミット
 * 2. 処理概要: コミットオブジェクトの tree・親・author・committer・encoding・署名の有無・ヘッダ・メッセージ。
 * 3. 実装理由: リプレイと Dry-Run で、元のバイト列を保ちながら必要な項目だけを書き換えるため。
 */
export interface ParsedCommit {
  tree: Sha;
  parents: Sha[];
  author: PersonLine;
  committer: PersonLine;
  encoding: string | null;
  /** `gpgsig` / `gpgsig-sha256` ヘッダを持つ（署名は引き継がない）。 */
  signed: boolean;
  /** ヘッダ行（継続行を含む、改行なしの生バイト列）。 */
  headers: Buffer[];
  /** 空行の後ろのメッセージ（生バイト列）。 */
  message: Buffer;
}

const PERSON_PATTERN = /^(.*?) ?<([^>]*)> ?(.*)$/s;

/**
 * 1. 処理名: 人物行の解析
 * 2. 処理概要: `Name <email> 1700000000 +0900` 形式を氏名・メール・日時表記に分ける。
 * 3. 実装理由: 形式が崩れた過去コミットでも解析を止めず、可能な範囲で項目を取り出すため。
 * @param value ヘッダ名を除いた値
 * @returns 人物行
 */
export function parsePersonLine(value: string): PersonLine {
  const match = PERSON_PATTERN.exec(value);
  if (!match) return { name: value, email: '', date: '' };
  return { name: match[1] as string, email: match[2] as string, date: match[3] as string };
}

/**
 * 1. 処理名: 人物行の組み立て
 * 2. 処理概要: 氏名・メール・日時表記からヘッダ値を組み立てる。
 * 3. 実装理由: 置換後の氏名・メールで author / committer 行を作り直すため。
 * @param person 人物行
 * @returns ヘッダ値
 */
export function formatPersonLine(person: PersonLine): string {
  return `${person.name} <${person.email}> ${person.date}`;
}

/**
 * 1. 処理名: ヘッダ部とメッセージの分割
 * 2. 処理概要: 最初の空行でヘッダ部とメッセージに分け、ヘッダ部を継続行（先頭が空白）ごとにまとめる。
 * 3. 実装理由: 署名など複数行のヘッダを1つのヘッダとして扱うため。
 * @param content コミットオブジェクトの内容
 * @returns ヘッダ行一覧とメッセージ
 */
function splitHeaders(content: Buffer): { headers: Buffer[]; message: Buffer } {
  const separator = content.indexOf('\n\n');
  const head = separator === -1 ? content : content.subarray(0, separator);
  const message = separator === -1 ? Buffer.alloc(0) : content.subarray(separator + 2);
  const headers: Buffer[] = [];
  let start = 0;
  for (let index = 0; index <= head.length; index++) {
    const atEnd = index === head.length;
    if (atEnd || (head[index] === 0x0a && head[index + 1] !== 0x20)) {
      headers.push(head.subarray(start, index));
      start = index + 1;
    }
  }
  return { headers: headers.filter((header) => header.length > 0), message };
}

/**
 * 1. 処理名: コミットオブジェクト解析
 * 2. 処理概要: コミットオブジェクトの生バイト列を解析する。
 * 3. 実装理由: commit-tree を使わず生オブジェクトを書き直す方式（docs/domain.md 2.3）で、元のバイト列を保持するため。
 * @param content コミットオブジェクトの内容
 * @returns 解析結果
 */
export function parseCommit(content: Buffer): ParsedCommit {
  const { headers, message } = splitHeaders(content);
  const result: ParsedCommit = {
    tree: '',
    parents: [],
    author: { name: '', email: '', date: '' },
    committer: { name: '', email: '', date: '' },
    encoding: null,
    signed: false,
    headers,
    message,
  };
  for (const header of headers) {
    const text = header.toString('utf8');
    const space = text.indexOf(' ');
    const key = space === -1 ? text : text.slice(0, space);
    const value = space === -1 ? '' : text.slice(space + 1);
    applyHeader(result, key, value);
  }
  if (result.tree === '') throw new Error('コミットオブジェクトに tree がありません');
  return result;
}

/**
 * 1. 処理名: ヘッダの反映
 * 2. 処理概要: ヘッダ名に応じて解析結果へ値を設定する。
 * 3. 実装理由: ヘッダ解析の分岐を1か所にまとめるため。
 * @param result 解析結果（更新される）
 * @param key ヘッダ名
 * @param value ヘッダ値
 */
function applyHeader(result: ParsedCommit, key: string, value: string): void {
  switch (key) {
    case 'tree':
      result.tree = value;
      break;
    case 'parent':
      result.parents.push(value);
      break;
    case 'author':
      result.author = parsePersonLine(value);
      break;
    case 'committer':
      result.committer = parsePersonLine(value);
      break;
    case 'encoding':
      result.encoding = value;
      break;
    case 'gpgsig':
    case 'gpgsig-sha256':
      result.signed = true;
      break;
    default:
      break;
  }
}
