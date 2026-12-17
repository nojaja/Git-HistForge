import type { CommitMetadataOverride, Sha, UnresolvedHashReason } from '@shared/types';
import { formatPersonLine, type ParsedCommit, type PersonLine } from './commit-object';
import { findHashTokens } from './hash-reference';
import { applyReplaceRules, type CompiledReplaceRule } from './replace';

/** 旧ハッシュの参照先の解決結果。 */
export type HashLookupResult = { kind: 'resolved'; sha: Sha } | { kind: 'unresolved'; reason: UnresolvedHashReason };

/** 解決できなかった旧ハッシュ。 */
export interface UnresolvedHash {
  token: string;
  reason: UnresolvedHashReason;
}

/** コミットのメタデータ（氏名・メール・日時・メッセージ）。 */
export interface CommitMetadata {
  author: PersonLine;
  committer: PersonLine;
  message: Buffer;
}

/** メタデータ書き換えの設定。 */
export interface MetadataRewriteOptions {
  messageRules: readonly CompiledReplaceRule[];
  personRules: readonly CompiledReplaceRule[];
  /** 旧ハッシュ書き換えを行う場合の解決関数（無効なら null）。 */
  lookupHash: ((token: string) => HashLookupResult) | null;
  edit: CommitMetadataOverride | undefined;
}

/** メタデータ書き換えの結果。 */
export interface MetadataRewrite {
  metadata: CommitMetadata;
  /** 元のメタデータから変わった。 */
  changed: boolean;
  /** 置換ルールまたは個別編集で変わった（旧ハッシュ書き換えだけの変化は含まない）。 */
  directlyChanged: boolean;
  hits: Record<string, number>;
  unresolved: UnresolvedHash[];
}

/**
 * 1. 処理名: ヒット件数の加算
 * 2. 処理概要: ルールごとのヒット件数を集計先へ加える（0件は加えない）。
 * 3. 実装理由: 氏名・メール・メッセージそれぞれのヒットを1つの集計にまとめるため。
 * @param target 集計先（更新される）
 * @param hits 加えるヒット件数
 */
export function addHits(target: Record<string, number>, hits: Readonly<Record<string, number>>): void {
  for (const [id, count] of Object.entries(hits)) {
    if (count > 0) target[id] = (target[id] ?? 0) + count;
  }
}

/**
 * 1. 処理名: 人物行への置換ルール適用
 * 2. 処理概要: 氏名とメールへそれぞれ置換ルールを適用する。日時表記は変更しない。
 * 3. 実装理由: Author / Committer（およびタガー）の氏名・メールの置換（docs/domain.md 2.3）を1か所にまとめるため。
 * @param person 人物行
 * @param rules authorCommitter 対象の置換ルール
 * @param hits ヒット件数の集計先（更新される）
 * @returns 置換後の人物行
 */
export function rewritePerson(
  person: PersonLine,
  rules: readonly CompiledReplaceRule[],
  hits: Record<string, number>,
): PersonLine {
  if (rules.length === 0) return person;
  const name = applyReplaceRules(Buffer.from(person.name, 'utf8'), rules);
  const email = applyReplaceRules(Buffer.from(person.email, 'utf8'), rules);
  addHits(hits, name.hits);
  addHits(hits, email.hits);
  return { name: name.bytes.toString('utf8'), email: email.bytes.toString('utf8'), date: person.date };
}

/**
 * 1. 処理名: 旧コミットハッシュの書き換え
 * 2. 処理概要: メッセージ中のハッシュ候補を解決し、解決できたものを同じ桁数の新 SHA へ置き換える。
 * 3. 実装理由: 履歴書き換え後もメッセージ中のコミット参照が有効なまま残るようにするため（docs/domain.md 2.2.2）。
 * @param message メッセージのバイト列
 * @param lookup ハッシュ候補の解決関数
 * @returns 書き換え後のメッセージと解決できなかった候補
 */
export function rewriteHashReferences(
  message: Buffer,
  lookup: (token: string) => HashLookupResult,
): { message: Buffer; unresolved: UnresolvedHash[] } {
  const text = message.toString('latin1');
  const unresolved: UnresolvedHash[] = [];
  let output = '';
  let cursor = 0;
  for (const { token, index } of findHashTokens(message)) {
    const result = lookup(token);
    if (result.kind === 'unresolved') {
      unresolved.push({ token, reason: result.reason });
      continue;
    }
    output += text.slice(cursor, index) + result.sha.slice(0, token.length);
    cursor = index + token.length;
  }
  if (cursor === 0) return { message, unresolved };
  return { message: Buffer.from(output + text.slice(cursor), 'latin1'), unresolved };
}

/**
 * 1. 処理名: 個別編集の適用
 * 2. 処理概要: 指定された項目だけを上書きし、未指定の項目は元の値（ルール適用後）を保つ。
 * 3. 実装理由: 個別編集をルール置換結果より優先する規則（docs/domain.md 2.3）を守るため。
 * @param metadata ルール適用後のメタデータ
 * @param edit 個別編集
 * @returns 編集後のメタデータ
 */
export function applyMetadataEdit(metadata: CommitMetadata, edit: CommitMetadataOverride | undefined): CommitMetadata {
  if (!edit) return metadata;
  return {
    author: {
      name: edit.authorName ?? metadata.author.name,
      email: edit.authorEmail ?? metadata.author.email,
      date: edit.authorDate ?? metadata.author.date,
    },
    committer: {
      name: edit.committerName ?? metadata.committer.name,
      email: edit.committerEmail ?? metadata.committer.email,
      date: edit.committerDate ?? metadata.committer.date,
    },
    message: edit.message === undefined ? metadata.message : Buffer.from(edit.message, 'utf8'),
  };
}

/**
 * 1. 処理名: 人物行の比較
 * 2. 処理概要: 氏名・メール・日時表記がすべて等しいかを判定する。
 * 3. 実装理由: メタデータの変化を判定するため。
 * @param a 人物行 a
 * @param b 人物行 b
 * @returns 等しければ true
 */
export function samePerson(a: PersonLine, b: PersonLine): boolean {
  return a.name === b.name && a.email === b.email && a.date === b.date;
}

/**
 * 1. 処理名: メタデータの比較
 * 2. 処理概要: Author・Committer・メッセージがすべて等しいかを判定する。
 * 3. 実装理由: 置換・旧ハッシュ書き換え・個別編集のどの段階で変化したかを判定するため。
 * @param a メタデータ a
 * @param b メタデータ b
 * @returns 等しければ true
 */
export function sameMetadata(a: CommitMetadata, b: CommitMetadata): boolean {
  return samePerson(a.author, b.author) && samePerson(a.committer, b.committer) && a.message.equals(b.message);
}

/**
 * 1. 処理名: コミットメタデータの書き換え
 * 2. 処理概要: 置換ルール → 旧ハッシュ書き換え → 個別編集の順（docs/domain.md 第3節の 4・5）でメタデータを書き換える。
 * 3. 実装理由: Dry-Run とリプレイで同じ順序・同じ結果を保証するため。
 * @param parsed 元のコミット
 * @param options 書き換えの設定
 * @returns 書き換え結果
 */
export function rewriteMetadata(parsed: ParsedCommit, options: MetadataRewriteOptions): MetadataRewrite {
  const original: CommitMetadata = { author: parsed.author, committer: parsed.committer, message: parsed.message };
  const hits: Record<string, number> = {};
  const message = applyReplaceRules(parsed.message, options.messageRules);
  addHits(hits, message.hits);
  const byRules: CommitMetadata = {
    author: rewritePerson(parsed.author, options.personRules, hits),
    committer: rewritePerson(parsed.committer, options.personRules, hits),
    message: message.bytes,
  };
  const hashes = options.lookupHash
    ? rewriteHashReferences(byRules.message, options.lookupHash)
    : { message: byRules.message, unresolved: [] };
  const byHashes: CommitMetadata = { ...byRules, message: hashes.message };
  const metadata = applyMetadataEdit(byHashes, options.edit);
  return {
    metadata,
    changed: !sameMetadata(original, metadata),
    directlyChanged: !sameMetadata(original, byRules) || !sameMetadata(byHashes, metadata),
    hits,
    unresolved: hashes.unresolved,
  };
}

/** 新しいコミットの内容。 */
export interface NewCommitContent {
  tree: Sha;
  /** 新しい親の SHA（出力リポジトリ側）。 */
  parents: readonly Sha[];
  metadata: CommitMetadata;
}

/**
 * 1. 処理名: ヘッダ名の取得
 * 2. 処理概要: ヘッダ行の先頭（最初の空白まで）をヘッダ名として返す。
 * 3. 実装理由: 生のヘッダ行を書き換え対象かどうか判定するため。
 * @param header ヘッダ行
 * @returns ヘッダ名
 */
function headerKey(header: Buffer): string {
  const space = header.indexOf(0x20);
  return header.subarray(0, space === -1 ? header.length : space).toString('latin1');
}

/**
 * 1. 処理名: ヘッダ行の書き換え
 * 2. 処理概要: tree・author・committer を新しい値へ置き換え、parent と署名を除き、その他は元のバイト列のまま返す。
 * 3. 実装理由: encoding 等の未知のヘッダと変更のない人物行を元のバイト列で保つため（docs/domain.md 2.3）。
 * @param header 元のヘッダ行
 * @param parsed 元のコミット
 * @param content 新しいコミットの内容
 * @returns 書き換え後のヘッダ行（除く場合は空配列）
 */
function rewriteHeader(header: Buffer, parsed: ParsedCommit, content: NewCommitContent): Buffer[] {
  switch (headerKey(header)) {
    case 'tree':
      return [Buffer.from(`tree ${content.tree}`), ...content.parents.map((sha) => Buffer.from(`parent ${sha}`))];
    case 'parent':
    case 'gpgsig':
    case 'gpgsig-sha256':
      return [];
    case 'author':
      return [personHeader('author', parsed.author, content.metadata.author, header)];
    case 'committer':
      return [personHeader('committer', parsed.committer, content.metadata.committer, header)];
    default:
      return [header];
  }
}

/**
 * 1. 処理名: 人物ヘッダ行の組み立て
 * 2. 処理概要: 人物行が変わっていなければ元のバイト列を、変わっていれば組み立て直したヘッダ行を返す。
 * 3. 実装理由: 変更のないヘッダを元のバイト列で保つため。
 * @param key ヘッダ名
 * @param before 元の人物行
 * @param after 新しい人物行
 * @param raw 元のヘッダ行
 * @returns ヘッダ行
 */
function personHeader(key: string, before: PersonLine, after: PersonLine, raw: Buffer): Buffer {
  return samePerson(before, after) ? raw : Buffer.from(`${key} ${formatPersonLine(after)}`, 'utf8');
}

/**
 * 1. 処理名: 新しいコミットオブジェクトの組み立て
 * 2. 処理概要: 元のヘッダ順を保ちながら tree・parent・人物行を書き換え、署名を除いてメッセージを付ける。
 * 3. 実装理由: commit-tree を使わず生のコミットオブジェクトを書き込む方式（docs/domain.md 2.3）で、
 *    Dry-Run の予測 SHA とリプレイ結果を一致させるため。
 * @param parsed 元のコミット
 * @param content 新しいコミットの内容
 * @returns コミットオブジェクトの内容
 */
export function buildCommitObject(parsed: ParsedCommit, content: NewCommitContent): Buffer {
  const headers = parsed.headers.flatMap((header) => rewriteHeader(header, parsed, content));
  const lines = headers.flatMap((header) => [header, Buffer.from('\n')]);
  return Buffer.concat([...lines, Buffer.from('\n'), content.metadata.message]);
}
