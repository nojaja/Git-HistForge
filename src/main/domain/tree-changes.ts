import type { FileChangeEntry, Sha } from '@shared/types';

/** 存在しない blob を表す 0 埋めの ID。 */
const NULL_SHA = /^0+$/;

/** `ls-tree` の1件。 */
export interface TreeListEntry {
  mode: string;
  blob: Sha;
}

/**
 * 1. 処理名: blob ID の正規化
 * 2. 処理概要: 0 埋めの ID（存在しない側）を null にする。
 * 3. 実装理由: 追加・削除の存在しない側を null で表すため。
 * @param sha diff-tree が出力した ID
 * @returns blob ID または null
 */
function blobOrNull(sha: string): Sha | null {
  return NULL_SHA.test(sha) ? null : sha;
}

/**
 * 1. 処理名: diff-tree の raw 出力の解析
 * 2. 処理概要: `git diff-tree -r -z -M --raw` の出力を、状態・パス・改名元・blob ID の一覧にする（行数は未設定）。
 * 3. 実装理由: 変更ファイル一覧と差分表示に使う blob ID を、パスのエスケープなしで得るため。
 * @param output diff-tree の標準出力
 * @returns 変更ファイル
 */
export function parseRawDiff(output: string): FileChangeEntry[] {
  const fields = output.split('\0');
  const entries: FileChangeEntry[] = [];
  let index = 0;
  while (index < fields.length) {
    const header = fields[index++] ?? '';
    if (!header.startsWith(':')) continue;
    const [, , oldBlob = '', newBlob = '', status = ''] = header.slice(1).split(' ');
    const letter = status.charAt(0);
    const renamed = letter === 'R' || letter === 'C';
    const first = fields[index++] ?? '';
    const second = renamed ? (fields[index++] ?? '') : null;
    entries.push({
      status: letter,
      path: second ?? first,
      oldPath: renamed ? first : null,
      oldBlob: blobOrNull(oldBlob),
      newBlob: blobOrNull(newBlob),
      added: null,
      deleted: null,
    });
  }
  return entries;
}

/**
 * 1. 処理名: 行数の数値化
 * 2. 処理概要: numstat の行数を数値にする（バイナリの `-` は null）。
 * 3. 実装理由: バイナリファイルの行数を表示しないため。
 * @param value numstat の値
 * @returns 行数または null
 */
function countOrNull(value: string): number | null {
  return value === '-' ? null : Number(value);
}

/**
 * 1. 処理名: diff-tree の numstat 出力の解析
 * 2. 処理概要: `git diff-tree -r -z -M --numstat` の出力を、パス → 追加・削除行数の表にする。
 * 3. 実装理由: 変更ファイル一覧に増減行数を表示するため（docs/specs/gui-views.md 2.5.3）。
 * @param output diff-tree の標準出力
 * @returns パス（改名は改名先）→ 行数
 */
export function parseNumstat(output: string): Map<string, { added: number | null; deleted: number | null }> {
  const fields = output.split('\0');
  const counts = new Map<string, { added: number | null; deleted: number | null }>();
  let index = 0;
  while (index < fields.length) {
    const line = fields[index++] ?? '';
    const match = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(line);
    if (!match) continue;
    const [, added = '-', deleted = '-', path = ''] = match;
    let target = path;
    if (path === '') {
      // 改名は「行数\t行数\t\0改名元\0改名先」の形で出力される
      target = fields[index + 1] ?? '';
      index += 2;
    }
    counts.set(target, { added: countOrNull(added), deleted: countOrNull(deleted) });
  }
  return counts;
}

/**
 * 1. 処理名: 行数の付与
 * 2. 処理概要: 変更ファイルの一覧に numstat の行数を付ける。
 * 3. 実装理由: raw と numstat の2回の出力を1つの一覧にまとめるため。
 * @param entries 変更ファイル
 * @param counts パス → 行数
 * @returns 行数付きの変更ファイル
 */
export function withLineCounts(
  entries: readonly FileChangeEntry[],
  counts: ReadonlyMap<string, { added: number | null; deleted: number | null }>,
): FileChangeEntry[] {
  return entries.map((entry) => ({ ...entry, ...(counts.get(entry.path) ?? {}) }));
}

/**
 * 1. 処理名: ls-tree 出力の解析
 * 2. 処理概要: `git ls-tree -r -z` の出力を、パス → モード・blob ID の表にする（サブモジュール等の blob 以外も含む）。
 * 3. 実装理由: リポジトリをまたぐ比較で、元ツリーと新ツリーを突き合わせるため（docs/architecture.md 第8節）。
 * @param output ls-tree の標準出力
 * @returns パス → エントリ
 */
export function parseTreeList(output: string): Map<string, TreeListEntry> {
  const entries = new Map<string, TreeListEntry>();
  for (const record of output.split('\0')) {
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const [mode = '', , blob = ''] = record.slice(0, tab).split(' ');
    entries.set(record.slice(tab + 1), { mode, blob });
  }
  return entries;
}

/**
 * 1. 処理名: パスの変化の種別
 * 2. 処理概要: 元・新のエントリから、追加（A）・削除（D）・種別変更（T）・変更（M）を判定する。変化がなければ null。
 * 3. 実装理由: ツリー比較の分岐を小さく保つため。
 * @param old 元のエントリ
 * @param now 新しいエントリ
 * @returns 変化の種別または null
 */
function changeStatus(old: TreeListEntry | undefined, now: TreeListEntry | undefined): string | null {
  if (!old) return 'A';
  if (!now) return 'D';
  if (old.blob !== now.blob) return 'M';
  return old.mode === now.mode ? null : 'T';
}

/**
 * 1. 処理名: 2つのツリーの比較
 * 2. 処理概要: パスごとに blob ID・モードを比べ、追加（A）・削除（D）・変更（M）・種別変更（T）の一覧をパス順で返す。
 * 3. 実装理由: 書き換えによって変化したファイルを、旧オブジェクトを出力リポジトリへ持ち込まずに求めるため。
 * @param before 元ツリー
 * @param after 新ツリー
 * @returns 変化したファイル
 */
export function compareTreeLists(
  before: ReadonlyMap<string, TreeListEntry>,
  after: ReadonlyMap<string, TreeListEntry>,
): FileChangeEntry[] {
  const paths = [...new Set([...before.keys(), ...after.keys()])].sort();
  const entries: FileChangeEntry[] = [];
  for (const path of paths) {
    const old = before.get(path);
    const now = after.get(path);
    const status = changeStatus(old, now);
    if (status === null) continue;
    entries.push({
      status,
      path,
      oldPath: null,
      oldBlob: old?.blob ?? null,
      newBlob: now?.blob ?? null,
      added: null,
      deleted: null,
    });
  }
  return entries;
}

/** 検索の切替。 */
export interface SearchOptions {
  regex: boolean;
  caseSensitive: boolean;
}

/**
 * 1. 処理名: 検索条件の照合関数の作成
 * 2. 処理概要: メッセージ・Author・ブランチ／タグ名は部分一致（大小区別・正規表現を切替）、SHA は前方一致で照合する関数を返す。
 *    不正な正規表現はエラーとする。
 * 3. 実装理由: 履歴グラフの検索（docs/specs/gui-views.md 2.5.1）を Electron に依存せずテストできるようにするため。
 * @param query 検索文字列
 * @param options 正規表現・大小区別
 * @returns 照合関数
 */
export function createCommitMatcher(
  query: string,
  options: SearchOptions,
): (commit: { sha: Sha | null; texts: readonly string[] }) => boolean {
  const flags = options.caseSensitive ? 'u' : 'iu';
  const pattern = new RegExp(options.regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags);
  const shaPrefix = query.trim().toLowerCase();
  const isShaQuery = /^[0-9a-f]{4,40}$/.test(shaPrefix);
  return (commit) => {
    if (query === '') return false;
    if (isShaQuery && commit.sha?.startsWith(shaPrefix)) return true;
    return commit.texts.some((text) => pattern.test(text));
  };
}
