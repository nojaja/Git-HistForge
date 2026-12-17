/**
 * 1. 処理名: Git 実行用環境変数構築
 * 2. 処理概要: すべての `git` CLI 実行に共通で付与する環境変数を生成する（docs/architecture.md 第6・7節）。
 *    - `GIT_TERMINAL_PROMPT=0`: 認証プロンプトによるハング防止（GCM 等の GUI 認証は動作する）
 *    - `GIT_OPTIONAL_LOCKS=0`: 読み取り時の index 更新などによる入力リポジトリへの書き込み防止
 *    - `GIT_NO_REPLACE_OBJECTS=1`: `refs/replace/*` による履歴の差し替えを無視する
 *    - `GIT_LFS_SKIP_SMUDGE=1`: チェックアウト時の LFS 本体ダウンロードを防ぐ
 *    - `LC_ALL=C`: メッセージを英語に固定し、出力の解析を安定させる
 * 3. 実装理由: 非対話の子プロセス実行でのハング、入力リポジトリへの書き込み、実オブジェクトと異なる履歴の処理を防ぐため。
 * @param base ベースとなる環境変数オブジェクト（既定: process.env）
 * @returns 安全な設定を付与した環境変数オブジェクト
 */
export function buildGitEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...base,
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_LFS_SKIP_SMUDGE: '1',
    LC_ALL: 'C',
  };
}
