# Architecture

## 1. システム全体像

Git-HistForge は Electron のプロセス分離モデルを採用し、UI描画（Renderer）と Git CLI 実行・ファイルシステム操作・検証コマンド実行（Main）を明確に分離する。

```mermaid
flowchart TB
    subgraph Renderer["Renderer Process (Vue 3 + Pinia)"]
        UI_Start["Workspace / Start View"]
        UI_Plan["Plan & Rule Editor View"]
        UI_Replay["Replay & Intervention View"]
        UI_Done["Completion Review View"]
        Store["Pinia Stores"]
        UI_Start & UI_Plan & UI_Replay & UI_Done --> Store
    end

    Preload["Preload Script (contextBridge IPC API)"]

    subgraph Main["Main Process (Node.js + TypeScript)"]
        IPC["IPC Handlers"]
        SessionMgr["Session & Workspace Manager"]
        Planner["Plan Analyzer & Dry-Run Engine"]
        ReplayEngine["DAG Replay Orchestrator"]
        RuleApplier["Text / Path / Delete Transformer"]
        TaskRunner["Verification Task Runner"]
        GitAdapter["Git CLI Adapter"]
    end

    subgraph External["OS / Local Environment"]
        GitCLI["git CLI (PATH)"]
        Shell["Shell / Script Runner"]
        ExtEditor["External Editor (VS Code etc.)"]
        FS["Workspace Directory\n(repo / script / JSON / JSONL)"]
    end

    Store <--> Preload <--> IPC
    IPC --> SessionMgr & Planner & ReplayEngine
    Planner --> GitAdapter & RuleApplier
    ReplayEngine --> GitAdapter & RuleApplier & TaskRunner & SessionMgr
    GitAdapter --> GitCLI --> FS
    TaskRunner --> Shell --> FS
    SessionMgr --> FS
    ExtEditor -. "Manual Fix during Pause" .-> FS
```

## 2. 技術スタック

| レイヤー | 採用技術 | 役割 |
|---|---|---|
| デスクトップ基盤 | Electron + `electron-vite` | 単独起動GUI、OSダイアログ、プロセス管理 |
| 言語 | TypeScript (strict) | Main / Preload / Renderer 統一開発 |
| フロントエンド | Vue 3 (`<script setup>`) + Pinia | 画面描画・状態管理 |
| Git操作 | ローカル `git` CLI (`child_process.spawn`) | クローン、履歴解析、ツリー操作、コミット作成、タグ付け替え |
| 永続化 | JSON + JSONL（ワークスペース配下） | セッション状態・編集レシピ・SHAマップ・実行ログ |
| テスト | Vitest | ドメインロジック・ルール変換・Git統合テスト（一時リポジトリ利用） |
| パッケージング | `electron-builder` | Windows（NSISインストーラ / Portable EXE）、Linux（AppImage定義） |

## 3. ワークスペースのディレクトリ構造

1つの履歴編集プロジェクトにつき1つのワークスペースディレクトリを作成する。セッションの全データと出力リポジトリを自己完結させ、アプリ再起動後もワークスペースフォルダを開くだけで再開できる構造とする。

```text
<workspace>/
├── <repo-name>/              # 編集・再構築後の出力リポジトリ（origin未設定）
├── script/                   # リポジトリ外検証用のスクリプト・コマンド配置先
├── .source-mirror/           # 入力リポジトリの読み取り専用 bare clone（解析・リプレイ元）
├── session.json              # 入力URI・ブランチ選択・編集レシピ・タスク設定・現在状態
├── commit-map.jsonl          # 1コミット完了ごとの追記ログ（oldSha -> newSha, status等）
└── execution-log.jsonl       # gitコマンド・検証タスクの標準出力/エラー追記ログ
```

### 永続化ファイル設計方針

- `session.json`: 状態遷移・レシピ更新時に一時ファイル（`session.json.tmp`）へ書き出してからアトミックリネームで置換し、強制終了時のファイル破損を防ぐ。
- `commit-map.jsonl` / `execution-log.jsonl`: 1行1JSONの追記専用（Append-Only）。再開時は末尾まで読み込んで最新のマップ状態を復元する（破損した最終不完全行があれば切り捨てて安全復旧）。

## 4. レイヤー責務

- **Renderer (`src/renderer/`)**: 画面表示、ルール編集フォーム、DAGコミット一覧（仮想スクロール＋レーンSVG描画）、ログストリーミング表示。ファイルシステムや `child_process` には直接アクセスしない。
- **Preload (`src/preload/`)**: `contextIsolation: true`, `nodeIntegration: false` のもと、型安全なIPC APIのみを `window.histforge` として公開する。
- **Main - Application Service (`src/main/services/`)**:
  - `WorkspaceService`: ワークスペース初期化、`.source-mirror` 作成、`session.json` 読み書き。
  - `PlanService`: DAG解析、ルール適用影響範囲のドライラン集計、Squash制約検証。
  - `ReplayService`: トポロジカル順の逐次リプレイ、一時停止・再開・リトライ・スキップ制御。
  - `VerificationService`: リポジトリ内/外タスクの実行、環境変数注入、タイムアウト・プロセスツリー強制終了。
- **Main - Domain (`src/main/domain/`)**: 純粋関数群（文字列/正規表現置換、globマッチング、DAGトポロジカルソート、Squash検証、状態マシン）。Electron API非依存でユニットテスト可能とする。
- **Main - Infrastructure (`src/main/infra/`)**:
  - `GitCli`: `git` コマンドのラッパー（UTF-8固定、`core.quotepath=false`、引数配列渡しによるシェルインジェクション防止）。
  - `ProcessTreeKiller`: Windows（`taskkill /T /F`）およびPOSIX（プロセスグループ `-pid` への `SIGTERM`/`SIGKILL`）を抽象化した子プロセスツリー終了機構。
  - `ExternalLauncher`: 作業リポジトリまたは対象フォルダをOS既定ファイラー／外部エディタで開く機能。

## 5. ソースコードディレクトリ構成

```text
git-histforge/
├── electron.vite.config.ts
├── electron-builder.yml
├── package.json
├── tsconfig.json
├── src/
│   ├── shared/                 # Main/Preload/Renderer共有の型定義・IPC契約
│   │   ├── types/
│   │   └── ipc.ts
│   ├── main/
│   │   ├── index.ts            # Electronアプリ起動・ウィンドウ管理
│   │   ├── ipc/                # IPCハンドラ登録
│   │   ├── domain/             # 純粋ドメインロジック（DAG・ルール・状態遷移）
│   │   ├── services/           # ユースケース実行（Workspace/Plan/Replay/Verify）
│   │   └── infra/              # git CLI・FS・プロセス制御・OS抽象化
│   ├── preload/
│   │   └── index.ts            # contextBridge定義
│   └── renderer/
│       ├── main.ts
│       ├── App.vue
│       ├── stores/             # Piniaストア
│       ├── views/              # Start / Plan / Replay / Complete 各画面
│       └── components/         # DAGグラフ・ルール編集・ログビューア等
├── tests/
│   ├── unit/                   # domain層のユニットテスト
│   └── integration/            # 実git一時リポジトリを使ったリプレイ結合テスト
└── docs/                       # 設計書群
```

## 6. クロスプラットフォーム設計（Windows主対象・Linux机上互換）

- **パス処理**: Git内部パス（ツリー・glob・置換ルール）は常にPOSIX形式（`/` 区切り）へ正規化し、OSローカルファイルシステム操作のみ `node:path` を使用する。
- **文字コード・改行**: `git` 実行時は `LC_ALL=C`（またはUTF-8ロケール）と `-c core.quotepath=false` を付与し、日本語ファイル名のエスケープやメッセージ文字化けを防ぐ。本文置換時は元ファイルの改行コード（LF / CRLF）を極力維持する。
- **コマンド実行シェル**: 検証タスク実行時、Windowsでは設定可能シェル（既定 `cmd.exe` / PowerShell / Git Bash選択可）、Linuxでは `/bin/sh -c`（または設定シェル）を使用する。
- **プロセス終了**: タイムアウト・ユーザー中断時に孫プロセス（`npm` 配下のテストランナー等）が残留しないよう、`ProcessTreeKiller` を通じてツリーごと終了させる。