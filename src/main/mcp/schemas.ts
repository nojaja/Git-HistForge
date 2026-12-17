import type {
  CommitMetadataOverride,
  DeleteRule,
  ReplaceRule,
  SquashDirective,
  VerificationConfig,
  VerificationTask,
} from '@shared/types';
import { z } from 'zod';

/** コミットの SHA（SHA-1、小文字 40 桁）。 */
export const shaSchema = z.string().regex(/^[0-9a-f]{40}$/, 'SHA は小文字 16 進 40 桁で指定してください');

/** 編集レシピの版数。 */
export const revisionSchema = z.number().int().nonnegative();

/** 確認フラグ（取り消せない操作・任意のコマンドを登録する操作で必須、docs/specs/mcp-interface.md 5.3）。 */
export const confirmSchema = z.boolean().optional().describe('取り消せない操作・任意のコマンドの登録には true が必要');

/** 範囲取得の開始位置。 */
export const offsetSchema = z.number().int().nonnegative().default(0);

/**
 * 1. 処理名: 件数の上限スキーマ
 * 2. 処理概要: 1〜max の整数（既定値付き）のスキーマを作る。
 * 3. 実装理由: 範囲取得のツールで、一度に返す件数を制限するため。
 * @param max 上限
 * @param fallback 既定値
 * @returns スキーマ
 */
export function limitSchema(max: number, fallback: number) {
  return z.number().int().min(1).max(max).default(fallback);
}

/** 文字列置換ルール（src/shared/types/recipe.ts の ReplaceRule）。 */
export const replaceRuleSchema: z.ZodType<ReplaceRule> = z.strictObject({
  id: z.string().min(1),
  enabled: z.boolean(),
  pattern: z.string(),
  replacement: z.string(),
  isRegex: z.boolean(),
  caseSensitive: z.boolean(),
  targets: z.strictObject({
    fileContent: z.boolean(),
    filePath: z.boolean(),
    commitMessage: z.boolean(),
    authorCommitter: z.boolean(),
  }),
  fileGlobFilter: z.string().exactOptional(),
});

/** ファイル削除ルール。 */
export const deleteRuleSchema: z.ZodType<DeleteRule> = z.strictObject({
  id: z.string().min(1),
  enabled: z.boolean(),
  kind: z.enum(['path', 'glob']),
  pattern: z.string(),
});

/** Squash の指定。 */
export const squashSchema: z.ZodType<SquashDirective> = z.strictObject({
  commit: shaSchema,
  into: shaSchema,
  metadataFrom: z.enum(['A', 'B']),
  message: z.string().nullable(),
});

/** 個別コミットのメタデータ編集。 */
export const commitEditSchema: z.ZodType<CommitMetadataOverride> = z.strictObject({
  authorName: z.string().exactOptional(),
  authorEmail: z.string().exactOptional(),
  authorDate: z.string().exactOptional(),
  committerName: z.string().exactOptional(),
  committerEmail: z.string().exactOptional(),
  committerDate: z.string().exactOptional(),
  message: z.string().exactOptional(),
});

/** 検証タスクのシェル。 */
const shellSchema = z.enum(['cmd', 'powershell', 'bash', 'sh']);

/** 検証タスク。 */
const verificationTaskSchema: z.ZodType<VerificationTask> = z.strictObject({
  id: z.string().min(1),
  name: z.string(),
  enabled: z.boolean(),
  sourceType: z.enum(['in_repo', 'external_script']),
  command: z.string(),
  workingSubDir: z.string(),
  env: z.record(z.string(), z.string()),
  timeoutSec: z.number(),
  shell: shellSchema.exactOptional(),
});

/** 検証設定（src/shared/types/verification.ts の VerificationConfig）。 */
export const verificationConfigSchema: z.ZodType<VerificationConfig> = z.strictObject({
  mode: z.enum(['impacted_and_descendants', 'directly_modified_only', 'all_commits', 'manual_selection']),
  manualSelection: z.array(z.string()),
  tasks: z.array(verificationTaskSchema),
  cleanMode: z.enum(['fd', 'fdx']),
  postSuccessCleanup: z.strictObject({ command: z.string(), shell: shellSchema.exactOptional() }).nullable(),
});

/**
 * 1. 処理名: 共有型の出力スキーマ
 * 2. 処理概要: JSON Schema 上は任意のオブジェクトとし、TypeScript 上は指定した共有型として扱うスキーマを返す。
 * 3. 実装理由: Dry-Run 結果やコミット詳細など、構造の正本が src/shared/types にある値をそのまま返すため
 *    （出力スキーマで構造を二重に定義しない）。
 * @returns スキーマ
 */
export function sharedObject<T extends object>(): z.ZodType<T> {
  return z.looseObject({}) as unknown as z.ZodType<T>;
}
