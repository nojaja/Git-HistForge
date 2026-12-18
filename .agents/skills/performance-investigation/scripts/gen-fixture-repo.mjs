#!/usr/bin/env node
// 性能計測用の決定論的な git リポジトリを `git fast-import` で高速に生成する。
// 使い方: node gen-fixture-repo.mjs --out <dir> [--commits 1000] [--files 200] [--changes 3]
//         [--merge-every 50] [--secret-every 25] [--tag-every 100] [--blob-kb 4] [--seed 1]
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import process from 'node:process';
import { once } from 'node:events';
import { Buffer } from 'node:buffer';

const DEFAULTS = {
  out: '',
  commits: 1000,
  files: 200,
  changes: 3,
  mergeEvery: 50,
  secretEvery: 25,
  tagEvery: 100,
  blobKb: 4,
  seed: 1,
};
const BASE_TIME = 1_700_000_000;
const AUTHOR = 'Perf Author <perf@example.com>';
const MAIN_REF = 'refs/heads/main';

/**
 * コマンドライン引数を解析する（--kebab-case → camelCase）。
 * @param {string[]} argv 引数
 * @returns {typeof DEFAULTS} オプション
 */
function parseArgs(argv) {
  const options = { ...DEFAULTS };
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i].replace(/^--/, '').replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (!(key in options)) throw new Error(`不明なオプション: ${argv[i]}`);
    options[key] = key === 'out' ? argv[i + 1] : Number(argv[i + 1]);
  }
  if (!options.out) throw new Error('--out <dir> は必須です');
  return options;
}

/**
 * 決定論的な疑似乱数（LCG）。
 * @param {number} seed 種
 * @returns {() => number} 0 以上 2^31 未満の整数を返す関数
 */
function lcg(seed) {
  let state = seed >>> 0 || 1;
  return () => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return state;
  };
}

/**
 * fast-import の data 節を作る。
 * @param {string} text 内容
 * @returns {string} data 節
 */
function data(text) {
  return `data ${Buffer.byteLength(text)}\n${text}\n`;
}

/**
 * ファイル内容を作る（指定サイズ・コミット番号入り・一定間隔で秘密文字列入り）。
 * @param {number} fileIndex ファイル番号
 * @param {number} commitIndex コミット番号
 * @param {typeof DEFAULTS} opts オプション
 * @returns {string} 内容
 */
function content(fileIndex, commitIndex, opts) {
  const line = `file ${fileIndex} line lorem ipsum dolor sit amet consectetur\n`;
  const body = line.repeat(Math.max(1, Math.floor((opts.blobKb * 1024) / line.length)));
  const secret = opts.secretEvery > 0 && commitIndex % opts.secretEvery === 0 ? `API_TOKEN=TOKEN-${commitIndex}\n` : '';
  return `${body}${secret}rev ${commitIndex}\n`;
}

/**
 * ファイルパスを返す。
 * @param {number} fileIndex ファイル番号
 * @returns {string} パス
 */
function filePath(fileIndex) {
  return `src/dir${fileIndex % 20}/file${fileIndex}.txt`;
}

/**
 * fast-import ストリームの書き手を作る（コミット・タグを出力する）。
 * @param {import('node:stream').Writable} stdin fast-import の標準入力
 * @param {typeof DEFAULTS} opts オプション
 * @returns {object} 書き手
 */
function createWriter(stdin, opts) {
  const rand = lcg(opts.seed);
  let mark = 0;
  let index = 0;
  const write = async (text) => {
    if (!stdin.write(text)) await once(stdin, 'drain');
  };
  return {
    /**
     * コミットを1件書く。
     * @param {{ ref: string, from?: number, merge?: number, initial?: boolean, message?: string }} spec 内容
     * @returns {Promise<number>} 付けたマーク
     */
    async commit(spec) {
      mark += 1;
      index += 1;
      const time = `${BASE_TIME + index * 60} +0900`;
      const message = spec.message ?? `change ${index} (TOKEN-${index})\n`;
      const parts = [`commit ${spec.ref}\nmark :${mark}\n`, `author ${AUTHOR} ${time}\ncommitter ${AUTHOR} ${time}\n`];
      parts.push(data(message));
      if (spec.from) parts.push(`from :${spec.from}\n`);
      if (spec.merge) parts.push(`merge :${spec.merge}\n`);
      const targets = spec.initial
        ? Array.from({ length: opts.files }, (_, i) => i)
        : Array.from({ length: opts.changes }, () => rand() % opts.files);
      for (const f of targets) parts.push(`M 100644 inline ${filePath(f)}\n${data(content(f, index, opts))}`);
      if (opts.secretEvery > 0 && index % opts.secretEvery === 0) {
        parts.push(`M 100644 inline secrets/key-${index}.txt\n${data(`secret-${index}\n`)}`);
      }
      await write(parts.join(''));
      return mark;
    },
    /**
     * タグを書く（10個に1個は注釈付き）。
     * @param {string} name タグ名
     * @param {number} target 対象マーク
     * @param {boolean} annotated 注釈付きか
     */
    async tag(name, target, annotated) {
      const time = `${BASE_TIME + index * 60} +0900`;
      await write(
        annotated
          ? `tag ${name}\nfrom :${target}\ntagger ${AUTHOR} ${time}\n${data(`release ${name}\n`)}`
          : `reset refs/tags/${name}\nfrom :${target}\n\n`,
      );
    },
  };
}

/**
 * 側枝を作って main へマージする（側枝 3 コミット）。
 * @param {ReturnType<typeof createWriter>} writer 書き手
 * @param {number} base 分岐元マーク
 * @param {number} branchNo 側枝番号
 * @returns {Promise<number>} マージコミットのマーク
 */
async function writeSideBranch(writer, base, branchNo) {
  const ref = `refs/heads/feature-${branchNo}`;
  let tip = base;
  for (let i = 0; i < 3; i += 1) tip = await writer.commit(i === 0 ? { ref, from: base } : { ref });
  return writer.commit({ ref: MAIN_REF, merge: tip, message: `merge feature-${branchNo}\n` });
}

/**
 * fast-import ストリーム全体を書く。
 * @param {import('node:stream').Writable} stdin fast-import の標準入力
 * @param {typeof DEFAULTS} opts オプション
 * @returns {Promise<number>} 書いたコミット数（概算）
 */
async function writeStream(stdin, opts) {
  const writer = createWriter(stdin, opts);
  let tip = await writer.commit({ ref: MAIN_REF, initial: true, message: 'initial\n' });
  let written = 1;
  let branchNo = 0;
  while (written < opts.commits) {
    if (opts.mergeEvery > 0 && written % opts.mergeEvery === 0) {
      branchNo += 1;
      tip = await writeSideBranch(writer, tip, branchNo);
      written += 4;
    } else {
      tip = await writer.commit({ ref: MAIN_REF });
      written += 1;
    }
    if (opts.tagEvery > 0 && written % opts.tagEvery === 0) {
      await writer.tag(`v0.${written}`, tip, (written / opts.tagEvery) % 10 === 0);
    }
  }
  stdin.end();
  return written;
}

/**
 * git を同期実行し、失敗したら例外を投げる。
 * @param {string[]} args 引数
 * @param {string} cwd 作業ディレクトリ
 */
function git(args, cwd) {
  const result = spawnSync('git', args, { cwd, stdio: 'inherit', windowsHide: true });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} が失敗しました`);
}

/** エントリポイント。 */
async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const out = resolve(opts.out);
  if (existsSync(out) && readdirSync(out).length > 0) throw new Error(`出力先が空ではありません: ${out}`);
  await mkdir(out, { recursive: true });
  git(['init', '-q', '-b', 'main'], out);
  git(['config', 'core.autocrlf', 'false'], out);
  const child = spawn('git', ['fast-import', '--quiet'], { cwd: out, stdio: ['pipe', 'inherit', 'inherit'], windowsHide: true });
  const written = await writeStream(child.stdin, opts);
  const [code] = await once(child, 'close');
  if (code !== 0) throw new Error(`git fast-import が終了コード ${code} で失敗しました`);
  git(['reset', '-q', '--hard', 'main'], out);
  process.stdout.write(`${JSON.stringify({ out, commits: written, options: opts })}\n`);
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
