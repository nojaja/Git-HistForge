import type { Sha } from '@shared/types';
import { EMPTY_TREE_SHA, type GitObjectReader, parseTree, TREE_MODE, type TreeEntry } from './git-object';

/**
 * 1. 処理名: tree エントリの読み出し
 * 2. 処理概要: tree を読み、エントリを名前で引ける形で返す。空ツリー・なし（null）は空とする。
 * 3. 実装理由: 片側にしかないディレクトリも同じ手順で比較するため。
 * @param reader オブジェクト読み出し口
 * @param treeSha tree ID（なしは null）
 * @returns 名前 → エントリ
 */
async function readEntries(reader: GitObjectReader, treeSha: Sha | null): Promise<Map<string, TreeEntry>> {
  if (treeSha === null || treeSha === EMPTY_TREE_SHA) return new Map();
  const object = await reader.read(treeSha);
  if (object?.type !== 'tree') throw new Error(`tree オブジェクトを読み出せません: ${treeSha}`);
  return new Map(parseTree(object.content).map((entry) => [entry.name, entry]));
}

/**
 * 1. 処理名: サブツリー ID の取り出し
 * 2. 処理概要: エントリがサブツリーならその ID、それ以外（ファイル・なし）は null を返す。
 * 3. 実装理由: ファイルとディレクトリが入れ替わった場合もディレクトリ側を再帰比較するため。
 * @param entry エントリ
 * @returns サブツリー ID
 */
function subtreeOf(entry: TreeEntry | undefined): Sha | null {
  return entry?.mode === TREE_MODE ? entry.sha : null;
}

/**
 * 1. 処理名: エントリが通常のファイルか
 * 2. 処理概要: エントリが存在し、サブツリーでないかを判定する。
 * 3. 実装理由: 差分パスにファイルだけを含めるため。
 * @param entry エントリ
 * @returns ファイルなら true
 */
function isFile(entry: TreeEntry | undefined): boolean {
  return entry !== undefined && entry.mode !== TREE_MODE;
}

/**
 * 1. 処理名: 2つのツリーの変更ファイル列挙
 * 2. 処理概要: 同じ ID のサブツリーを飛ばしながら2つのツリーを比較し、追加・削除・変更されたファイルのパスを返す。
 * 3. 実装理由: コミット自身の元の差分を求め、ルールの影響が「直接」入ったかを判定するため（Dry-Run の直接変更判定）。
 * @param reader オブジェクト読み出し口
 * @param before 変更前の tree ID（なしは null）
 * @param after 変更後の tree ID（なしは null）
 * @returns 変更されたファイルのパス集合
 */
export async function diffTreePaths(
  reader: GitObjectReader,
  before: Sha | null,
  after: Sha | null,
): Promise<Set<string>> {
  const paths = new Set<string>();
  await walkTreeDiff(reader, before, after, (path) => paths.add(path));
  return paths;
}

/** ファイル差分の通知先。 */
type ChangedEntry = (path: string, before: TreeEntry | undefined, after: TreeEntry | undefined) => void;

/**
 * 同一のサブツリーを飛ばしながら、変更されたファイルを通知する。
 * @param reader オブジェクト読み出し口
 * @param before 変更前のツリー
 * @param after 変更後のツリー
 * @param onChange ファイル差分の通知先
 * @param prefix パスの接頭辞
 */
export async function walkTreeDiff(
  reader: GitObjectReader,
  before: Sha | null,
  after: Sha | null,
  onChange: ChangedEntry,
  prefix = '',
): Promise<void> {
  if (before === after) return;
  const [left, right] = await Promise.all([readEntries(reader, before), readEntries(reader, after)]);
  for (const name of new Set([...left.keys(), ...right.keys()])) {
    await diffEntry(reader, left.get(name), right.get(name), `${prefix}${name}`, onChange);
  }
}

/**
 * 1. 処理名: 同名エントリの比較
 * 2. 処理概要: 同じ名前のエントリを比較し、ファイルの変化はパスを加え、サブツリーは再帰比較する。
 * 3. 実装理由: ファイルとディレクトリの入れ替わりを含めて、変化したファイルをすべて列挙するため。
 * @param reader オブジェクト読み出し口
 * @param a 変更前のエントリ（なしは undefined）
 * @param b 変更後のエントリ（なしは undefined）
 * @param path エントリのパス
 * @param onChange ファイル差分の通知先
 */
async function diffEntry(
  reader: GitObjectReader,
  a: TreeEntry | undefined,
  b: TreeEntry | undefined,
  path: string,
  onChange: ChangedEntry,
): Promise<void> {
  if (a?.sha === b?.sha && a?.mode === b?.mode) return;
  if (isFile(a) || isFile(b)) onChange(path, isFile(a) ? a : undefined, isFile(b) ? b : undefined);
  const subtreeA = subtreeOf(a);
  const subtreeB = subtreeOf(b);
  if (subtreeA === null && subtreeB === null) return;
  await walkTreeDiff(reader, subtreeA, subtreeB, onChange, `${path}/`);
}
