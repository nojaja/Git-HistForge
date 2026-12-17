import type { Sha } from '@shared/types';
import { formatPersonLine, parsePersonLine } from './commit-object';
import {
  type HashLookupResult,
  rewriteHashReferences,
  rewritePerson,
  samePerson,
  type UnresolvedHash,
} from './commit-rewrite';
import { applyReplaceRules, type CompiledReplaceRule } from './replace';

/** 注釈付きタグのメッセージ末尾に付く署名ブロックの開始行。 */
const SIGNATURE_STARTS: readonly string[] = Object.freeze([
  '-----BEGIN PGP SIGNATURE-----',
  '-----BEGIN SSH SIGNATURE-----',
  '-----BEGIN SIGNED MESSAGE-----',
]);

/**
 * 1. 処理名: 注釈付きタグの解析結果
 * 2. 処理概要: タグオブジェクトのヘッダ行（継続行を含むまとまり）と、指す先・種別・メッセージを保持する。
 * 3. 実装理由: タグの再作成で、指す先とタガー以外のヘッダをバイト列のまま保つため。
 */
export interface ParsedTag {
  object: Sha;
  type: string;
  /** ヘッダ（継続行を含む1項目ごと、末尾の改行なし）。 */
  headers: Buffer[];
  message: Buffer;
}

/**
 * 1. 処理名: タグの書き換え設定
 * 2. 処理概要: 新しい指す先と、タガー・メッセージへ適用するルール・旧ハッシュ解決関数。
 * 3. 実装理由: タグの付け替え規則（docs/domain.md 2.4）の設定をまとめて渡すため。
 */
export interface TagRewriteOptions {
  /** 新しい指す先（コミットまたは再作成した内側のタグ）。 */
  target: Sha;
  /** タグメッセージへ適用する置換ルール（適用しない設定なら空）。 */
  messageRules: readonly CompiledReplaceRule[];
  /** タガーの氏名・メールへ適用する置換ルール。 */
  personRules: readonly CompiledReplaceRule[];
  /** 旧コミットハッシュの解決関数（書き換えない設定なら null）。 */
  lookupHash: ((token: string) => HashLookupResult) | null;
}

/**
 * 1. 処理名: ヘッダの分割
 * 2. 処理概要: ヘッダ部を行に分け、空白で始まる継続行を直前の項目へまとめる。
 * 3. 実装理由: 複数行にわたる署名ヘッダ（gpgsig）を1項目として扱い、まとめて取り除けるようにするため。
 * @param head ヘッダ部（末尾の空行を含まない）
 * @returns ヘッダ項目
 */
function splitHeaders(head: Buffer): Buffer[] {
  const headers: Buffer[] = [];
  let start = 0;
  while (start < head.length) {
    let end = head.indexOf(0x0a, start);
    while (end !== -1 && head[end + 1] === 0x20) end = head.indexOf(0x0a, end + 1);
    const stop = end === -1 ? head.length : end;
    headers.push(head.subarray(start, stop));
    start = stop + 1;
  }
  return headers;
}

/**
 * 1. 処理名: ヘッダ項目の名前
 * 2. 処理概要: ヘッダ項目の最初の空白までを返す。
 * 3. 実装理由: object・type・tagger・gpgsig を判別するため。
 * @param header ヘッダ項目
 * @returns ヘッダ名
 */
function headerName(header: Buffer): string {
  const space = header.indexOf(0x20);
  return header.subarray(0, space === -1 ? header.length : space).toString('latin1');
}

/**
 * 1. 処理名: ヘッダ項目の値
 * 2. 処理概要: ヘッダ項目の最初の空白より後ろを文字列で返す。
 * 3. 実装理由: object・type・tagger の値を読むため。
 * @param header ヘッダ項目
 * @returns 値
 */
function headerValue(header: Buffer): string {
  const space = header.indexOf(0x20);
  return space === -1 ? '' : header.subarray(space + 1).toString('utf8');
}

/**
 * 1. 処理名: 注釈付きタグの解析
 * 2. 処理概要: タグオブジェクトをヘッダとメッセージに分け、指す先と種別を取り出す。
 * 3. 実装理由: タグの付け替えで、指す先（タグを指すタグの判定を含む）とメッセージを扱うため。
 * @param content タグオブジェクトの内容
 * @returns 解析結果
 */
export function parseTag(content: Buffer): ParsedTag {
  const separator = content.indexOf('\n\n');
  const head = separator === -1 ? content : content.subarray(0, separator);
  const message = separator === -1 ? Buffer.alloc(0) : content.subarray(separator + 2);
  const headers = splitHeaders(head);
  const find = (name: string): string =>
    headerValue(headers.find((header) => headerName(header) === name) ?? Buffer.alloc(0));
  const object = find('object');
  if (!/^[0-9a-f]{40}$/.test(object)) throw new Error('タグオブジェクトの object ヘッダが不正です');
  return { object, type: find('type'), headers, message };
}

/**
 * 1. 処理名: 署名ブロックの除去
 * 2. 処理概要: メッセージ中で行頭から始まる署名ブロック以降を取り除く。
 * 3. 実装理由: 付け替えたタグの署名は無効になるため、署名を引き継がない規則（docs/domain.md 2.4）を守るため。
 * @param message タグメッセージ
 * @returns 署名を除いたメッセージ
 */
export function stripTagSignature(message: Buffer): Buffer {
  const text = message.toString('latin1');
  const positions = SIGNATURE_STARTS.map((marker) => {
    if (text.startsWith(marker)) return 0;
    const index = text.indexOf(`\n${marker}`);
    return index === -1 ? -1 : index + 1;
  }).filter((index) => index !== -1);
  return positions.length === 0 ? message : message.subarray(0, Math.min(...positions));
}

/**
 * 1. 処理名: 注釈付きタグの書き換え
 * 2. 処理概要: 指す先を新しい ID へ替え、タガーとメッセージへルール・旧ハッシュ書き換えを適用し、署名を取り除く。
 *    それ以外のヘッダはバイト列のまま保つ。
 * 3. 実装理由: タガー日時・メッセージを保ったまま新コミットを指すタグを再作成するため（docs/domain.md 2.4）。
 * @param content 元のタグオブジェクトの内容
 * @param options 書き換えの設定
 * @returns 新しいタグオブジェクトの内容と解決できなかった旧ハッシュ
 */
export function rewriteTagObject(
  content: Buffer,
  options: TagRewriteOptions,
): { content: Buffer; unresolved: UnresolvedHash[] } {
  const parsed = parseTag(content);
  const hits: Record<string, number> = {};
  const headers = parsed.headers.flatMap((header): Buffer[] => {
    const name = headerName(header);
    if (name === 'object') return [Buffer.from(`object ${options.target}`)];
    if (name.startsWith('gpgsig')) return [];
    if (name !== 'tagger') return [header];
    const before = parsePersonLine(headerValue(header));
    const after = rewritePerson(before, options.personRules, hits);
    return samePerson(after, before) ? [header] : [Buffer.from(`tagger ${formatPersonLine(after)}`, 'utf8')];
  });
  const byRules = applyReplaceRules(stripTagSignature(parsed.message), options.messageRules).bytes;
  const rewritten = options.lookupHash
    ? rewriteHashReferences(byRules, options.lookupHash)
    : { message: byRules, unresolved: [] };
  const lines = headers.flatMap((header) => [header, Buffer.from('\n')]);
  return { content: Buffer.concat([...lines, Buffer.from('\n'), rewritten.message]), unresolved: rewritten.unresolved };
}
