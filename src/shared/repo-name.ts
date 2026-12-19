/**
 * 1. 処理名: リポジトリ名の推定
 * 2. 処理概要: URI の最後のパス要素から `.git` を除いた名前を返す。ファイル名に使えない文字は `_` に置き換える。
 * 3. 実装理由: ワークスペース名・出力リポジトリのフォルダ名の初期値に使うため（docs/specs/workspace-and-session.md 2章）。
 * @param uri 入力 URI
 * @returns 推定したリポジトリ名（推定できなければ `repo`）
 */
export function inferRepoName(uri: string): string {
  const input = uri.trim();
  let path = input;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(input)) {
    try {
      path = decodeURI(new URL(input).pathname);
    } catch {
      return 'repo';
    }
  }
  const last =
    path
      .replace(/[\\/]+$/, '')
      .split(/[\\/:]/)
      .at(-1) ?? '';
  const name = last
    .replace(/\.git$/i, '')
    .replace(/[<>:"|?*\s]/g, '_')
    .replace(/\.+$/, '');
  return name === '' || name === '.' || name === '..' ? 'repo' : name;
}
