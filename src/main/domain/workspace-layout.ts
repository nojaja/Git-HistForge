import { join } from 'node:path';

/** ワークスペース内の各ファイル・ディレクトリの絶対パス（docs/architecture.md 第3節）。 */
export interface WorkspaceLayout {
  root: string;
  outputRepo: string;
  scriptDir: string;
  sourceMirror: string;
  sessionFile: string;
  commitMap: string;
  executionLog: string;
  /** 出力リポジトリの core.hooksPath に指定する空ディレクトリ。 */
  emptyHooksDir: string;
  /** オブジェクト書き込み用の一時ファイル置き場（出力リポジトリの .git 内）。 */
  objectTempDir: string;
}

/** 出力リポジトリの core.hooksPath（作業ツリーのルートからの相対パス）。 */
export const EMPTY_HOOKS_RELATIVE = '.git/histforge-empty-hooks';

/**
 * 1. 処理名: ワークスペースのパス算出
 * 2. 処理概要: ワークスペースのルートと出力リポジトリのフォルダ名から、各ファイル・ディレクトリの絶対パスを求める。
 * 3. 実装理由: session.json には相対名（repoDirName）のみを保持し、フォルダを移動しても再開できるようにするため。
 * @param root ワークスペースのルート（絶対パス）
 * @param repoDirName 出力リポジトリのフォルダ名
 * @returns 各パス
 */
export function workspaceLayout(root: string, repoDirName: string): WorkspaceLayout {
  const outputRepo = join(root, repoDirName);
  return {
    root,
    outputRepo,
    scriptDir: join(root, 'script'),
    sourceMirror: join(root, '.source-mirror'),
    sessionFile: join(root, 'session.json'),
    commitMap: join(root, 'commit-map.jsonl'),
    executionLog: join(root, 'execution-log.jsonl'),
    emptyHooksDir: join(outputRepo, ...EMPTY_HOOKS_RELATIVE.split('/')),
    objectTempDir: join(outputRepo, '.git', 'histforge-tmp'),
  };
}

/** 出力リポジトリのフォルダ名として使えない名前（ワークスペースの予約名）。 */
const RESERVED_REPO_DIR_NAMES = new Set([
  'script',
  '.source-mirror',
  'session.json',
  'commit-map.jsonl',
  'execution-log.jsonl',
]);

/**
 * 1. 処理名: フォルダ名の検証
 * 2. 処理概要: ワークスペース名・出力リポジトリ名が1階層のフォルダ名として使え、予約名と重ならないかを検証する。
 * 3. 実装理由: 入力されたフォルダ名でワークスペース外や予約ファイルを指してしまうことを防ぐため。
 * @param name フォルダ名
 * @param reserved 予約名と重なってはいけない（出力リポジトリ名）
 * @returns 問題があればメッセージ、なければ null
 */
export function folderNameProblem(name: string, reserved: boolean): string | null {
  if (name.trim() === '' || name === '.' || name === '..') return 'フォルダ名を入力してください';
  if (/[\\/<>:"|?*]/.test(name) || [...name].some((character) => (character.codePointAt(0) ?? 0) < 0x20)) {
    return 'フォルダ名に使用できない文字が含まれています';
  }
  if (/[. ]$/.test(name)) return 'フォルダ名の末尾にドットや空白は使用できません';
  if (reserved && RESERVED_REPO_DIR_NAMES.has(name.toLowerCase())) return 'ワークスペースの予約名は使用できません';
  return null;
}
