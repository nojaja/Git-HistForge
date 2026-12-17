/** Windows で作業ツリーへ展開できないパスの理由。 */
export type WindowsPathProblem = 'RESERVED_NAME' | 'INVALID_CHARACTER' | 'TRAILING_DOT_OR_SPACE';

const RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const INVALID_CHARACTERS = /[<>:"|?*\\]/;
/** 制御文字（U+0000〜U+001F）の上限。 */
const LAST_CONTROL_CHARACTER = 0x1f;

/**
 * 1. 処理名: 使用できない文字の判定
 * 2. 処理概要: Windows のファイル名に使用できない記号・制御文字を含むかを判定する。
 * 3. 実装理由: 制御文字を正規表現へ直接書かずに判定するため。
 * @param segment パス要素
 * @returns 使用できない文字を含めば true
 */
function hasInvalidCharacter(segment: string): boolean {
  if (INVALID_CHARACTERS.test(segment)) return true;
  return [...segment].some((character) => (character.codePointAt(0) ?? 0) <= LAST_CONTROL_CHARACTER);
}

/**
 * 1. 処理名: Windows 非互換パスの判定
 * 2. 処理概要: パスの各要素について、予約名・使用できない文字・末尾のドット／空白を判定する。
 * 3. 実装理由: 検証や手動修正で作業ツリーへ展開できないコミットを Dry-Run で事前に警告するため（Windows 優先: AGENTS.md 制約5）。
 * @param gitPath Git 内部パス
 * @returns 問題の種別（問題なければ null）
 */
export function windowsPathProblem(gitPath: string): WindowsPathProblem | null {
  for (const segment of gitPath.split('/')) {
    if (RESERVED_NAMES.test(segment)) return 'RESERVED_NAME';
    if (hasInvalidCharacter(segment)) return 'INVALID_CHARACTER';
    if (/[. ]$/.test(segment)) return 'TRAILING_DOT_OR_SPACE';
  }
  return null;
}

/**
 * 1. 処理名: 大文字小文字だけが異なるパスの検出
 * 2. 処理概要: 大文字小文字を区別しないファイルシステムで同じパスになるファイルの組を返す。
 * 3. 実装理由: Windows の作業ツリーでファイルが上書きされる問題を Dry-Run で事前に警告するため。
 * @param paths 1つのツリー内のファイルパス一覧
 * @returns 衝突するパスの組（各組は2件以上）
 */
export function findCaseCollisions(paths: Iterable<string>): string[][] {
  const groups = new Map<string, string[]>();
  for (const path of paths) {
    const key = path.toLowerCase();
    const group = groups.get(key) ?? [];
    group.push(path);
    groups.set(key, group);
  }
  return [...groups.values()].filter((group) => group.length > 1);
}
