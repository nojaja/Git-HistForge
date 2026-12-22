# Documentation Index

本ディレクトリは **正本（SSOT）**・**参考資料（非正本）**・**一時作業領域（Git非管理）** の3区分で厳密に管理する。

## 1. 正本（SSOT / Git管理）

常に現行システムの仕様・設計と一致させる。

### 全体・アーキテクチャ・ドメイン

- [overview.md](overview.md) — プロジェクトの目的・目標・対象ユーザー・機能一覧・Non-Goals・SEO方針
- [architecture.md](architecture.md) — システム構成・技術スタック・Electronプロセス分離・ワークスペース構造・ディレクトリ構成・履歴グラフ/MCPの処理方式
- [domain.md](domain.md) — 用語集・DAG再構築ルール・メタデータ保持規則・Squash/空コミット不変条件・状態遷移・環境変数仕様・履歴グラフのレイアウト/比較表示規則

### Architecture Decision Records (`adr/`)

- [adr/0001-initial-tech-stack.md](adr/0001-initial-tech-stack.md) — Electron + Vue 3 + `git` CLI + JSON/JSONL永続化を採用した技術選定判断
- [adr/0002-dag-replay-engine.md](adr/0002-dag-replay-engine.md) — 一括フィルタではなくトポロジカル順1コミット逐次リプレイエンジンを採用した設計判断
- [adr/0003-history-rewrite-edge-case-rules.md](adr/0003-history-rewrite-edge-case-rules.md) — 縮退マージ・空コミット剪定・旧ハッシュ書き換え・旧オブジェクト除去等、履歴書き換えの境界条件に関する規則の採否判断
- [adr/0004-history-graph-rendering.md](adr/0004-history-graph-rendering.md) — 履歴グラフの描画方式（Main側レイアウト・仮想スクロール）と編集前後の比較表示・読み取り専用差分の採用判断
- [adr/0005-mcp-interface.md](adr/0005-mcp-interface.md) — GUI プロセス内の MCP サーバー（127.0.0.1 の Streamable HTTP・トークン認証・既定無効）による GUI 同等の外部操作の採用判断
- [adr/0006-persistent-commit-writer.md](adr/0006-persistent-commit-writer.md) — コミット書き込みプロセスの再利用と非標準オブジェクトの再試行

### 機能仕様書 (`specs/`)

- [specs/workspace-and-session.md](specs/workspace-and-session.md) — 入力URI取得・ワークスペース生成・追加編集元の登録と削除・セッション永続化・中断再開・完了処理仕様
- [specs/rewrite-rules-and-plan.md](specs/rewrite-rules-and-plan.md) — 文字列/パス置換・ファイル削除・連続2コミットSquash・個別メタデータ編集・複数編集元の履歴統合・事前プレビュー仕様
- [specs/replay-and-intervention.md](specs/replay-and-intervention.md) — 全ブランチDAG逐次リプレイ・コンフリクト停止・外部エディタ修正・再コミット・タグ付け替え仕様
- [specs/verification-tasks.md](specs/verification-tasks.md) — リポジトリ内/外（`workspace/script/*`）検証タスク実行・4モード制御・一時ファイル汚染防止・プロセス制御仕様
- [specs/gui-views.md](specs/gui-views.md) — GUI画面構成・各画面の振る舞い・履歴グラフ/履歴比較・MCP接続設定・操作制約・ユーザー通知仕様
- [specs/mcp-interface.md](specs/mcp-interface.md) — MCPによる外部操作インターフェース（接続・認証・ツール一覧・実行制御・確認フラグ・エラーコード）仕様

## 2. 参考資料（非正本 / Git非管理）

- `reference/` — 類似ツールの clone・PoC・技術検証メモ等を置く一時分析用の領域。`.gitignore` により Git 管理対象外とし、Lint・型チェック・テスト・パッケージングの対象からも除外する。
  - 本番仕様の正本として扱ってはならない。分析結果は本 INDEX の正本（`domain.md`・`architecture.md`・`specs/`・`adr/`）の該当箇所へマージして反映する。
  - マージの際は特定の製品名を記載せず、正本から `reference/` 配下へのリンクも張らない。

## 3. 一時作業領域（Git非管理）

- [artifacts/README.md](artifacts/README.md) — 不具合調査・修正時の作業領域（`before/`, `after/`, `fix_proposal.md`）の運用・破棄・正本昇格ルール