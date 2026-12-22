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
    McpClient["MCP Client\n(開発エージェント等)"]

    subgraph Main["Main Process (Node.js + TypeScript)"]
        IPC["IPC Handlers"]
        MCP["MCP Server\n(Streamable HTTP, 127.0.0.1)"]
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
    McpClient -- "HTTP + Bearer token" --> MCP
    MCP --> SessionMgr & Planner & ReplayEngine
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
| 外部操作 | MCP（`@modelcontextprotocol/sdk` + `zod`、Streamable HTTP） | 開発エージェント・テストからの GUI 同等操作（[ADR 0005](adr/0005-mcp-interface.md)） |
| テスト | Vitest | ドメインロジック・ルール変換・Git統合テスト（一時リポジトリ利用） |
| パッケージング | `electron-builder` | Windows（NSISインストーラ / Portable EXE）、Linux（AppImage定義）。自動更新・公開は行わない（`publish: null`）。Renderer の依存（Vue・Pinia）は Vite でバンドルするため `devDependencies` に置き、パッケージには Main の実行時依存だけを含める |

## 3. ワークスペースのディレクトリ構造

1つの履歴編集プロジェクトにつき1つのワークスペースディレクトリを作成する。セッションの全データと出力リポジトリを自己完結させ、アプリ再起動後もワークスペースフォルダを開くだけで再開できる構造とする。

```text
<workspace>/
├── <repo-name>/              # 編集・再構築後の出力リポジトリ（origin未設定）
├── script/                   # リポジトリ外検証用のスクリプト・コマンド配置先
├── .source-mirror/           # 入力リポジトリの読み取り専用 bare clone（解析・リプレイ元）
├── .source-mirrors/          # 追加編集元の独立した読み取り専用 bare clone（ID ごと）
├── .integration-plans/      # 履歴統合の作業領域
├── session.json              # 入力URI・ブランチ選択・編集レシピ・タスク設定・現在状態
├── commit-map.jsonl          # 1コミット完了ごとの追記ログ（oldSha -> newSha, status等）
└── execution-log.jsonl       # gitコマンド・検証タスクの標準出力/エラー追記ログ
```

### 永続化ファイル設計方針

- `session.json`: 状態遷移・レシピ更新時に一時ファイル（`session.json.tmp`）へ書き出してからアトミックリネームで置換し、強制終了時のファイル破損を防ぐ。
- `commit-map.jsonl` / `execution-log.jsonl`: 1行1JSONの追記専用（Append-Only）。再開時は末尾まで読み込んで最新のマップ状態を復元する（破損した最終不完全行があれば切り捨てて安全復旧）。
- `session.json` はワークスペース内のパスを相対名（`repoDirName`）のみで保持し、ワークスペースフォルダを移動しても再開できるようにする。
- 認証情報を含む値は保存しない。入力URIに userinfo（`https://user:token@host` 形式）が含まれる場合は取り込み前に入力エラーとする。検証タスクの `env` の値は `session.json` には保存するが、`execution-log.jsonl` にはキー名のみを記録する。

### 3.1 永続化ファイルスキーマ

型定義の実体は `src/shared/types/` に置き、本節と常に一致させる。

```ts
type Sha = string;          // 40桁16進（SHA-1）。SHA-256 リポジトリは初版非対応（取り込み時に警告）
type IsoDateTime = string;  // アプリが記録する時刻（ISO 8601）
type GitRawDate = string;   // コミットオブジェクトの生形式 "1700000000 +0900"

type SessionState = 'INITIALIZING' | 'PLANNING' | 'REPLAYING' | 'VERIFYING'
  | 'PAUSED_CONFLICT' | 'PAUSED_VERIFY_FAILED' | 'PAUSED_USER'
  | 'READY_TO_FINALIZE' | 'FINALIZING' | 'COMPLETED' | 'ABORTED' | 'FAILED';
```

#### `session.json`（`SessionFile`, `schemaVersion: 1`）

| フィールド | 型 | 説明 |
|---|---|---|
| `schemaVersion` | `1` | スキーマ版数（将来のマイグレーション判定用） |
| `appVersion` | string | 最終書き込み時のアプリ版数 |
| `sessionId` | string | UUID |
| `createdAt` / `updatedAt` / `stateChangedAt` | IsoDateTime | 作成・更新・状態変更時刻 |
| `state` | SessionState | 現在状態 |
| `source` | `SourceInfo` | 入力URI（`uriKind: 'https' \| 'ssh' \| 'local'`）、`objectFormat`、`defaultBranch`、取り込み時刻、git版数、取り込み時点の参照スナップショット（`heads` / `tags`） |
| `workspace` | `{ repoDirName }` | 出力リポジトリのフォルダ名 |
| `recipe` | `RewriteRecipe` | `revision`、`selectedBranches`、`replaceRules`、`deleteRules`、`emptyCommitPolicy: 'drop' \| 'keep'`、`binaryExtensionDenylist`、`squashes`、`commitEdits`（元SHA→上書き値）、`applyMessageRulesToTagMessage`（既定 `true`）、`rewriteCommitHashesInMessages`（既定 `true`） |
| `verification` | `VerificationConfig` | `mode`、`manualSelection`、`tasks`、`cleanMode: 'fd' \| 'fdx'`（既定 `'fd'`）、`postSuccessCleanup` |
| `replay` | `ReplayProgress \| null` | `recipeRevision`（開始時固定）、`totalCommits`、`confirmedCount`、開始・終了時刻、`current`（処理中コミット文脈: `origSha`, `replayIndex`, `phase: 'building' \| 'committed' \| 'verifying'`, `newSha`, `expectedHead`, `squashGroup`, `verifyAttempt`, `manual`（手動修正の `{ tree, edit, conflictResolved }` または `null`））、`pause`（`reason: 'conflict' \| 'verify_failed' \| 'user'` の判別ユニオン。`conflict` はパス衝突の内訳 `collisions` を持つ） |
| `result` | `CompletionSummary \| null` | 完了時のみ。前後コミット数・ドロップ数・統合数・手動修正数・非マージ化数・付け替えタグ数・検証実行/スキップ数、`firstChangedCommits`、`refMap`（`{ ref, from, to }[]`）、`purgeVerified`、`remoteVerifiedEmpty` |
| `lastError` | `SessionError \| null` | `code`, `message`, `stderr?`, `stage?: 'initializing' \| 'finalizing'`（`FAILED` へ遷移した段階）, `at` |
| `additionalSources?` | `IntegrationSource[]` | 追加編集元の ID、表示名、登録時点のブランチ先端。元のローカルパスは登録情報に含めない |
| `historyIntegration?` | `SavedHistoryIntegration` | 統合の ID、追加編集元 ID を含む接続設定、保存した範囲先端、旧方式の出力完了フラグ |
| `replay.integrationRefs?` | `RefMapEntry[]` | リプレイで確定した統合ブランチの参照マップ。通常の最終化が参照する |

#### `commit-map.jsonl`（`CommitMapRecord`, 1行1件）

検証成功・検証スキップ・ドロップ・Squashグループ確定など、**コミットが確定した時点**で追記する。Squashグループは最終コミット確定時に構成コミット分をまとめて追記する。

| フィールド | 型 | 説明 |
|---|---|---|
| `v` | `1` | レコード版数 |
| `seq` | number | 追記連番 |
| `replayIndex` | number | リプレイ順番号（1始まり） |
| `origSha` | Sha | 元コミット |
| `newSha` | `Sha \| null` | 新コミット。ドロップ時は直近の有効祖先、有効祖先なしのドロップは `null` |
| `newTreeSha` | `Sha \| null` | 新コミットのツリー（手動差分の計算に使用） |
| `ruleTreeSha` | Sha | ルール変換だけで得られるツリー。`newTreeSha` と異なれば手動差分を持つ（3-way合成の base に使用） |
| `newParents` | Sha[] | 縮退除去後の親リスト。各要素は親の対応先となる**元コミットの SHA**（新 SHA ではない）。新 SHA は対応先レコードの `newSha` から引く（予測グラフと同じ ID 空間で行揃えするため） |
| `outcome` | `'reused' \| 'rewritten' \| 'dropped_empty' \| 'squashed_into_next' \| 'squash_result'` | 確定種別（`reused` = 元SHAと同一） |
| `changes` | object | `deletions`, `paths`, `content`, `metadata`, `parents`, `degenerateParentsTrimmed` の各 boolean |
| `manuallyModified` | boolean | 手動差分を持つ（後続への波及判定に使用） |
| `conflictResolved` | boolean | コンフリクト解消を経て確定した |
| `verification` | `'not_target' \| 'no_tasks' \| 'passed' \| 'skipped_by_user'` | 検証結果 |
| `verifyAttempts` | number | 検証試行回数 |
| `recipeRevision` | number | 適用したレシピ版数 |
| `at` | IsoDateTime | 確定時刻 |

#### `execution-log.jsonl`（`ExecutionLogRecord`, 1行1件）

共通フィールド `v: 1`, `seq`, `at`, `origSha?` に、`kind` による判別ユニオンを加える。

| `kind` | 主なフィールド | 用途 |
|---|---|---|
| `state` | `from`, `to`, `note?` | 状態遷移 |
| `git_start` | `runId`, `args`, `cwd` | ユーザーに意味のある git 操作（clone/fetch/checkout/gc 等）。内部の参照系コマンドは記録しない |
| `task_start` | `runId`, `taskId`, `taskName`, `attempt`, `command`, `cwd`, `shell`, `envKeys` | 検証タスク開始（環境変数は**キー名のみ**） |
| `output` | `runId`, `stream: 'stdout' \| 'stderr'`, `text` | 出力（UTF-8 デコード、行単位でまとめる） |
| `run_end` | `runId`, `exitCode`, `signal`, `timedOut`, `killedByUser`, `durationMs` | git 操作・タスクの終了 |
| `mcp_call` | `tool`, `clientName`, `resultCode`, `argsSummary` | MCP 経由の変更系操作（`docs/specs/mcp-interface.md` 第8節）。アクセストークンは記録しない |
| `app` | `level: 'info' \| 'warn' \| 'error'`, `message`, `data?` | アプリの警告・エラー（ハッシュ解決不能、非マージ化等） |

### 3.2 アプリ単位の保存データ

- `app.getPath('userData')/recent-workspaces.json`: 最近開いたワークスペースの絶対パス・最終状態・進捗・最終オープン時刻の一覧（最大20件）。認証情報や編集レシピは保存しない。ファイルが破損している場合は自動で初期化せず、エラーとして通知する。
- `app.getPath('userData')/ui-preferences.json`: 履歴グラフの列の表示有無・列幅・タグの表示有無、履歴比較の表示モード（行揃え / 独立）などの表示設定。ワークスペースには依存しない。
- `app.getPath('userData')/external-tools.json`: Git 実行ファイル（未設定なら PATH 上の git）、外部エディタとターミナルのコマンド（`{path}` を対象パスに置き換える。未設定時はエディタは OS 既定のファイラー・アプリ、ターミナルは OS ごとの既定の候補で開く）。差分ツールは git の `diff.tool` 設定に従うため保存しない（`docs/specs/gui-views.md` 2.7）。
- `app.getPath('userData')/mcp-settings.json`: MCP サーバーの有効／無効、待ち受けポート、アクセストークン（本アプリのローカル API 専用。Git の認証情報ではない）。

## 4. レイヤー責務

- **Renderer (`src/renderer/`)**: 画面表示、ルール編集フォーム、履歴グラフ・履歴比較（仮想スクロール＋行単位のレーンSVG描画、`docs/specs/gui-views.md` 2.5節）、読み取り専用の差分表示、ログストリーミング表示。ファイルシステムや `child_process` には直接アクセスしない。レーンの計算は行わず、Main から受け取ったレイアウト結果を描画する。
- **MCP (`src/main/mcp/`)**: MCP サーバー（`docs/specs/mcp-interface.md`）。IPC ハンドラと同格の入口で、ツールの入出力スキーマ定義と Application Service の呼び出しのみを行い、業務ロジックを持たない。Electron API に依存せず、Service を注入して組み立てる（Electron なしでテストできるようにするため）。HTTP の待ち受け・トークン認証・`Host` / `Origin` 検証もここで行う。
- **Preload (`src/preload/`)**: `contextIsolation: true`, `nodeIntegration: false` のもと、型安全なIPC APIのみを `window.histforge` として公開する。公開するのは `invoke(channel, ...args)` と `on(eventName, listener)` の2つで、`src/shared/ipc.ts` の `IPC_CHANNELS` にないチャネルは呼べない。
- **IPC (`src/main/ipc/`)**: チャネルごとのハンドラを `AppController` の呼び出しに対応付ける。結果は `{ ok: true, value }` / `{ ok: false, error: { code, message, details? } }` で返す（例外の `code` をそのまま返し、ない場合は `INTERNAL_ERROR`）。時間のかかる操作も完了まで待って返し、途中経過はイベントで通知する。Main → Renderer のイベントは単一チャネル `app:event` に `{ name, payload }` で送る（`session`: 開いているワークスペースの最新状態、`log`: 実行ログの追記（50 ms ごとにまとめる）、`importProgress`: 取り込みの進捗テキスト、`mcpStatus`: MCP サーバーの状態）。MCP の設定・状態は `mcp:getSettings` / `mcp:saveSettings` / `mcp:regenerateToken` / `mcp:getStatus` で扱う。
- **Main - Application Service (`src/main/services/`)**:
  - `AppController`: 画面（IPC）から呼ぶ操作の窓口。開いているワークスペースを1つ保持し、ワークスペースごとの `PlanService` / `ReplayService` / `HistoryService` を組み立てる。`SessionStore` と `ExecutionLogger` の変更を購読してイベントとして通知し、Dry-Run の結果をレシピ単位でキャッシュする。取り込み中・リプレイ実行中の切り替えは `BUSY` で拒否する。アプリ単位の設定ファイル（3.2節）の読み書きもここで行う。変更系の操作は `OperationQueue`（第9節）で直列化し、IPC と MCP の両方がこれを通る。リプレイ操作は `ReplayCommand`（`start` / `resume` / `retry` / `rerun` / `skip` / `resolve` / `recoverHead` / `abort` / `reset` / `finalize`）として受け、完了まで待つ `runReplay`（GUI）と開始時点で戻る `startReplay`（MCP）を提供する。
  - `WorkspaceService`: ワークスペース初期化、`.source-mirror` 作成、`session.json` 読み書き。
  - `PlanService`: DAG解析、ルール適用影響範囲のドライラン集計、Squash制約検証、予測グラフ（`docs/domain.md` 6.3）の構築。
  - `HistoryIntegrationService`: 追加編集元の登録・削除と、統合計画の保存を行う。ドライランでは予測された A と、編集ルールを適用した B の履歴を作業領域でつなぐ。リプレイでは確定した A を使い、検証後に統合ブランチを最終化用の隠し参照へ取り込む。
  - `SourcePullService`: 計画中に編集元（主編集元・追加編集元）のミラーへ参照元の更新を取り込み、セッションの参照スナップショットを置き換える。取り込み後は `AppController` が計画・履歴表示のサービスを作り直す。
  - `HistoryService`: 履歴グラフ・履歴比較の行、参照ラベル、レイアウト、対応関係、差分バッジと、コミット詳細、変更ファイル、読み取り専用差分を提供する。`history:open` のビュー（同時に最大8つ）を GUI と MCP で共用し、行は1回に最大500件取得できる。`plan` は編集元とドライラン、`replay` と `output` は編集元と `commit-map.jsonl` に基づく確定結果を表示する。通常の比較では元コミットを行の対応に使い、統合後の予測では出力参照から実際の予測 SHA をたどる。MCP 向けには、リポジトリと SHA で指定する `commitBySha` と `diffBySha`（本文差分は50ファイルまで）も提供し、存在しないコミットには `NOT_FOUND` を返す。
  - `ReplayService`: トポロジカル順の逐次リプレイ、一時停止・再開・リトライ・スキップ制御。
  - `VerificationService`: リポジトリ内/外タスクの実行、環境変数注入、タイムアウト・プロセスツリー強制終了。
- **Main - Domain (`src/main/domain/`)**: 純粋関数群（文字列/正規表現置換、globマッチング、DAGトポロジカルソート、Squash検証、状態マシン、履歴グラフのレーン割り当てと比較の行揃え）。Electron API非依存でユニットテスト可能とする。
- **Main - Infrastructure (`src/main/infra/`)**:
  - `GitCli`: `git` コマンドのラッパー（UTF-8固定、`core.quotepath=false`、引数配列渡しによるシェルインジェクション防止）。大量のオブジェクト読み出しは常駐 `git cat-file --batch` プロセスで行い、プロセス起動回数を抑える。
  - `ProcessTreeKiller`: Windows（`taskkill /T /F`）およびPOSIX（プロセスグループ `-pid` への `SIGTERM`/`SIGKILL`）を抽象化した子プロセスツリー終了機構。 Windows では、終了と同時に起動中だった孫プロセスが `taskkill` の列挙から漏れて孤児になることがあるため、ルートの起動時刻を受け取った場合は、プロセス一覧（PID・親 PID・起動時刻）から「終了させたプロセスを親に持ち、それより後に起動したプロセス」を子孫まで辿って追加で終了させる（PID の再利用は起動時刻で見分ける）。
  - `ExternalLauncher`: 作業リポジトリまたは対象フォルダをOS既定ファイラー／外部エディタ／ターミナルで開く機能。ターミナルの既定の候補（Windows: `wt.exe` → `cmd.exe`、Linux: `x-terminal-emulator`）は `platform` を注入して選ぶ（`docs/specs/gui-views.md` 2.7）。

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
│   │   ├── mcp/                # MCPサーバー（ツール定義・HTTP待ち受け・認証）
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
│       └── components/         # 履歴グラフ・履歴比較・差分ビューア・ルール編集・ログビューア等
├── tests/
│   ├── unit/                   # domain層のユニットテスト
│   └── integration/            # 実git一時リポジトリを使ったリプレイ結合テスト
└── docs/                       # 設計書群
```

## 6. クロスプラットフォーム設計（Windows主対象・Linux机上互換）

- **パス処理**: Git内部パス（ツリー・glob・置換ルール）は常にPOSIX形式（`/` 区切り）へ正規化し、OSローカルファイルシステム操作のみ `node:path` を使用する。
- **文字コード・改行**: `git` 実行時は `LC_ALL=C`（またはUTF-8ロケール）と `-c core.quotepath=false` を付与し、日本語ファイル名のエスケープやメッセージ文字化けを防ぐ。本文置換時は元ファイルの改行コード（LF / CRLF）を極力維持する。
- **コマンド実行シェル**: 検証タスク実行時、Windowsでは設定可能シェル（既定 `cmd.exe` / PowerShell / Git Bash選択可）、Linuxでは `/bin/sh -c`（または設定シェル）を使用する。

## 7. Git 実行環境の要件と既定設定

- **必須バージョン**: `git` 2.38 以上（`git merge-tree --write-tree` による作業ツリー非依存の3-way合成に必要）。起動時とワークスペース作成前に `git --version` で判定し、未導入・バージョン不足の場合は次工程へ進ませない。
- **全 git 実行に共通で付与する環境**: `GIT_TERMINAL_PROMPT=0`（認証プロンプトによるハング防止。GCM 等のGUI認証は従来どおり動作）、`GIT_OPTIONAL_LOCKS=0`（入力リポジトリの index 更新など読み取り時の書き込みを防止）、`GIT_NO_REPLACE_OBJECTS=1`（`refs/replace/*` による履歴の差し替えを無視し、実際のオブジェクトで処理する）、`GIT_LFS_SKIP_SMUDGE=1`（チェックアウト時の LFS 本体ダウンロードを防止）、`-c core.quotepath=false`。
- **出力リポジトリの初期設定**（`git init` 直後にローカル設定として書き込み、system / global 設定を上書きする）: `core.autocrlf=false`, `core.safecrlf=false`, `core.longpaths=true`（Windows）, `gc.auto=0`（リプレイ中の自動 gc 抑止）, `advice.detachedHead=false`, `core.hooksPath`（出力リポジトリの `.git/histforge-empty-hooks`（相対パスで設定）に空ディレクトリを作成して指定し、global 設定の hook がチェックアウト時に実行されないようにする）。最終化で `gc.auto` 設定は削除する。
- **ソースミラーからのオブジェクト取り込み**: `git fetch <.source-mirror の絶対パス> +refs/*:refs/histforge/orig/*` を用い、`remote` 設定は作成しない。最終化時の除去手順は `docs/domain.md` 3.5節に従う。
- **オブジェクト書き込み**: blob・tree・commit は一時ファイルを介して、種別ごとの常駐 `git hash-object -t <type> -w --no-filters --stdin-paths` で書き込む。tree は `--literally` を付ける。commit の常駐プロセスが失敗した場合は `--stdin` で単発実行し、Git がエラーを返したら `--literally` を付けて再試行する。tag も同じ単発の書き込みを使う。リプレイでは事前に計算した ID と書き込み結果を照合してからコミットを確定する（[ADR 0006](adr/0006-persistent-commit-writer.md)）。
- **プロセス終了**: タイムアウト・ユーザー中断時に孫プロセス（`npm` 配下のテストランナー等）が残留しないよう、`ProcessTreeKiller` を通じてツリーごと終了させる。 検証タスクは、プロセスの終了後も出力が閉じない（残った孫プロセスが出力パイプを掴んでいる）場合、上限時間（既定 3 秒）の後に残りのツリーを終了させ、出力を閉じて結果を返す。これにより、孫プロセスの残留で検証が止まり続けることはない。

## 8. 履歴グラフ表示の処理方式

- **データ取得**: 1回の `git rev-list --parents` 相当（またはリプレイ計画の DAG 解析結果）でコミットと親を取得し、件名・Author・日時は常駐 `git cat-file --batch` でまとめて読み出す。参照ラベルはスナップショット（編集元）または `git for-each-ref`（編集後）から付与する。表示用の取得は読み取り専用で行い、入力リポジトリ・ソースミラーを変更しない。
- **レイアウト計算**: Main プロセスで全行分を一括計算し（`docs/domain.md` 第6節）、結果をキャッシュする。数千〜数万行でも UI スレッドを止めないよう、Renderer 側では計算しない。必要に応じて worker_threads へ移す。
- **IPC 転送**: 行データ（コミット情報・レイアウト）は範囲指定（開始行・件数）で取得できる API とし、Renderer は表示範囲＋前後の余裕分だけを要求する。全件の一括転送は行わない。
- **描画**: 固定行高の仮想スクロールで、表示範囲の行だけを行単位の SVG として描く。左右の比較表示は同じ行高とし、行揃えモードでは縦スクロールを同期する。
- **統合後の予測**: `history:open` は `sourceId` で追加編集元を、`integrationScope` で統合の表示範囲を選ぶ。統合ブランチを既定の起点とし、全出力を表示する場合は他の出力ブランチとタグの先端も起点にする。各起点から到達する行だけを表示する。
- **差分取得**:
  - 予測側の詳細と差分は、ドライランで生成したオブジェクトのメモリキャッシュと、元からあるオブジェクトを持つ主編集元・追加編集元のミラーから取得する。統合作業領域を片付けた後も、統合後のコミット、親との差分、ツリー、ファイル本文を取得できる。
  - 同一リポジトリ内の比較（コミット詳細・2コミット比較）: 変更ファイル一覧は `git diff-tree -r -z -M --raw` と `--numstat` を突き合わせて生成する。本文差分はリポジトリをまたぐ比較と同じく、両 blob を常駐 `git cat-file --batch` で読み出して Main プロセスで unified diff を生成する（差分の生成方法を1つにまとめるため）。
  - 編集元と編集後の対応比較（リポジトリをまたぐ比較）: 完了後は旧オブジェクトが出力リポジトリから除去されている（`docs/domain.md` 3.5節）ため、元側はソースミラー、新側は出力リポジトリから `git ls-tree -r -z` で一覧を取得してパス・モード・blob ID を突き合わせる。本文差分は両 blob を `git cat-file` で読み出して Main プロセスで unified diff を生成する（pure JS の差分ライブラリ `diff`（BSD-3-Clause）を使用し、ネイティブ依存を持ち込まない）。**旧オブジェクトを出力リポジトリへ再取り込みしてはならない。**
  - GUI では変更前後の本文を IPC で読み込み、Monaco の読み取り専用差分ビューで表示する。MCP では unified diff を返す。巨大ファイル（既定 1 MiB 超）・バイナリには、どちらもサイズと blob ID の変化のみ返す。
- **外部ツール連携**: 「外部ツールで開く」は `ExternalLauncher` 経由で `git difftool --no-prompt` または外部エディタを起動する。同一リポジトリ内の比較は2つのコミットを指定して開き、対応比較（リポジトリをまたぐ比較）は両 blob を OS の一時ディレクトリへ書き出して `git difftool --no-index` で開く。一時ファイルはアプリ終了時に削除する。git に `diff.tool`（未設定なら `merge.tool`）がなければ起動せず `DIFFTOOL_NOT_CONFIGURED` を返す（`docs/specs/gui-views.md` 2.7）。
- **既存ツールのコードの扱い**: 類似ツールのソースコード・スタイルシートは流用せず、振る舞いの分析に基づいて独自に実装する（[ADR 0004](adr/0004-history-graph-rendering.md)）。

## 9. MCP サーバーの処理方式

- **起動形態**: GUI アプリの Main プロセス内で、MCP Streamable HTTP サーバーとして `127.0.0.1` のみで待ち受ける。既定は無効で、設定で有効化したときだけ起動する。画面なしの起動モードは持たない（[ADR 0005](adr/0005-mcp-interface.md)）。
- **単一インスタンス**: Electron の single instance lock でアプリの二重起動を防ぎ、同一ワークスペースを複数プロセスから操作しない。
- **認証**: `mcp-settings.json` のアクセストークンによる Bearer 認証（定数時間比較）と、`Host` / `Origin` ヘッダーの検証（DNS リバインディング対策）を、SDK のトランスポートへ渡す前に行う。
- **操作の直列化**: GUI（IPC）と MCP の変更系操作は、Main プロセス内の単一の操作キューを通して順に実行する。状態の可否判定は状態マシン（`docs/domain.md` 第4節）で行う。参照系は直列化しない。
- **GUI への反映**: Service が発行する状態変更・進捗・ログのイベントを、IPC 経由で Renderer へ通知する。操作の入口が GUI か MCP かで通知内容を変えない。
- **長時間処理**: 取り込み・リプレイ・最終化は開始時点でツール応答を返し、進捗はポーリング系ツールと MCP の進捗通知で提供する。クライアントの切断で処理を止めない。
- **操作キュー（`OperationQueue`）**: 短い操作は完了までキューを占有する。長時間処理は「開始の合図」（リプレイは次のセッション状態の遷移、取り込みはワークスペースのフォルダ作成）でキューを譲り、以降の操作は各 Service の状態チェック（`BUSY` / `INVALID_STATE`）で可否を判定する。合図の前に失敗した場合は開始の待機側へそのエラーを返す。実行中の中止は、一時停止を要求して実行中の操作の終了を待ってから中止する（`docs/domain.md` 4.1節の `PAUSED_USER` 経由の規則）。
- **モジュール構成**: `server.ts`（接続ごとの `McpServer` の組み立て）、`tool-registry.ts`（確認フラグ・応答形式・エラー変換・`mcp_call` 記録の共通処理）、`tools/`（ツール群ごとの登録）、`schemas.ts`（`zod` の入力スキーマ）、`errors.ts`（エラーコードの対応付け）、`session-summary.ts` / `session-wait.ts` / `history-views.ts`（状態の要約・待機・履歴ビューの共用）、`http-host.ts`（`McpHttpHost`: 待ち受け・認証・接続ごとのトランスポート管理）、`manager.ts`（`McpManager`: 設定の保存と待ち受けの開始・停止・状態通知）。`McpManager` と `McpHttpHost` は `src/main/index.ts` で組み立て、Electron API を MCP 層へ持ち込まない。
- **依存規則**: `domain` / `infra` / `services` から `mcp` への依存、`mcp` から Electron への依存、`mcp` と `ipc` の相互依存を dependency-cruiser で禁止する。
- **テスト**: ツールのユニット・統合テストは、Service（またはテスト用の実装）を注入した MCP サーバーに SDK のメモリ内トランスポートで接続して行い、Electron を起動しない。HTTP 層（認証・`Host` / `Origin` 検証・ポート使用中の扱い）は空きポートで待ち受けて結合テストする。
