import { z } from 'zod';

/** 文字列置換ルールの入力形式。 */
export const replaceRuleSchema = z.strictObject({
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

/** ファイル削除ルールの入力形式。 */
export const deleteRuleSchema = z.strictObject({
  id: z.string().min(1),
  enabled: z.boolean(),
  kind: z.enum(['path', 'glob']),
  pattern: z.string(),
});
