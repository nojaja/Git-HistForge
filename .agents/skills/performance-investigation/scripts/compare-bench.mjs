#!/usr/bin/env node
// bench.perf.ts の結果 JSON を2つ比較し、フェーズ別の差分表と正しさ不変条件（出力参照の一致）を出力する。
// 使い方: node compare-bench.mjs <before.json> <after.json> [--min-gain 5]
// 出力参照の指紋が異なる場合は終了コード 1（最適化で結果が変わった＝不採用）。
import { readFileSync } from 'node:fs';
import process from 'node:process';

/**
 * 結果 JSON を読む。
 * @param {string} file パス
 * @returns {any} 結果
 */
function load(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

/**
 * 変化率を文字列で返す。
 * @param {number} before 変更前
 * @param {number} after 変更後
 * @returns {string} 変化率
 */
function delta(before, after) {
  if (!before) return after ? '+∞' : '±0';
  const pct = ((after - before) / before) * 100;
  return `${pct > 0 ? '+' : ''}${pct.toFixed(1)}%`;
}

/**
 * フェーズ別の比較表（Markdown）を作る。
 * @param {any} before 変更前
 * @param {any} after 変更後
 * @returns {string[]} 表の行
 */
function phaseTable(before, after) {
  const rows = ['| phase | ms (before→after) | Δ | git spawns | Δ | gitMs |', '|---|---|---|---|---|---|'];
  const names = new Set([...Object.keys(before.phases), ...Object.keys(after.phases)]);
  for (const name of names) {
    const b = before.phases[name] ?? { ms: 0, gitSpawns: 0, gitMs: 0 };
    const a = after.phases[name] ?? { ms: 0, gitSpawns: 0, gitMs: 0 };
    rows.push(
      `| ${name} | ${b.ms}→${a.ms} | ${delta(b.ms, a.ms)} | ${b.gitSpawns}→${a.gitSpawns} | ${delta(b.gitSpawns, a.gitSpawns)} | ${b.gitMs}→${a.gitMs} |`,
    );
  }
  return rows;
}

/**
 * 合計時間の改善率を返す。
 * @param {any} result 結果
 * @returns {number} 合計 ms
 */
function totalMs(result) {
  return Object.values(result.phases).reduce((sum, p) => sum + p.ms, 0);
}

/** エントリポイント。 */
function main() {
  const [beforeFile, afterFile, flag, value] = process.argv.slice(2);
  if (!beforeFile || !afterFile) throw new Error('使い方: node compare-bench.mjs <before.json> <after.json> [--min-gain 5]');
  const minGain = flag === '--min-gain' ? Number(value) : 5;
  const before = load(beforeFile);
  const after = load(afterFile);
  const sameRefs = before.fingerprint.sha256 === after.fingerprint.sha256;
  const gain = ((totalMs(before) - totalMs(after)) / totalMs(before)) * 100;
  const lines = [
    `source commits: ${before.sourceCommits} → ${after.sourceCommits}`,
    `final state: ${before.finalState} → ${after.finalState}`,
    '',
    ...phaseTable(before, after),
    '',
    `total: ${totalMs(before)}ms → ${totalMs(after)}ms (${gain >= 0 ? '-' : '+'}${Math.abs(gain).toFixed(1)}%)`,
    `peak heap: ${before.peakMemory.heapUsedMb}MB → ${after.peakMemory.heapUsedMb}MB / rss: ${before.peakMemory.rssMb}MB → ${after.peakMemory.rssMb}MB`,
    `output refs identical: ${sameRefs ? 'YES' : 'NO（正しさ不変条件違反）'}`,
    `verdict: ${verdict(sameRefs, gain, minGain)}`,
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
  if (!sameRefs) process.exitCode = 1;
}

/**
 * 採否判定。
 * @param {boolean} sameRefs 出力参照が一致したか
 * @param {number} gain 改善率（%）
 * @param {number} minGain 採用に必要な改善率（%）
 * @returns {string} 判定
 */
function verdict(sameRefs, gain, minGain) {
  if (!sameRefs) return 'REJECT（出力が変化）';
  if (gain < minGain) return `HOLD（改善 ${gain.toFixed(1)}% < 閾値 ${minGain}%。ノイズの可能性。再計測か不採用）`;
  return `ACCEPT（改善 ${gain.toFixed(1)}%）`;
}

try {
  main();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
