# Documentation Index

本ディレクトリは **正本（SSOT）**・**参考資料（非正本）**・**一時作業領域（Git非管理）** の3区分で厳密に管理する。

## 1. 正本（SSOT / Git管理）

常に現行システムの仕様・設計と一致させる。

### 全体・アーキテクチャ・ドメイン

- [overview.md](overview.md) — プロジェクトの目的・目標・対象ユーザー・機能一覧・Non-Goals・SEO方針
- [architecture.md](architecture.md) — システム構成・技術スタック・Electronプロセス分離・ワークスペース構造・ディレクトリ構成
- [domain.md](domain.md) — 用語集・DAG再構築ルール・メタデータ保持規則・Squash/空コミット不変条件・状態遷移・環境変数仕様

### Architecture Decision Records (`adr/`)

- [adr/0001-initial-tech-stack.md](adr/0001-initial-tech-stack.md) — Electron + Vue 3 + `git` CLI + JSON/JSONL永続化を採用した技術選定判断
- [adr/0002-dag-replay-engine.md](adr/0002-dag-replay-engine.md) — 一括フィルタではなくトポロジカル順1コミット逐次リプレイエンジンを採用した設計判断
- [adr/0003-rewrite-rules-from-filter-repo-analysis.md](adr/0003-rewrite-rules-from-filter-repo-analysis.md) — git-filter-repo の分析に基づく縮退マージ・空コミット剪定・旧ハッシュ書き換え・旧オブジェクト除去等の規則の採否判断

### 機能仕様書 (`specs/`)

- [specs/workspace-and-session.md](specs/workspace-and-session.md) — 入力URI取得・ワークスペース生成・セッション永続化・中断再開・完了処理仕様
- [specs/rewrite-rules-and-plan.md](specs/rewrite-rules-and-plan.md) — 文字列/パス置換・ファイル削除・連続2コミットSquash・個別メタデータ編集・事前プレビュー仕様
- [specs/replay-and-intervention.md](specs/replay-and-intervention.md) — 全ブランチDAG逐次リプレイ・コンフリクト停止・外部エディタ修正・再コミット・タグ付け替え仕様
- [specs/verification-tasks.md](specs/verification-tasks.md) — リポジトリ内/外（`workspace/script/*`）検証タスク実行・4モード制御・一時ファイル汚染防止・プロセス制御仕様
- [specs/gui-views.md](specs/gui-views.md) — GUI画面構成・各画面の振る舞い・操作制約・ユーザー通知仕様

## 2. 参考資料（非正本 / Git管理）

- `reference/` — PoC・プロトタイプ・技術検証メモの配置領域。本番仕様の正本として扱ってはならない。Lint・型チェック・テスト・パッケージングの対象から除外する。
  - [reference/git-filter-repo-analysis.md](reference/git-filter-repo-analysis.md) — 類似ツール git-filter-repo の処理方式・境界条件の分析メモ
  - `reference/git-filter-repo/` — 上記分析に用いた git-filter-repo のローカル clone（第三者ソース。`.gitignore` により Git 管理対象外）

## 3. 一時作業領域（Git非管理）

- [artifacts/README.md](artifacts/README.md) — 不具合調査・修正時の作業領域（`before/`, `after/`, `fix_proposal.md`）の運用・破棄・正本昇格ルール