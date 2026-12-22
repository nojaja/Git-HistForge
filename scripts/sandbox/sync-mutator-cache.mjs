// mutator のキャッシュ（.mutator/）を、壊れた途中状態を残さずに別フォルダへ写す。
//
// 使い方: node sync-mutator-cache.mjs <from> <to>
//
// - mutator の実行中に呼んでもよい。SQLite（*.sqlite）は VACUUM INTO で整合した写しを取る。
// - どのファイルも <to> 側では一時ファイルへ書いてから置き換えるため、途中で止まっても前回の写しが残る。
// - レポート・プロセス記録・mutator 自身の一時ファイルは写さない。<from> に無いファイルは <to> から消す。
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, utimesSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** 写さない最上位のフォルダ（レポートは別途書き戻し、processes は実行中のプロセス記録）。 */
const SKIP_TOP_DIRS = new Set(['report', 'processes']);
/** 写さないファイル（mutator の一時ファイル、SQLite の作業ファイル、本スクリプトの一時ファイル）。 */
const SKIP_FILE = /(\.tmp|-journal|-wal|-shm|\.partial)$/;

/**
 * 写す対象のファイルを相対パスで列挙する。
 * @param {string} root 走査するフォルダ
 * @returns {string[]} root からの相対パス
 */
function listFiles(root) {
  if (!existsSync(root)) return [];
  const files = [];
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = relative(root, join(entry.parentPath, entry.name));
    const top = path.split(/[\\/]/)[0];
    if (SKIP_TOP_DIRS.has(top) || SKIP_FILE.test(entry.name)) continue;
    files.push(path);
  }
  return files;
}

/**
 * 1ファイルを写す。前回写したときから変わっていなければ何もしない。
 * @param {string} from 写し元
 * @param {string} to 写し先
 * @returns {boolean} 写した場合 true
 */
function copyOne(from, to) {
  const source = statSync(from);
  const isSqlite = from.endsWith('.sqlite');
  if (existsSync(to)) {
    const target = statSync(to);
    // utimes はミリ秒未満を落とす。VACUUM INTO の写しは大きさが変わり得るため SQLite は時刻だけで比べる。
    const sameTime = Math.abs(target.mtimeMs - source.mtimeMs) < 1;
    if (sameTime && (isSqlite || target.size === source.size)) return false;
  }
  mkdirSync(dirname(to), { recursive: true });
  const partial = `${to}.partial`;
  rmSync(partial, { force: true });
  if (isSqlite) {
    const db = new DatabaseSync(from, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      db.prepare('VACUUM INTO ?').run(partial);
    } finally {
      db.close();
    }
  } else {
    copyFileSync(from, partial);
  }
  // 次回の比較で「変更なし」と判定できるよう、写し元の更新時刻を引き継ぐ。
  utimesSync(partial, source.atime, source.mtime);
  renameSync(partial, to);
  return true;
}

/**
 * 列挙したファイルを写す。
 * @param {string} fromRoot 写し元
 * @param {string} toRoot 写し先
 * @param {string[]} files 相対パス
 * @returns {{ copied: number; failed: string[] }} 写した数と失敗
 */
function copyAll(fromRoot, toRoot, files) {
  const result = { copied: 0, failed: [] };
  for (const file of files) {
    try {
      if (copyOne(join(fromRoot, file), join(toRoot, file))) result.copied++;
    } catch (error) {
      // 走査後に mutator が置き換え・削除したファイル。次回の同期で写す。
      if (error?.code !== 'ENOENT') result.failed.push(`${file}: ${error?.message ?? error}`);
    }
  }
  return result;
}

/**
 * 写し元に無くなったファイルを写し先から消す。
 * @param {string} toRoot 写し先
 * @param {string[]} files 写し元に有る相対パス
 * @returns {number} 消した数
 */
function removeStale(toRoot, files) {
  const keep = new Set(files);
  const stale = listFiles(toRoot).filter((file) => !keep.has(file));
  for (const file of stale) rmSync(join(toRoot, file), { force: true });
  return stale.length;
}

/**
 * from を to へ写し、from に無いファイルを to から消す。
 * @param {string} fromRoot 写し元の .mutator
 * @param {string} toRoot 写し先
 * @returns {{ copied: number; removed: number; failed: string[] }} 結果
 */
function sync(fromRoot, toRoot) {
  const files = listFiles(fromRoot);
  const { copied, failed } = copyAll(fromRoot, toRoot, files);
  return { copied, removed: removeStale(toRoot, files), failed };
}

const [fromRoot, toRoot] = process.argv.slice(2);
if (!fromRoot || !toRoot) {
  console.error('usage: node sync-mutator-cache.mjs <from> <to>');
  process.exit(1);
}
const { copied, removed, failed } = sync(fromRoot, toRoot);
console.log(`mutator キャッシュを同期しました（更新 ${copied} / 削除 ${removed} / 失敗 ${failed.length}）`);
for (const line of failed) console.error(`  ${line}`);
process.exit(failed.length ? 2 : 0);
