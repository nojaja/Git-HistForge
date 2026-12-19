import { createGlobMatcher, pathPatternErrorMessage, validateGlobPattern } from '@shared/git-glob';
import type { PathSearchRequest, PathSearchResult } from '@shared/types';

/**
 * 1. 処理名: 検索語のエラー
 * 2. 処理概要: glob として不正な検索語を表す。
 * 3. 実装理由: 入力の誤りを想定外のエラーと区別して利用者へ返すため。
 */
export class PathQueryError extends Error {
  readonly code = 'INVALID_QUERY';

  /**
   * 1. 処理名: 検索語のエラーの生成
   * 2. 処理概要: メッセージを保持する。
   * 3. 実装理由: 種別を code で判定できるようにするため。
   * @param message メッセージ
   */
  constructor(message: string) {
    super(message);
    this.name = 'PathQueryError';
  }
}

/** glob として扱う文字。 */
const GLOB_CHARS = /[*?[\]{}]/;

/**
 * 1. 処理名: パス検索の照合関数
 * 2. 処理概要: 検索語に glob の記号があれば削除ルールと同じ glob で、なければ大小区別なしの部分一致で照合する関数を返す。
 *    glob が不正なら理由を示すエラーとする。
 * 3. 実装理由: 検索した結果と、同じ文字列で作った削除ルールの対象を一致させるため。
 * @param query 検索語
 * @returns 照合関数
 */
export function createPathQueryMatcher(query: string): (path: string) => boolean {
  const trimmed = query.trim();
  if (trimmed === '') return () => true;
  if (!GLOB_CHARS.test(trimmed)) {
    const lower = trimmed.toLowerCase();
    return (path) => path.toLowerCase().includes(lower);
  }
  const error = validateGlobPattern(trimmed);
  if (error) throw new PathQueryError(pathPatternErrorMessage(error));
  return createGlobMatcher(trimmed);
}

/**
 * 1. 処理名: パスの検索
 * 2. 処理概要: パスの一覧から検索語に一致するものを、上限件数まで返す。
 * 3. 実装理由: 履歴内の全ファイルから削除対象を探せるようにするため（docs/specs/gui-views.md 2.2）。
 * @param paths 検索対象のパス（昇順）
 * @param request 検索語・完全一致の指定・上限件数
 * @param request.query 検索語
 * @param request.limit 上限件数
 * @param request.mode 完全一致の指定
 * @returns 検索結果
 */
export function searchPaths(paths: readonly string[], { query, limit, mode }: PathSearchRequest): PathSearchResult {
  const matches = paths.filter(mode === 'exact' ? (path) => path === query : createPathQueryMatcher(query));
  return { paths: matches.slice(0, limit), total: matches.length, truncated: matches.length > limit };
}

/**
 * 1. 処理名: git log の出力からパス一覧を作る
 * 2. 処理概要: NUL 区切りのパス名の出力を、重複を除いた昇順の一覧にする。
 * 3. 実装理由: コミットごとに繰り返し現れるパスを1つにまとめるため。
 * @param output `git log -z --name-only --format=` の出力
 * @returns パスの一覧
 */
export function parseNameOnlyOutput(output: string): string[] {
  const names = output
    .split('\0')
    .map((name) => name.replace(/^\n+/, ''))
    .filter((name) => name !== '');
  return [...new Set(names)].sort();
}
