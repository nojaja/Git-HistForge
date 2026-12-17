/** バイナリ判定で調べる先頭バイト数（git の慣習。docs/domain.md 3.1）。 */
export const BINARY_SNIFF_BYTES = 8000;

const LFS_POINTER_PREFIX = Buffer.from('version https://git-lfs.github.com/spec/v1');
const MODE_SYMLINK = '120000';
const MODE_SUBMODULE = '160000';

/** 本文置換の可否に関わるファイルの分類。`text` のみが本文置換の対象。 */
export type ContentClass = 'text' | 'binary' | 'symlink' | 'submodule' | 'lfs_pointer' | 'denied_extension';

/**
 * 1. 処理名: 分類対象のツリーエントリ
 * 2. 処理概要: ファイル分類に必要なツリーエントリの情報（モードとパス）。
 * 3. 実装理由: ツリー解析結果の型に依存せず、分類に必要な最小限の情報だけを受け取るため。
 */
export interface ClassifiableEntry {
  /** git のファイルモード（例: `100644`）。 */
  mode: string;
  /** Git 内部パス。 */
  path: string;
}

/**
 * 1. 処理名: NUL バイト判定
 * 2. 処理概要: 先頭 8,000 バイト以内に NUL（0x00）を含むかを判定する。
 * 3. 実装理由: git と同じ基準でバイナリを判定し、本文置換による破損を防ぐため。
 * @param content blob の内容
 * @returns NUL を含む場合 true
 */
export function containsNulByte(content: Uint8Array): boolean {
  return content.subarray(0, BINARY_SNIFF_BYTES).includes(0);
}

/**
 * 1. 処理名: LFS ポインタ判定
 * 2. 処理概要: blob が Git LFS のポインタファイルかを判定する。
 * 3. 実装理由: LFS ポインタを本文置換から除外し、Dry-Run で LFS 検出警告を出すため（docs/domain.md 3.1）。
 * @param content blob の内容
 * @returns LFS ポインタの場合 true
 */
export function isLfsPointer(content: Uint8Array): boolean {
  return Buffer.from(content.buffer, content.byteOffset, content.byteLength)
    .subarray(0, LFS_POINTER_PREFIX.length)
    .equals(LFS_POINTER_PREFIX);
}

/**
 * 1. 処理名: 拡張子除外判定
 * 2. 処理概要: パスの拡張子が除外リストに含まれるかを、大文字小文字と先頭の `.` の有無を区別せずに判定する。
 * 3. 実装理由: NUL を含まないバイナリ形式（一部の画像等）を利用者が明示的に置換対象から外せるようにするため。
 * @param gitPath Git 内部パス
 * @param denylist 除外する拡張子の一覧（例: `png`, `.psd`）
 * @returns 除外対象の場合 true
 */
export function hasDeniedExtension(gitPath: string, denylist: readonly string[]): boolean {
  const fileName = (gitPath.split('/').at(-1) ?? '').toLowerCase();
  const dot = fileName.lastIndexOf('.');
  if (dot <= 0) return false;
  const extension = fileName.slice(dot + 1);
  return denylist.some((item) => item.replace(/^\./, '').toLowerCase() === extension);
}

/**
 * 1. 処理名: 本文置換対象の分類
 * 2. 処理概要: モード・拡張子・内容から、ファイルを本文置換の対象（text）かそれ以外に分類する。
 * 3. 実装理由: Submodule・シンボリックリンク・LFS ポインタ・バイナリを本文置換から除外する規則を1か所で適用するため。
 * @param entry ツリーエントリ（モードとパス）
 * @param content blob の内容（Submodule は null）
 * @param denylist 除外する拡張子の一覧
 * @returns 分類結果
 */
export function classifyContent(
  entry: ClassifiableEntry,
  content: Uint8Array | null,
  denylist: readonly string[],
): ContentClass {
  if (entry.mode === MODE_SUBMODULE || content === null) return 'submodule';
  if (entry.mode === MODE_SYMLINK) return 'symlink';
  if (hasDeniedExtension(entry.path, denylist)) return 'denied_extension';
  if (isLfsPointer(content)) return 'lfs_pointer';
  if (containsNulByte(content)) return 'binary';
  return 'text';
}
