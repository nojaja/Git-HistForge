import type { ChangedFile, FileChangeEntry, FileReplacement, Sha } from '@shared/types';
import { diffLines } from 'diff';
import { containsNulByte } from './content-class';
import type { GitObjectReader } from './git-object';
import { compareTreeLists, type TreeListEntry } from './tree-changes';
import { walkTreeDiff } from './tree-diff';

/**
 * 統合前の複数コミットに同じ置換が含まれる場合は1件にまとめる。
 * @param files 計画でルールの影響を受けたファイル
 * @returns 文字列置換の前後
 */
export function replacementsOf(files: readonly ChangedFile[]): FileReplacement[] {
  const unique = new Map<string, FileReplacement>();
  for (const { replacement } of files) {
    if (!replacement) continue;
    const { oldPath, path, oldBlob, newBlob } = replacement;
    unique.set([oldPath, path, oldBlob, newBlob].join('\0'), replacement);
  }
  return [...unique.values()];
}

/**
 * 予測の変更ファイルに、パスとオブジェクトが一致する置換を対応付ける。
 * @param files 予測した第1親との差分（該当行を更新する）
 * @param replacements 置換の前後
 * @param source 編集元側のファイルに付ける
 * @returns 変更ファイル一覧に対応する行がなかった置換
 */
export function markFileReplacements(
  files: FileChangeEntry[],
  replacements: FileReplacement[],
  source = false,
): FileReplacement[] {
  const byResult = new Map(
    replacements.map((entry) => [
      source ? `${entry.oldPath}\0${entry.oldBlob}` : `${entry.path}\0${entry.newBlob}`,
      entry,
    ]),
  );
  const listed = new Set<FileReplacement>();
  for (const file of files) {
    const replacement = byResult.get(`${file.path}\0${file.newBlob}`);
    if (!replacement) continue;
    file.replacement = replacement;
    listed.add(replacement);
  }
  return replacements.filter((entry) => !listed.has(entry));
}

/**
 * 削除ルールで消える元ファイルを親との差分と別に扱う。
 * @param files 計画で影響を受けたファイル
 * @returns パスごとの削除差分
 */
export function removedFilesOf(files: readonly ChangedFile[]): Map<string, FileChangeEntry> {
  const removed = new Map<string, FileChangeEntry>();
  for (const { path, deletedBlob } of files) {
    if (deletedBlob === undefined) continue;
    removed.set(path, {
      status: 'D',
      path,
      oldPath: null,
      oldBlob: deletedBlob,
      newBlob: null,
      added: null,
      deleted: null,
      recipeDeletion: true,
    });
  }
  return removed;
}

/**
 * 作成途中のリポジトリに書き込まず、予測した親ツリーとの差分を求める。
 * @param reader ミラーと予測オブジェクトの読み出し口
 * @param before 変更前のツリー
 * @param after 変更後のツリー
 * @returns 変更ファイルと行数
 */
export async function diffPredictedTrees(reader: GitObjectReader, before: Sha, after: Sha): Promise<FileChangeEntry[]> {
  const oldEntries = new Map<string, TreeListEntry>();
  const newEntries = new Map<string, TreeListEntry>();
  await walkTreeDiff(reader, before, after, (path, old, now) => {
    if (old) oldEntries.set(path, { mode: old.mode, blob: old.sha });
    if (now) newEntries.set(path, { mode: now.mode, blob: now.sha });
  });
  const entries = compareTreeLists(oldEntries, newEntries);
  for (const entry of entries) {
    const [old, now] = await Promise.all([blobText(reader, entry.oldBlob), blobText(reader, entry.newBlob)]);
    if (old === null || now === null) continue;
    const lines = diffLines(old, now);
    entry.added = lines.reduce((sum, part) => sum + (part.added ? part.count : 0), 0);
    entry.deleted = lines.reduce((sum, part) => sum + (part.removed ? part.count : 0), 0);
  }
  return entries;
}

/**
 * 行数を数えられるテキストを読む。バイナリやサブモジュールは行数を持たない。
 * @param reader オブジェクト読み出し口
 * @param sha blob ID（ファイルがなければ null）
 * @returns テキストまたは null
 */
async function blobText(reader: GitObjectReader, sha: Sha | null): Promise<string | null> {
  if (sha === null) return '';
  const object = await reader.read(sha);
  return object?.type === 'blob' && !containsNulByte(object.content) ? object.content.toString('utf8') : null;
}
