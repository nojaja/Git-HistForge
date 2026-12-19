import { createGlobMatcher, pathPatternErrorMessage, validateGlobPattern } from '@shared/git-glob';
import { createReplaceRegex, type ReplaceCondition } from '@shared/replace-pattern';
import type { CommitDetail, FileContent, FileDiffRequest, FileText } from '@shared/types';

/** 文字列中の一致位置（UTF-16 のオフセット、末尾を含まない）。 */
export interface TextMatch {
  start: number;
  end: number;
}

/** 一致箇所を色付けして表示する項目。 */
export interface FieldMatches {
  label: string;
  text: string;
  matches: TextMatch[];
}

/** ファイルタブの検索結果。 */
export interface FileSearchResult {
  before: TextMatch[];
  after: TextMatch[];
  fields: FieldMatches[];
  truncated: boolean;
}

/** 選択中のコミットから検索できるメタデータ。 */
export type SearchableCommit = Pick<CommitDetail, 'author' | 'committer' | 'message'>;

const MATCH_LIMIT = 2000;

/**
 * 非 UTF-8 の blob に対するバイト一致では、パターンの UTF-8 バイトを Latin-1 の表示文字にする。
 * @param condition 検索条件
 * @param encoding 検索対象の文字コード
 * @returns 対象に使える検索式。非 UTF-8 に適用できない式では null。
 */
function fileRegex(condition: ReplaceCondition, encoding: FileText['encoding']): RegExp | null {
  if (encoding === 'utf8') return createReplaceRegex(condition, true);
  try {
    if (!condition.isRegex && condition.caseSensitive) {
      const bytes = new TextEncoder().encode(condition.pattern);
      const pattern = Array.from(bytes, (byte) => String.fromCharCode(byte)).join('');
      return createReplaceRegex({ ...condition, pattern }, false);
    }
    return createReplaceRegex(condition, false);
  } catch {
    return null;
  }
}

/**
 * 一致箇所をハイライト用の範囲に変換する。大量に一致しても表示件数を制限する。
 * @param text 検索対象
 * @param regex 検索式
 * @returns 範囲一覧（上限超過を検出するため1件余分に取得する）
 */
function matchRanges(text: string, regex: RegExp): TextMatch[] {
  const ranges: TextMatch[] = [];
  for (const match of text.matchAll(regex)) {
    ranges.push({ start: match.index, end: match.index + match[0].length });
    if (ranges.length > MATCH_LIMIT) break;
  }
  return ranges;
}

/**
 * 検索対象のパスとコミット情報を、項目ごとにまとめる。
 * @param condition 適用対象を含む検索条件
 * @param request 比較する両側のパス
 * @param commit 選択中のコミットの情報
 * @returns 項目名と検索文字列
 */
function searchFields(
  condition: ReplaceCondition,
  request: FileDiffRequest,
  commit?: SearchableCommit,
): Array<[string, string]> {
  const fields: Array<[string, string]> = [];
  if (condition.targets.filePath) {
    if (request.before.path === request.after.path) fields.push(['パス', request.after.path]);
    else fields.push(['変更前のパス', request.before.path], ['変更後のパス', request.after.path]);
  }
  if (condition.targets.commitMessage && commit) fields.push(['メッセージ', commit.message]);
  if (condition.targets.authorCommitter && commit) {
    fields.push(['作成者名', commit.author.name], ['作成者メール', commit.author.email]);
    fields.push(['コミッター名', commit.committer.name], ['コミッターメール', commit.committer.email]);
  }
  return fields;
}

/**
 * 現在のファイルの両側と、指定されたパス・メタデータを同じ条件で照合する。
 * @param condition 検索条件
 * @param request 選択中のファイル
 * @param content 読み込み済みの内容
 * @param commit 選択中のコミットの情報
 * @returns 一致した本文・項目の範囲
 */
export function searchFile(
  condition: ReplaceCondition,
  request: FileDiffRequest,
  content: FileContent | null,
  commit?: SearchableCommit,
): FileSearchResult {
  if (!condition.pattern) throw new Error('検索パターンを入力してください');
  if (!Object.values(condition.targets).some(Boolean)) throw new Error('検索対象を選んでください');
  const regex = createReplaceRegex(condition, true);
  const glob = condition.fileGlobFilter;
  if (glob !== undefined) {
    const problem = validateGlobPattern(glob);
    if (problem) throw new Error(pathPatternErrorMessage(problem));
  }
  const path = request.after.blob === null ? request.before.path : request.after.path;
  const lookupBody = condition.targets.fileContent && (glob === undefined || createGlobMatcher(glob)(path));
  let truncated = false;
  const limit = (matches: TextMatch[]): TextMatch[] => {
    if (matches.length <= MATCH_LIMIT) return matches;
    truncated = true;
    return matches.slice(0, MATCH_LIMIT);
  };
  const body = (side: 'before' | 'after'): TextMatch[] => {
    const file = content?.kind === 'text' ? content[side] : null;
    if (!lookupBody || file === null) return [];
    const matcher = fileRegex(condition, file.encoding);
    return matcher ? limit(matchRanges(file.text, matcher)) : [];
  };
  const before = body('before');
  const after = body('after');
  const fields = searchFields(condition, request, commit)
    .map(([label, text]) => ({ label, text, matches: limit(matchRanges(text, regex)) }))
    .filter(({ matches }) => matches.length > 0);
  return { before, after, fields, truncated };
}

/**
 * 本文以外の一致箇所をハイライト用の断片へ分ける。
 * @param field 一致結果の項目
 * @returns 表示順の断片
 */
export function highlightText(field: FieldMatches): Array<{ text: string; matched: boolean }> {
  const pieces: Array<{ text: string; matched: boolean }> = [];
  let offset = 0;
  for (const { start, end } of field.matches) {
    pieces.push(
      { text: field.text.slice(offset, start), matched: false },
      { text: field.text.slice(start, end), matched: true },
    );
    offset = end;
  }
  pieces.push({ text: field.text.slice(offset), matched: false });
  return pieces;
}
