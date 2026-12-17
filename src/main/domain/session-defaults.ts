import type { RewriteRecipe, VerificationConfig } from '@shared/types';

/**
 * 1. 処理名: 既定レシピの作成
 * 2. 処理概要: ルールなし・空コミット自動ドロップ・旧ハッシュ書き換え有効の初期レシピを作る。
 * 3. 実装理由: 取り込み直後のセッションへ、全ブランチを対象とした初期レシピを設定するため
 *    （docs/specs/workspace-and-session.md）。タグメッセージへのメッセージ置換は、置換漏れを防ぐため既定で有効とする。
 * @param selectedBranches 対象ブランチ
 * @returns 既定レシピ（版数 1）
 */
export function createDefaultRecipe(selectedBranches: readonly string[]): RewriteRecipe {
  return {
    revision: 1,
    selectedBranches: [...selectedBranches],
    replaceRules: [],
    deleteRules: [],
    emptyCommitPolicy: 'drop',
    binaryExtensionDenylist: [],
    squashes: [],
    commitEdits: {},
    applyMessageRulesToTagMessage: true,
    rewriteCommitHashesInMessages: true,
  };
}

/**
 * 1. 処理名: 既定検証設定の作成
 * 2. 処理概要: 検証タスクなし・影響以降モード・`git clean -fd` の初期検証設定を作る。
 * 3. 実装理由: docs/specs/verification-tasks.md の既定値を1か所で定義するため。
 * @returns 既定の検証設定
 */
export function createDefaultVerificationConfig(): VerificationConfig {
  return {
    mode: 'impacted_and_descendants',
    manualSelection: [],
    tasks: [],
    cleanMode: 'fd',
    postSuccessCleanup: null,
  };
}
