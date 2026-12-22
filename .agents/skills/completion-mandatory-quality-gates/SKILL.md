---
name: completion-mandatory-quality-gates
description: 作業完了時に品質ゲート(npm run qa)を設定変更・除外なしで全通過させる強制ゲート。
---

# 作業完了時の強制品質ゲート Skill

コード・テスト・設定・依存関係の変更を含む作業の完了時に、品質ゲートを**設定変更・除外なし**で一括実行（`npm run qa`）し、全通過させることを強制します。
設計原則・ツール設定基準・JSDoc 規約の詳細は `nodejs-project-quality-guardrails` スキルを参照してください。

## 実行条件（スキップルール）
- **ドキュメント（`.md` 等）・コメント・非コード資産のみの変更**で、ソースコード・テスト・ビルド/Lint/テスト設定・`package.json` 等への変更が一切ない場合は、`npm run qa` をスキップする（`git status` / `git diff --name-only` 等で確認し、スキップした旨を報告）。
- **1行でもコード・テスト・設定・依存関係に変更がある場合**は、例外なく `npm run qa` を実行する。

## 必須実行コマンド（`npm run qa` / `npm run qa:ci`）
個別のツールのみを実行して完了とみなさず、原則としてローカルでは **`npm run qa`**（`node scripts/qa_runner.mjs`）、CI では **`npm run qa:ci`**（`node scripts/qa_runner.mjs --ci`）を実行する。
他スキルに一部コマンド（例: `type-check` / `lint` / `test` のみ）しか記載されていない場合も、最終完了ゲートとして必ず `npm run qa` を実行する。

`qa_runner.mjs` は成功時に1行サマリー＋テスト/カバレッジ要点のみ出力し、失敗時のみ詳細ログを標準エラー出力する（完全ログ: `.cache/qa-last.log`、全出力確認: `npm run qa -- --verbose`）。

| コマンド | 検証内容 |
|---|---|
| `npm run type-check` | TypeScript 型チェック（`tsc --noEmit` / `incremental` キャッシュ利用） |
| `npm run check:biome` | `@biomejs/biome` フォーマット・Lint・import 整理 |
| `npm run lint` | ESLint（cognitive-complexity / sonarjs / jsdoc、`--cache` 利用） |
| `npm run depcruise` | `dependency-cruiser` 依存関係ルール（`\|\| exit 0` 禁止） |
| `npm run cpd` | `jscpd` コード重複検出（`--min-lines 5 --min-tokens 50 --threshold 0`） |
| `npm run test:dedup` | `vitest-dedup`（Jest 環境は `jscpd` テスト対象チェック等）による重複テスト検出 |
| `npm run test:ci` | 単体テスト + カバレッジ（50%未満で失敗） |
| `npm run audit:deps` | 脆弱性チェック（`npm audit --audit-level=moderate` ※ローカルのみ、`qa:ci` 除外） |
| `npm run build` | 本番ビルド・バンドル生成 |
| `npm run docs` | TypeDoc Markdown 生成（`docs/typedoc-md/`） |

### 単独実行・追加確認項目
- **`npm run test:mutation`**: `@mizchi/mutator` による差分ミューテーションテスト（`mutator.config.ts` 標準閾値 `high: 100, low: 100, break: 100`）。長時間かかるため `qa` / `qa:ci` には含めず、**ユーザーに提案して了承された場合、またはユーザー指示時のみ**単独実行する。
  - 本プロジェクトでは変異したコードが子プロセス・ネットワーク・ファイル削除に触れるため、`npm run test:mutation` は **Windows Sandbox 内で隔離実行**する（Sandbox なしで mutator を直接実行しない）。既定は全パートの `--since HEAD`。時間がかかるため `--part <名前>`（`scripts/sandbox/mutation-sandbox.json`）でフォルダ単位に分けて実行でき、キャッシュにより再実行や中断後の再開は続きから行われる。仕組みと注意点は [`scripts/sandbox/README.md`](../../../scripts/sandbox/README.md)。
- **依存関係健全性**: パッケージ追加・更新・クリーンインストール確認時は `npm install --ignore-scripts` を実行し、`found X vulnerabilities` および `deprecated` 警告が解消されていることを確認する（CI 除外）。

## 運用ルール・禁止事項
- 品質ゲートの設定（閾値・対象・オプション）を変更しない（`vitest.mutator.config.ts` の `testTimeout` 延長はテンプレート既定）。
- コード変更を伴う作業で、期限付き・一時的・例外承認付きであってもゲート項目の個別除外・スキップを禁止する。
- 失敗時は設定を変えずにコードを修正して再実行し、全通過を確認してから完了を宣言する。

### ⛔ Lint 抑制・設定改変の完全禁止
以下の回避手段はいかなる理由でも禁止する：
- `// eslint-disable-next-line`、`/* eslint-disable */`、ファイル先頭 `eslint-disable`、`// biome-ignore` の追加・流用
- `eslint.config.js` / `biome.json` のルール削除・閾値引き上げ・severity 緩和（`error` → `warn` / `off`）
- `eslint.config.js` / `biome.json` の `ignores` / `includes` 除外パターンや `.eslintignore` へのファイル・ディレクトリ追加
- `@ts-ignore` / `@ts-expect-error` による TypeScript エラー隠蔽

| エラー種別 | 根本対処 |
|---|---|
| Cognitive Complexity 超過 | 関数・メソッドを分割しロジックを単純化する |
| JSDoc 未記載 | 全 function / method / class / interface に日本語 JSDoc を追記する |
| 未使用変数 | 変数を削除するか設計を見直す |
| 型エラー | 正しい型定義を追加・修正する |
