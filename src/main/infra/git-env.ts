/**
 * すべての git 実行に共通で付与する環境変数（docs/architecture.md 第7節）。
 * - GIT_TERMINAL_PROMPT=0: 認証プロンプトによるハング防止（GCM 等の GUI 認証は動作する）
 * - GIT_OPTIONAL_LOCKS=0: 読み取り時の index 更新などによる入力リポジトリへの書き込み防止
 */
export function buildGitEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...base,
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
  };
}
