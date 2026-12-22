// mutation-sandbox.json のパート定義を検証する。
//
// 使い方: node <このフォルダ>/check-mutation-parts.mjs
//
// - coverageCheck（mutator.config.ts の include / exclude と同じ値）の対象ファイルが、どれかのパートに含まれること
// - 1つのファイルが複数のパートに含まれないこと（重複すると同じ変異を2回実行する）
// - どのファイルにも一致しないパート・存在しない tsconfig がないこと
// 対象ファイルは git の管理下（未追跡で ignore されていないものを含む）から探す。問題があれば終了コード 1。
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, matchesGlob } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = execFileSync('git', ['-C', here, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
// PowerShell 5.1 で保存すると BOM が付くため取り除く。
const config = JSON.parse(readFileSync(join(here, 'mutation-sandbox.json'), 'utf8').replace(/^\uFEFF/, ''));

/**
 * いずれかの glob に一致するか。
 * @param {string} file リポジトリからの相対パス（/ 区切り）
 * @param {string[]} globs glob
 * @returns {boolean} 一致すれば true
 */
const matchesAny = (file, globs) => globs.some((glob) => matchesGlob(file, glob));

const files = execFileSync('git', ['-C', repoRoot, 'ls-files', '-co', '--exclude-standard'], { encoding: 'utf8' })
  .split('\n')
  .filter(Boolean);
const check = config.coverageCheck ?? {};
const include = check.include ?? [];
const exclude = check.exclude ?? [];
if (include.length === 0) {
  console.error('mutation-sandbox.json に coverageCheck.include（mutator.config.ts の include と同じ値）がありません。');
  process.exit(1);
}
const targets = files.filter((file) => matchesAny(file, include) && !matchesAny(file, exclude));

const problems = [];
const owners = new Map(targets.map((file) => [file, []]));
for (const [name, part] of Object.entries(config.parts ?? {})) {
  const matched = targets.filter((file) => matchesAny(file, part.include ?? []));
  if (matched.length === 0) problems.push(`パート ${name} はどの対象ファイルにも一致しません: ${(part.include ?? []).join(', ')}`);
  for (const file of matched) owners.get(file).push(name);
  if (part.tsconfig && !existsSync(join(repoRoot, part.tsconfig))) {
    problems.push(`パート ${name} の tsconfig がありません: ${part.tsconfig}`);
  }
}
for (const [file, names] of owners) {
  if (names.length === 0) problems.push(`どのパートにも含まれません: ${file}`);
  if (names.length > 1) problems.push(`複数のパートに含まれます（${names.join(', ')}）: ${file}`);
}

console.log(`対象ファイル ${targets.length} 件 / パート ${Object.keys(config.parts ?? {}).length} 件`);
for (const [name, part] of Object.entries(config.parts ?? {})) {
  const count = targets.filter((file) => matchesAny(file, part.include ?? [])).length;
  console.log(`  ${name.padEnd(16)} ${String(count).padStart(4)} 件  ${part.tsconfig ?? '(tsconfig 指定なし)'}`);
}
if (problems.length > 0) {
  for (const problem of problems) console.error(`NG: ${problem}`);
  process.exit(1);
}
console.log('OK: すべての対象ファイルがちょうど1つのパートに含まれます。');
