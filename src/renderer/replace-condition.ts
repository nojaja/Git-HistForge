import type { ReplaceCondition } from '@shared/replace-pattern';
import type { ReplaceRule } from '@shared/types';

/**
 * 本文を対象とした初期検索条件を作る。
 * @returns 初期条件
 */
export function newReplaceCondition(): ReplaceCondition {
  return {
    pattern: '',
    isRegex: false,
    caseSensitive: true,
    targets: { fileContent: true, filePath: false, commitMessage: false, authorCommitter: false },
  };
}

/**
 * 検索条件から新しい置換ルールを作る。
 * @param condition 初期条件
 * @param enabled 作成したルールが有効かどうか
 * @returns 新規ルール
 */
export function newReplaceRule(condition: ReplaceCondition = newReplaceCondition(), enabled = true): ReplaceRule {
  return {
    ...condition,
    targets: { ...condition.targets },
    id: `replace-${crypto.randomUUID().slice(0, 8)}`,
    enabled,
    replacement: '',
  };
}
