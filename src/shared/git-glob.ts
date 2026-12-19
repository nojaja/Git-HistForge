import picomatch from 'picomatch';
import type { DeleteRule } from './types';

/** パスパターンの検証エラー種別。 */
export type PathPatternError = 'EMPTY' | 'ABSOLUTE' | 'BACKSLASH' | 'DOT_SEGMENT' | 'INVALID_GLOB';

/** パス・glob 照合関数。引数は Git 内部パス（`/` 区切り・リポジトリルート相対）。 */
export type PathMatcher = (gitPath: string) => boolean;

/** 削除ルールの検証エラー。 */
export interface DeleteRuleError {
  ruleId: string;
  code: PathPatternError;
  message: string;
}

const PATTERN_ERROR_MESSAGES: Readonly<Record<PathPatternError, string>> = Object.freeze({
  EMPTY: 'パターンが空です',
  ABSOLUTE: '先頭に / は付けず、リポジトリルートからの相対パスで指定してください',
  BACKSLASH: '区切り文字には / を使用してください（\\ は使用できません）',
  DOT_SEGMENT: '. や .. のパス要素は使用できません',
  INVALID_GLOB: 'glob パターンを解釈できません',
});

/** picomatch の共通オプション（docs/domain.md 3.1.1: globstar 方式、ドットファイルも対象、`\` を区切りとみなさない）。 */
const GLOB_OPTIONS: picomatch.PicomatchOptions = Object.freeze({ dot: true, windows: false });

/**
 * 履歴検索の入力に glob として扱う記号が含まれるか判定する。
 * @param pattern 検索語またはパターン
 * @returns glob として扱う場合は true
 */
export function hasGlobWildcard(pattern: string): boolean {
  return /[*?[\]{}]/.test(pattern);
}

/**
 * 1. 処理名: パスパターン検証
 * 2. 処理概要: 完全パス・glob パターンが Git 内部パスの形式（相対・`/` 区切り・`.`/`..` なし）に沿うかを検証する。
 * 3. 実装理由: OS 依存のパス表記や意図しない範囲指定を入力時点で弾き、照合結果を予測可能にするため。
 * @param pattern 検証するパターン
 * @returns エラー種別。問題なければ null
 */
export function validatePathPattern(pattern: string): PathPatternError | null {
  if (pattern === '') return 'EMPTY';
  if (pattern.startsWith('/')) return 'ABSOLUTE';
  if (pattern.includes('\\')) return 'BACKSLASH';
  if (pattern.split('/').some((segment) => segment === '.' || segment === '..')) return 'DOT_SEGMENT';
  return null;
}

/**
 * 1. 処理名: glob パターン検証
 * 2. 処理概要: パス形式の検証に加え、glob として解釈できるかを検証する。
 * 3. 実装理由: 置換ルールの fileGlobFilter と削除ルールの glob で同じ検証を行うため。
 * @param pattern 検証する glob パターン
 * @returns エラー種別。問題なければ null
 */
export function validateGlobPattern(pattern: string): PathPatternError | null {
  const pathError = validatePathPattern(pattern);
  if (pathError) return pathError;
  try {
    picomatch.makeRe(pattern, GLOB_OPTIONS);
    return null;
  } catch {
    return 'INVALID_GLOB';
  }
}

/**
 * 1. 処理名: パスパターン検証メッセージ取得
 * 2. 処理概要: パスパターンのエラー種別に対応する利用者向けメッセージを返す。
 * 3. 実装理由: 置換ルール・削除ルールのエラー表示で同じ文言を使うため。
 * @param code エラー種別
 * @returns メッセージ
 */
export function pathPatternErrorMessage(code: PathPatternError): string {
  return PATTERN_ERROR_MESSAGES[code];
}

/**
 * 1. 処理名: glob 照合関数生成
 * 2. 処理概要: globstar 方式（`*` は `/` をまたがない、ドットファイルも対象）の照合関数を生成する。
 * 3. 実装理由: OS に関係なく Git 内部パスに対して同じ結果を返す照合を、ルールごとに一度だけ構築するため。
 * @param pattern glob パターン
 * @returns 照合関数
 */
export function createGlobMatcher(pattern: string): PathMatcher {
  const isMatch = picomatch(pattern, GLOB_OPTIONS);
  return (gitPath) => isMatch(gitPath);
}

/**
 * 1. 処理名: 削除ルール検証
 * 2. 処理概要: ファイル削除ルール（完全パス / glob）のパターンを検証する。
 * 3. 実装理由: 不正なルールが残っている間はリプレイ開始を禁止するため（docs/specs/gui-views.md 3章）。
 * @param rule 検証する削除ルール
 * @returns エラー一覧（問題なければ空）
 */
export function validateDeleteRule(rule: DeleteRule): DeleteRuleError[] {
  const code = rule.kind === 'glob' ? validateGlobPattern(rule.pattern) : validatePathPattern(rule.pattern);
  return code ? [{ ruleId: rule.id, code, message: pathPatternErrorMessage(code) }] : [];
}

/**
 * 1. 処理名: 削除ルール照合関数生成
 * 2. 処理概要: 有効な削除ルール群から、パスに一致した最初のルール ID を返す照合関数を生成する。
 * 3. 実装理由: 削除対象の判定とヒット集計（Dry-Run）を同じ照合で行うため。完全パスは glob 特殊文字を文字どおり扱う。
 * @param rules 削除ルール一覧（登録順）
 * @returns パスに一致したルール ID（一致しなければ null）を返す関数
 */
export function createDeleteMatcher(rules: readonly DeleteRule[]): (gitPath: string) => string | null {
  const matchers = rules
    .filter((rule) => rule.enabled)
    .map((rule) => ({
      id: rule.id,
      matches: rule.kind === 'glob' ? createGlobMatcher(rule.pattern) : (path: string) => path === rule.pattern,
    }));
  return (gitPath) => matchers.find((matcher) => matcher.matches(gitPath))?.id ?? null;
}
