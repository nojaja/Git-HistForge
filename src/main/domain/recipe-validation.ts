import { type PathPatternError, validateDeleteRule } from '@shared/git-glob';
import type { CommitMetadataOverride, RewriteRecipe, Sha } from '@shared/types';
import { collectReachable, type DagCommit } from './dag';
import { type ReplaceRuleErrorCode, validateReplaceRule } from './replace';
import { type SquashErrorCode, type SquashValidation, validateSquashes } from './squash';

/** レシピ検証エラー種別（置換・削除・Squash の各検証のエラー種別を含む）。 */
export type RecipeErrorCode =
  | 'NO_BRANCH_SELECTED'
  | 'UNKNOWN_BRANCH'
  | 'DUPLICATE_RULE_ID'
  | 'UNKNOWN_EDIT_COMMIT'
  | 'INVALID_DATE'
  | ReplaceRuleErrorCode
  | PathPatternError
  | SquashErrorCode;

/** レシピ検証エラー。 */
export interface RecipeError {
  code: RecipeErrorCode;
  message: string;
  /** 対象（ブランチ名・ルール ID・コミット SHA）。 */
  target?: string;
}

/** レシピ検証に使うリポジトリの情報。 */
export interface RecipeContext {
  /** ブランチ名 → 先端コミット。 */
  heads: Readonly<Record<string, Sha>>;
  /** 全ブランチから到達可能なコミット表。 */
  commits: ReadonlyMap<Sha, DagCommit>;
  /** コミット → 付いている参照名。 */
  refsByCommit: ReadonlyMap<Sha, readonly string[]>;
}

/** レシピ検証の結果。 */
export interface RecipeValidation {
  errors: RecipeError[];
  squash: SquashValidation;
  /** 選択ブランチから到達可能なコミット。 */
  included: Set<Sha>;
}

/** Git の生の日時表記（UNIX 秒とタイムゾーン）。 */
const RAW_DATE_PATTERN = /^\d+ [+-]\d{4}$/;

/**
 * 1. 処理名: 対象ブランチの検証
 * 2. 処理概要: 対象ブランチが1つ以上あり、すべて存在するかを検証する。
 * 3. 実装理由: 対象ブランチがない、または取り込み後に存在しないブランチを指すレシピでリプレイを開始させないため。
 * @param branches 対象ブランチ
 * @param heads ブランチ名 → 先端コミット
 * @returns エラー一覧
 */
function validateBranches(branches: readonly string[], heads: Readonly<Record<string, Sha>>): RecipeError[] {
  if (branches.length === 0) return [{ code: 'NO_BRANCH_SELECTED', message: '対象ブランチを1つ以上選択してください' }];
  return branches
    .filter((branch) => !Object.hasOwn(heads, branch))
    .map((branch) => ({ code: 'UNKNOWN_BRANCH', message: 'ブランチが存在しません', target: branch }));
}

/**
 * 1. 処理名: ルール ID の重複検証
 * 2. 処理概要: 置換ルールと削除ルールを通じて ID が重複していないかを検証する。
 * 3. 実装理由: ヒット集計・MCP での指定をルール ID で一意に行うため。
 * @param recipe 編集レシピ
 * @returns エラー一覧
 */
function validateRuleIds(recipe: RewriteRecipe): RecipeError[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const { id } of [...recipe.replaceRules, ...recipe.deleteRules]) {
    if (seen.has(id)) duplicates.add(id);
    seen.add(id);
  }
  return [...duplicates].map((id) => ({
    code: 'DUPLICATE_RULE_ID',
    message: 'ルール ID が重複しています',
    target: id,
  }));
}

/**
 * 1. 処理名: 個別編集の日時検証
 * 2. 処理概要: Author / Committer 日時が `<UNIX秒> <+-hhmm>` 形式かを検証する。
 * 3. 実装理由: 不正な日時でコミットオブジェクトを作らないため。
 * @param edit 個別編集
 * @returns 形式が正しければ true
 */
function hasValidDates(edit: CommitMetadataOverride): boolean {
  return [edit.authorDate, edit.committerDate].every((date) => date === undefined || RAW_DATE_PATTERN.test(date));
}

/**
 * 1. 処理名: 個別編集の検証
 * 2. 処理概要: 編集対象のコミットが対象 DAG に含まれ、日時が正しい形式かを検証する。
 * 3. 実装理由: 対象外のコミットへの編集が気付かれずに無視されることを防ぐため。
 * @param edits 元コミット → 個別編集
 * @param included 対象コミット
 * @returns エラー一覧
 */
function validateEdits(edits: RewriteRecipe['commitEdits'], included: ReadonlySet<Sha>): RecipeError[] {
  return Object.entries(edits).flatMap(([sha, edit]): RecipeError[] => {
    if (!included.has(sha)) {
      return [{ code: 'UNKNOWN_EDIT_COMMIT', message: '対象ブランチに含まれないコミットの編集です', target: sha }];
    }
    if (!hasValidDates(edit)) {
      return [{ code: 'INVALID_DATE', message: '日時は「UNIX秒 +hhmm」の形式で指定してください', target: sha }];
    }
    return [];
  });
}

/**
 * 1. 処理名: 編集レシピの検証
 * 2. 処理概要: 対象ブランチ・置換ルール・削除ルール・ルール ID・Squash・個別編集を検証し、エラー一覧と
 *    Squash の検証結果・対象コミット集合を返す。
 * 3. 実装理由: エラーのあるレシピの保存とリプレイ開始を禁止するため（docs/specs/rewrite-rules-and-plan.md 第4節）。
 * @param recipe 編集レシピ
 * @param context リポジトリの情報
 * @returns 検証結果
 */
export function validateRecipe(recipe: RewriteRecipe, context: RecipeContext): RecipeValidation {
  const branchErrors = validateBranches(recipe.selectedBranches, context.heads);
  const tips = recipe.selectedBranches.flatMap((branch) =>
    Object.hasOwn(context.heads, branch) ? [context.heads[branch] as Sha] : [],
  );
  const included = collectReachable(context.commits, tips);
  const squash = validateSquashes(recipe.squashes, { commits: context.commits, included }, context.refsByCommit);
  const ruleErrors = [
    ...recipe.replaceRules.flatMap(validateReplaceRule),
    ...recipe.deleteRules.flatMap(validateDeleteRule),
  ].map((error) => ({ code: error.code, message: error.message, target: error.ruleId }));
  const errors = [
    ...branchErrors,
    ...ruleErrors,
    ...validateRuleIds(recipe),
    ...squash.errors.map((error) => ({ code: error.code, message: error.message, target: error.commit })),
    ...validateEdits(recipe.commitEdits, included),
  ];
  return { errors, squash, included };
}
