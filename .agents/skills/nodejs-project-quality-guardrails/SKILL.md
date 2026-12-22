---
name: nodejs-project-quality-guardrails
description: Node.js/TypeScriptプロジェクトの品質担保ガードレール（テスト・静的解析・設計原則・JSDoc・成果物基準）。
---

# Node.js/TypeScript 品質担保ガードレール Skill

Node.js（TypeScript）プロジェクトにおける **テスト・静的解析・ドキュメント・設計ルール・成果物要件** を定義し、コード生成・修正・レビュー時に一貫した品質を維持するためのスキルです。
作業完了時の実行手順および抑制禁止ルールは `completion-mandatory-quality-gates` を参照してください。

## 適用タイミング
- 新規機能実装・既存コードのリファクタリング・テスト追加/修正・静的解析/CI 修正時
- 1 ワークスペースに複数プロジェクトがある場合は、各プロジェクト単位で本構成を適用・監査する

---

## 1. テスト・品質ツール基準

### 単体テスト & カバレッジ
- Vitest または Jest + ts-jest を使用し、外部通信・I/O はすべてモックする（Unit テスト主、E2E は補助。Jest 設定は用途別分割可）。
- カバレッジ 50%以上を必須とし、`npm run test:ci` で 50% 未満の場合は失敗させる。
- `vitest.config.ts` の `include` / `exclude` は動的式にせず**静的な配列リテラル**で記述する（一時除外の切替は `vitest.stretch.config.ts` 等へ分離）。

### ミューテーションテスト（`@mizchi/mutator`）
- テストのバグ検出力を検証するため、`mutator.config.ts`（標準閾値 `thresholds: { high: 100, low: 100, break: 100 }`）および `vitest.mutator.config.ts`（タイムアウト 120000ms 既定、Jest は同趣旨の `jestConfig`）を配置し、`.gitignore` に `.mutator/` を含める。
- 差分駆動（`npm run test:mutation`。本プロジェクトでは Windows Sandbox 内で全パートを `--since HEAD` で実行する。詳細は `scripts/sandbox/README.md`）で実行するが、長時間かかるため `qa` / `qa:ci` には含めず、**ユーザー了承時または指示時のみ**単独実行する。

### 静的解析・重複検出
- **TypeScript**: `tsc --noEmit` で型エラーゼロ（`tsconfig.json` に `"incremental": true`, `"tsBuildInfoFile": ".cache/tsconfig.tsbuildinfo"` を設定し 2 回目以降を高速化）。
- **`@biomejs/biome`**: `biome.json` に従いフォーマット・推奨 Lint・import 整理を強制。
- **ESLint（flat-config）**: TypeScript / `sonarjs` / `jsdoc` を有効化し、`sonarjs/cognitive-complexity`（上限 10）、`sonarjs/no-duplicate-string`（threshold: 3）、`sonarjs/no-identical-functions`、`jsdoc/require-jsdoc`（`require-param` / `require-returns` 含む）を必須とする。`npm run lint` には `--cache --cache-location .cache/eslintcache` を付与して差分チェックを高速化する。フレームワーク利用時は parser / plugin の override を追加する。
- **dependency-cruiser**: `.dependency-cruiser.js` でレイヤー間の不正依存を禁止（`|| exit 0` 等の失敗回避・除外追加禁止）。
- **jscpd**: `jscpd src --min-lines 5 --min-tokens 50 --threshold 0`（1件でも失敗）。検出時は共通化・抽象化する。
- **重複テスト検出**: Vitest 環境は `vitest-dedup . --threshold 0 --rule parameterization-candidate=error`、Jest 環境は `jscpd test --min-lines 5 --min-tokens 50 --threshold 0` 等を使用し、重複テストは `test.each` / `it.each` 等へ統合する。

### ドキュメント生成 & 依存関係健全性
- **TypeDoc**: `typedoc` + `typedoc-plugin-markdown` で `src/` 配下の public API を `docs/typedoc-md/` へ出力する。
- **JSDoc（日本語必須）**: public / internal を問わず全 function / method / class / interface に「1. 処理名」「2. 処理概要」「3. 実装理由（設計判断）」を日本語で記載する。
- **依存関係健全性**: `npm install --ignore-scripts` 時の `found X vulnerabilities` / `npm warn deprecated` を放置せず、親パッケージ更新・代替移行・`overrides` 等で解消する（破壊的な `npm audit fix --force` の盲目適用は禁止）。

---

## 2. 実装設計原則

- **DI 方針**: DI コンテナ・フレームワークは不使用。外部依存の差し替えはテストのモックで行う（外部アクセス用ラッパーの差し替えは許容）。
- **外部アクセス**: ファイル I/O や外部 API は必ず単一責務・シングルトン・モック可能なラッパー層経由とする。
- **クラス設計**: SRP（単一責務）最優先。共通基底クラスの乱用禁止。共有状態が明確に必要な場合のみ状態を限定した Singleton（テストで差し替え可能）を許可する。
- **依存関係と構成**: SRP / DIP を満たし、責務境界が明確なフォルダ構成にする。
- **コードライフサイクル**: フェールバック・後方互換・マイグレーションは考慮せず、不要コードはコメントアウトせず完全削除する。
- **言語・設定**: TypeScript のみ使用。不要な禁止回避（`eslint-disable` / `biome-ignore` / `@ts-ignore` 等）は一切行わない。

---

## 3. 必須成果物・標準構成

- 単体テスト（カバレッジ ≥ 50%）、静的解析通過、TypeDoc Markdown（`docs/typedoc-md/`）、仕様・監査記録（`docs/spec/vx.y.z/` に受け入れ条件と設計判断を記載）。

```text
プロジェクトルート/
├─ docs/
│  ├─ typedoc-md/              # typedoc Markdown 出力
│  └─ spec/vx.y.z/             # バージョン付き仕様・監査記録
├─ scripts/
│  └─ qa_runner.mjs            # 一括 QA サマリーランナー
├─ src/                        # 本体ソース
├─ tests/                      # テストコード
├─ .dependency-cruiser.js      # 依存関係ルール
├─ biome.json                  # Biome 設定
├─ eslint.config.js            # ESLint flat-config
├─ mutator.config.ts           # @mizchi/mutator 設定
├─ vitest.config.ts            # Vitest 設定（または jest.*.config.js）
├─ vitest.mutator.config.ts    # mutator 用 Vitest 設定（Vitest利用時）
└─ typedoc.js                  # TypeDoc 設定
```
