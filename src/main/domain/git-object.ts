import { createHash } from 'node:crypto';
import type { Sha } from '@shared/types';

/** git のオブジェクト種別。 */
export type GitObjectKind = 'blob' | 'tree' | 'commit' | 'tag';

/** Git オブジェクトの種別と生データ。 */
export interface GitObject {
  type: GitObjectKind;
  content: Buffer;
}

/**
 * 1. 処理名: オブジェクト読み出し口
 * 2. 処理概要: SHA を指定して git オブジェクトの種別と内容を読み出すインターフェース。存在しなければ null。
 * 3. 実装理由: ドメインロジック（ツリー変換・Dry-Run）を git プロセスに依存させず、テストでは
 *    メモリ上のオブジェクトで検証できるようにするため（依存関係逆転）。
 */
export interface GitObjectReader {
  read(sha: Sha): Promise<GitObject | null>;
}

/**
 * 1. 処理名: 新規オブジェクトの受け口
 * 2. 処理概要: ツリー変換・コミット組み立てで新しく作ったオブジェクトの種別・ID・内容を受け取るインターフェース。
 * 3. 実装理由: ドメインロジックは ID の計算だけを行い、リプレイ時の書き込みを呼び出し側（インフラ層）へ委ねるため。
 */
export interface ObjectSink {
  add(type: GitObjectKind, sha: Sha, content: Buffer): void;
}

/** 空ツリーのオブジェクト ID（SHA-1）。 */
export const EMPTY_TREE_SHA: Sha = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/** tree オブジェクト内のサブツリーのモード表記。 */
export const TREE_MODE = '40000';

/**
 * 1. 処理名: オブジェクト ID 計算
 * 2. 処理概要: git と同じ方式（`<type> <size>\0<content>` の SHA-1）でオブジェクト ID を計算する。
 * 3. 実装理由: Dry-Run でオブジェクトを書き込まずに、変換後の blob・tree の ID を求めるため。
 * @param type オブジェクト種別
 * @param content オブジェクト内容
 * @returns オブジェクト ID（40桁16進）
 */
export function hashGitObject(type: GitObjectKind, content: Uint8Array): Sha {
  return createHash('sha1').update(`${type} ${content.length}\0`).update(content).digest('hex');
}

/**
 * 1. 処理名: tree エントリ
 * 2. 処理概要: tree オブジェクト内の1エントリ（モード・名前・オブジェクト ID）。
 * 3. 実装理由: tree オブジェクトの解析と組み立てで同じ構造を使うため。
 */
export interface TreeEntry {
  /** tree オブジェクト内の表記（例: `100644`, `40000`）。 */
  mode: string;
  name: string;
  sha: Sha;
}

/**
 * 1. 処理名: tree オブジェクト解析
 * 2. 処理概要: `<mode> <name>\0<20バイトID>` の繰り返しを解析する。名前は UTF-8 として扱う。
 * 3. 実装理由: ls-tree のプロセスを起動せずに、cat-file で読んだ tree を走査するため。
 * @param content tree オブジェクトの内容
 * @returns エントリ一覧（tree 内の順序）
 */
export function parseTree(content: Buffer): TreeEntry[] {
  const entries: TreeEntry[] = [];
  let offset = 0;
  while (offset < content.length) {
    const space = content.indexOf(0x20, offset);
    const nul = content.indexOf(0, space + 1);
    if (space === -1 || nul === -1 || nul + 21 > content.length) {
      throw new Error('tree オブジェクトを解析できません');
    }
    entries.push({
      mode: content.subarray(offset, space).toString('latin1'),
      name: content.subarray(space + 1, nul).toString('utf8'),
      sha: content.subarray(nul + 1, nul + 21).toString('hex'),
    });
    offset = nul + 21;
  }
  return entries;
}

/**
 * 1. 処理名: tree エントリの並び順比較
 * 2. 処理概要: git の規則（名前のバイト列順。サブツリーは名前の末尾に `/` があるものとして比較）で比較する。
 * 3. 実装理由: 組み立てた tree の ID を git が作るものと一致させるため。
 * @param a エントリ a
 * @param b エントリ b
 * @returns a が先なら負、後なら正
 */
function compareTreeEntries(a: TreeEntry, b: TreeEntry): number {
  const key = (entry: TreeEntry): Buffer =>
    Buffer.from(entry.mode === TREE_MODE ? `${entry.name}/` : entry.name, 'utf8');
  return Buffer.compare(key(a), key(b));
}

/**
 * 1. 処理名: tree オブジェクト組み立て
 * 2. 処理概要: エントリを git の規則で並べ替え、tree オブジェクトの内容を作る。
 * 3. 実装理由: 変換後のツリーを git と同じバイト列で表現し、ID 計算と書き込みに使うため。
 * @param entries エントリ一覧（順不同）
 * @returns tree オブジェクトの内容
 */
export function serializeTree(entries: readonly TreeEntry[]): Buffer {
  const sorted = [...entries].sort(compareTreeEntries);
  return Buffer.concat(
    sorted.flatMap((entry) => [Buffer.from(`${entry.mode} ${entry.name}\0`, 'utf8'), Buffer.from(entry.sha, 'hex')]),
  );
}

/** 階層を持たないファイルエントリ（パスはリポジトリルート相対・`/` 区切り）。 */
export interface FlatFileEntry {
  path: string;
  mode: string;
  sha: Sha;
}

/** 組み立て途中のディレクトリ。 */
interface DirectoryNode {
  files: TreeEntry[];
  dirs: Map<string, DirectoryNode>;
}

/**
 * 1. 処理名: ディレクトリ階層への挿入
 * 2. 処理概要: パスを `/` で分け、途中のディレクトリを作りながらファイルエントリを置く。
 * 3. 実装理由: 平坦なファイル一覧から tree の階層を組み立てるため。
 * @param root ルートディレクトリ
 * @param entry ファイルエントリ
 */
function insertFile(root: DirectoryNode, entry: FlatFileEntry): void {
  const segments = entry.path.split('/');
  const name = segments.pop() as string;
  let node = root;
  for (const segment of segments) {
    let child = node.dirs.get(segment);
    if (!child) {
      child = { files: [], dirs: new Map() };
      node.dirs.set(segment, child);
    }
    node = child;
  }
  node.files.push({ mode: entry.mode, name, sha: entry.sha });
}

/**
 * 1. 処理名: ディレクトリの tree 化
 * 2. 処理概要: 子ディレクトリから順に tree オブジェクトを作り、ID を返す。作った tree は onObject へ渡す。
 * 3. 実装理由: 下位の tree ID が確定してから上位の tree を作る必要があるため。
 * @param node ディレクトリ
 * @param onObject 作成した tree の通知先
 * @returns tree の ID
 */
function hashDirectory(node: DirectoryNode, onObject?: (sha: Sha, content: Buffer) => void): Sha {
  const entries: TreeEntry[] = [...node.files];
  for (const [name, child] of node.dirs) {
    entries.push({ mode: TREE_MODE, name, sha: hashDirectory(child, onObject) });
  }
  const content = serializeTree(entries);
  const sha = hashGitObject('tree', content);
  onObject?.(sha, content);
  return sha;
}

/**
 * 1. 処理名: 平坦なファイル一覧からの tree 構築
 * 2. 処理概要: ファイル一覧から tree の階層を組み立て、ルート tree の ID を返す。
 * 3. 実装理由: パス置換・削除後のツリーの ID を、オブジェクトを書き込まずに求めるため（Dry-Run・空コミット判定）。
 *    書き込み時は onObject で各 tree の内容を受け取る。
 * @param files ファイル一覧（パスの重複・ファイルとディレクトリの衝突がないこと）
 * @param onObject 作成した tree の通知先（任意）
 * @returns ルート tree の ID
 */
export function buildTreeFromFiles(
  files: readonly FlatFileEntry[],
  onObject?: (sha: Sha, content: Buffer) => void,
): Sha {
  const root: DirectoryNode = { files: [], dirs: new Map() };
  for (const file of files) insertFile(root, file);
  return hashDirectory(root, onObject);
}
