/** 入力 URI の検証エラー種別。 */
export type SourceUriError = 'EMPTY' | 'HAS_CREDENTIALS' | 'UNSUPPORTED_SCHEME' | 'RELATIVE_PATH';

/** 入力 URI の解析結果。 */
export type SourceUriResult =
  { ok: true; kind: 'https' | 'ssh' | 'local'; uri: string } | { ok: false; code: SourceUriError; message: string };

const MESSAGES: Readonly<Record<SourceUriError, string>> = Object.freeze({
  EMPTY: 'リポジトリの URI またはパスを入力してください',
  HAS_CREDENTIALS:
    'URI に認証情報（ユーザー名・パスワード・トークン）を含めないでください。OS / Git の認証機構（Git Credential Manager・SSH Agent 等）を使用してください',
  UNSUPPORTED_SCHEME: '対応していない形式です（HTTPS / SSH / ローカルパスのみ）',
  RELATIVE_PATH: 'ローカルパスは絶対パスで指定してください',
});

const SCP_LIKE_PATTERN = /^[^/\\@:]+@[^/\\:]+:.+$/;
const WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:[\\/]/;

/**
 * 1. 処理名: 失敗結果の生成
 * 2. 処理概要: エラー種別から失敗結果を作る。
 * 3. 実装理由: エラー種別とメッセージの対応を1か所にまとめるため。
 * @param code エラー種別
 * @returns 失敗結果
 */
function fail(code: SourceUriError): SourceUriResult {
  return { ok: false, code, message: MESSAGES[code] };
}

/**
 * 1. 処理名: URL 形式の判定
 * 2. 処理概要: `https://` / `ssh://` / `file://` の URL を判定する。HTTPS は userinfo、SSH はパスワードを拒否する。
 * 3. 実装理由: 認証情報をアプリへ入力させない制約（AGENTS.md 制約2）を取り込み前に守るため。
 * @param uri 入力 URI
 * @returns 解析結果
 */
function parseUrl(uri: string): SourceUriResult {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return fail('UNSUPPORTED_SCHEME');
  }
  switch (url.protocol) {
    case 'https:':
      return url.username || url.password ? fail('HAS_CREDENTIALS') : { ok: true, kind: 'https', uri };
    case 'ssh:':
      return url.password ? fail('HAS_CREDENTIALS') : { ok: true, kind: 'ssh', uri };
    case 'file:':
      return { ok: true, kind: 'local', uri };
    default:
      return fail('UNSUPPORTED_SCHEME');
  }
}

/**
 * 1. 処理名: 入力 URI の解析
 * 2. 処理概要: 入力を HTTPS / SSH（URL 形式・`user@host:path` 形式）/ ローカル絶対パスに分類し、認証情報を含むものを拒否する。
 * 3. 実装理由: 取り込み前に入力形式を確定し、認証情報を含む URI を保存・使用しないため（docs/specs/workspace-and-session.md 3.2）。
 * @param input 入力文字列
 * @returns 解析結果
 */
export function parseSourceUri(input: string): SourceUriResult {
  const uri = input.trim();
  if (uri === '') return fail('EMPTY');
  if (WINDOWS_DRIVE_PATTERN.test(uri) || uri.startsWith('\\\\') || uri.startsWith('/')) {
    return { ok: true, kind: 'local', uri };
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(uri)) return parseUrl(uri);
  if (SCP_LIKE_PATTERN.test(uri)) return { ok: true, kind: 'ssh', uri };
  return fail('RELATIVE_PATH');
}

/**
 * 1. 処理名: リポジトリ名の推定
 * 2. 処理概要: URI の最後のパス要素から `.git` を除いた名前を返す。ファイル名に使えない文字は `_` に置き換える。
 * 3. 実装理由: ワークスペース名・出力リポジトリのフォルダ名の初期値に使うため（docs/specs/workspace-and-session.md 2章）。
 * @param uri 入力 URI
 * @returns 推定したリポジトリ名（推定できなければ `repo`）
 */
export function inferRepoName(uri: string): string {
  const last =
    uri
      .trim()
      .replace(/[\\/]+$/, '')
      .split(/[\\/:]/)
      .at(-1) ?? '';
  const name = last.replace(/\.git$/i, '').replace(/[<>:"|?*\s]/g, '_');
  return name === '' || name === '.' || name === '..' ? 'repo' : name;
}
