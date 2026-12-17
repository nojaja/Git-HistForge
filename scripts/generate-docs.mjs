import { Minimatch } from 'minimatch';
import { Application } from 'typedoc';

/**
 * 1. 処理名: Minimatch v11 互換シム適用
 * 2. 処理概要: `minimatch@11` で削除された `Minimatch.prototype.matchOne` を `typedoc` 向けに補完する。
 * 3. 実装理由: 脆弱性対策として `minimatch@>=11.0.13` を強制しつつ `typedoc@0.28.x` を正常動作させるため。
 * @returns {void}
 */
function ensureMinimatchCompat() {
  const proto = /** @type {Record<string, unknown>} */ (Minimatch.prototype);
  if (typeof proto.matchOne !== 'function') {
    proto.matchOne = function matchOneShim(file, _pattern, partial) {
      const target = Array.isArray(file) ? file.join('/') : String(file);
      return this.match(target, Boolean(partial));
    };
  }
}

/**
 * 1. 処理名: TypeDoc Markdown 生成
 * 2. 処理概要: `typedoc.json` の設定に従い `docs/typedoc-md/` へ API ドキュメントを出力する。
 * 3. 実装理由: 品質ゲート `npm run docs` の一環として最新コードのドキュメントを自動生成するため。
 * @returns {Promise<void>}
 */
async function main() {
  ensureMinimatchCompat();
  const app = await Application.bootstrapWithPlugins();
  const project = await app.convert();
  if (!project) {
    process.exitCode = 1;
    return;
  }
  await app.generateOutputs(project);
}

await main();
