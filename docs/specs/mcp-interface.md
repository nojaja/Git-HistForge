# Spec: MCP による外部操作インターフェース

## 1. 目的

開発エージェント等の外部クライアントから、Model Context Protocol（MCP）経由で GUI と同等の操作を行えるようにする。主な用途は次のとおり。

- 開発エージェント経由で、文字列置換ルール（単純文字列・大文字小文字区別・正規表現・複数ルール）の適用、指定ファイル（完全パス・glob）の完全削除と空コミットのドロップ／保持切替を行う。
- 本ツール自体のテスト・デバッグで、操作を自動化し、その結果を GUI 上で人が確認する。

## 2. 基本方針

- **GUI と同一の処理**: MCP ツールは Main プロセスの Application Service（`docs/architecture.md` 第4節）を呼び出す入口であり、IPC ハンドラと同格とする。MCP 専用の業務ロジックは持たない。バリデーション・状態遷移（`docs/domain.md` 第4節）・永続化は GUI 操作と同一に適用される。
- **GUI 起動中のみ提供**: MCP サーバーは GUI アプリのプロセス内で動作する。GUI を起動していないとき、および設定で無効にしているときは接続できない。画面なしで単独起動するモードは提供しない。
- **GUI への即時反映**: MCP 経由の操作結果（ワークスペースの切り替え、ルール変更、状態遷移、進捗、ログ）は GUI 操作と同じイベントで Renderer へ通知され、画面に即時反映される。
- **既存の制約の維持**: MCP 経由でも以下を提供しない。
  - `git push`・remote / `origin` の設定・任意の git コマンド実行
  - 認証情報（パスワード・トークン・SSH 鍵）の受け取り。URI に userinfo が含まれる場合は GUI と同様に拒否する（`docs/specs/workspace-and-session.md`）。
  - ファイルの読み書きツール（手動修正はクライアント自身のファイル操作で作業ツリーを直接編集する。第6節）
  - アプリの終了・設定変更（MCP の有効化・ポート・トークンを含む）
- **入力リポジトリの非破壊**: 入力リポジトリ・ソースミラーは読み取り専用のままとする。

## 3. 接続仕様

### 3.1 トランスポートと待ち受け

| 項目 | 仕様 |
|---|---|
| プロトコル | MCP Streamable HTTP（公式 TypeScript SDK を使用） |
| エンドポイント | `http://127.0.0.1:<port>/mcp` |
| 待ち受けアドレス | `127.0.0.1` のみ。`0.0.0.0` や外部インターフェースでは待ち受けない |
| ポート | 設定値（既定 `47390`）。使用中の場合は自動で別ポートへ切り替えず、GUI にエラーを表示して MCP を停止状態にする（クライアント設定とのずれを防ぐため） |
| 有効化 | 既定は**無効**。GUI の設定で有効化したときだけ待ち受ける。設定はアプリ再起動後も保持する |
| 同時接続 | 複数クライアントの同時接続を許可する。変更系の操作はアプリ内で直列化する（第5節） |

### 3.2 認証とリクエスト検証

- **アクセストークン**: アプリが初回有効化時に 256 bit の乱数トークンを生成し、`userData/mcp-settings.json` に保存する。クライアントは `Authorization: Bearer <token>` を付与する。トークンは Git の認証情報ではなく、本アプリのローカル API 専用である。
- GUI の設定画面でトークンの表示・コピー・再生成ができる。再生成すると既存の MCP セッションはすべて切断する。
- トークンが無い・一致しない場合は HTTP 401 を返す。比較は定数時間で行う。
- **DNS リバインディング対策**: `Host` ヘッダーが `127.0.0.1:<port>` または `localhost:<port>` 以外の場合は HTTP 403 を返す。`Origin` ヘッダーが付いていて、それが上記以外の場合も HTTP 403 を返す。
- トークンは実行ログ・エラーメッセージに出力しない。

### 3.3 二重起動の防止

アプリは単一インスタンスとし（Electron の single instance lock）、2つ目の起動は既存ウィンドウの前面化に置き換える。同一ワークスペースを複数プロセスから操作する状況を作らない。

## 4. ツール一覧

ツールは「操作中のワークスペース」（GUI で現在開いているワークスペース）を対象とする。ワークスペースを開いていない状態で対象を必要とするツールを呼ぶと `NO_ACTIVE_WORKSPACE` を返す。

### 4.1 環境・ワークスペース

| ツール | 主な入力 | 出力・動作 |
|---|---|---|
| `get_git_environment` | なし | 検出した git のバージョンと可否（GUI の環境ステータスバーと同じ） |
| `workspace_list_recent` | なし | 最近のワークスペース一覧（`recent-workspaces.json` の内容） |
| `workspace_create` | `sourceUri`, `parentDir`, `name`, `branches?` | ワークスペースを作成して取り込みを開始する。取り込みは長時間処理（第5.2節）で、フォルダを作り取り込みを始めた時点でワークスペースのパスを返す。`branches` は編集対象ブランチの初期選択で、取り込んだリポジトリに無い名前は除外して実行ログへ警告を残す（1つも残らない場合と省略時は全ブランチ） |
| `workspace_open` | `path` | 既存ワークスペースを開き、GUI の表示も切り替える |
| `session_get` | なし | 状態・進捗・一時停止情報・直近エラー（`session.json` の要約） |

### 4.2 ルール（編集レシピ）

レシピの変更系ツールは `baseRevision`（呼び出し側が最後に読んだ `RewriteRecipe.revision`）を必須とする。現在の revision と一致しない場合は `REVISION_CONFLICT` を返し、変更しない（GUI と MCP の同時編集で、相手の変更を気付かずに上書きするのを防ぐ）。成功時は新しい revision を返す。

| ツール | 主な入力 | 出力・動作 |
|---|---|---|
| `rules_get` | なし | 現在の `RewriteRecipe` 全体と revision |
| `rules_set_replacements` | `baseRevision`, `rules: ReplaceRule[]` | 文字列置換ルールの一覧を丸ごと置き換える（単純文字列・大小区別・正規表現・複数ルール・対象範囲・`fileGlobFilter`） |
| `rules_set_file_removals` | `baseRevision`, `rules: DeleteRule[]`, `emptyCommitPolicy?: 'drop' \| 'keep'` | ファイル完全削除ルール（完全パス・glob）の一覧を置き換え、空コミットのドロップ／保持を切り替える |
| `rules_set_squashes` | `baseRevision`, `squashes: SquashDirective[]` | Squash 指定の一覧を置き換える |
| `rules_set_commit_edits` | `baseRevision`, `edits: Record<Sha, CommitMetadataOverride>` | 個別コミットのメタデータ編集を置き換える |
| `rules_set_options` | `baseRevision`, `selectedBranches?`, `binaryExtensionDenylist?`, `applyMessageRulesToTagMessage?`, `rewriteCommitHashesInMessages?` | その他のレシピ項目を変更する |

- 入力は `src/shared/types/recipe.ts` の型と同じ構造とし、GUI と同じバリデーション（正規表現の構文、glob の構文、Squash 制約等）を行う。エラーがある場合は `INVALID_ARGUMENT` とルールごとのエラー一覧を返し、レシピは変更しない。
- 部分更新（1ルールだけの追加・削除）用のツールは設けない。`rules_get` で取得した一覧を編集して丸ごと送る。
- レシピが固定された後（`REPLAYING` 以降、`docs/domain.md` 4.1節）は `INVALID_STATE` を返す。

### 4.3 プラン

| ツール | 主な入力 | 出力・動作 |
|---|---|---|
| `plan_dry_run` | なし | Dry-Run の集計（影響コミット数、ルール別ヒット件数、ドロップ予定、縮退マージ・警告一覧）。保存済みの履歴統合がある場合、ルール別ヒット件数と削除対象には追加編集元の対象範囲も含める。コミット数と予測の参照マップは主編集元の集計 |
| `plan_search_paths` | `query?`, `limit?`（既定 100、最大 1000） | 元の履歴（全ブランチ・削除済みを含む）に現れたファイルパスの検索。`query` は部分一致（大小区別なし）または glob（`*` `?` `[]` `{}` を含む場合）、空ならすべて。`{ paths, total, truncated }` を返す。不正な glob は `INVALID_ARGUMENT`。Plan 画面のファイル削除タブの検索と同じ内容 |
| `plan_get_affected_commits` | `offset`, `limit`, `filter?` | 影響を受けるコミットの一覧（範囲指定）。`filter` は `affected`（既定: 変更・ドロップ・Squash の対象）/ `all` / `direct`（ルールが直接ヒット）/ `propagated`（親の書き換えのみで変わる）/ `dropped` / `squashed` |

### 4.4 検証設定

| ツール | 主な入力 | 出力・動作 |
|---|---|---|
| `verification_get` | なし | 現在の `VerificationConfig` |
| `verification_set` | `config: VerificationConfig`, `confirm` | 検証設定を置き換える。タスクに任意のコマンドを含むため、`confirm: true` が無い場合は `CONFIRMATION_REQUIRED` を返し変更しない |

一時停止中（`PAUSED_*`）にも変更できる点は GUI と同じ（`docs/domain.md` 4.1節）。

### 4.5 リプレイと手動介入

| ツール | 主な入力 | 出力・動作 |
|---|---|---|
| `replay_start` | なし | リプレイを開始してすぐ戻る（第5.2節） |
| `replay_wait` | `until: 'paused' \| 'finished' \| 'any_change'`, `timeoutMs` | 指定の状態になるかタイムアウトまで待ち、その時点の状態を返す。`finished` は `READY_TO_FINALIZE`・`COMPLETED`・`ABORTED`・`FAILED` のいずれか。`paused` は `PAUSED_*` に加えて `finished` の状態でも待ち終える。`any_change` は状態・処理済みコミット数・ワークスペースの開閉のいずれかが変わった時点で終える。ワークスペースが閉じられた場合とタイムアウトは「未到達」として現在の状態を返す。`timeoutMs` の上限は 300000 |
| `replay_pause` | なし | 一時停止（実行中タスクは強制終了） |
| `replay_resume` | `force?` | `PAUSED_CONFLICT` / `PAUSED_USER` からの続行。`PAUSED_CONFLICT` では作業ツリーの手動修正を取り込んで確定する。コンフリクトマーカーが残る場合は `CONFLICT_UNRESOLVED`（`force: true` で強制確定）。パス衝突の候補ファイルが残る場合は `force` でも拒否する |
| `replay_retry_verification` | `files?`, `edit?` | `PAUSED_VERIFY_FAILED` で、手動修正を反映して再コミット・再検証する。`files` で取り込むファイルを限定でき（省略時はすべて）、`edit` でメッセージ・日時などのメタデータを同時に編集できる。取り込まなかった変更は破棄される |
| `replay_rerun_verification` | なし | `PAUSED_VERIFY_FAILED` で、コミットを作り直さず作業ツリーを当該断面へ戻して検証だけを再実行する |
| `replay_recover_head` | なし | 一時停止中に HEAD が当該コミットからずれた場合（`HEAD_MISMATCH`）、当該コミット断面へ戻す |
| `replay_reset_to_planning` | `confirm` | `ABORTED` / `FAILED` / `COMPLETED` から出力リポジトリを作り直して `PLANNING` へ戻す（`confirm: true` 必須） |
| `replay_skip_verification` | `confirm` | 検証を飛ばして続行する（明示操作のため `confirm: true` 必須） |
| `replay_abort` | `confirm` | セッションを中止して `ABORTED` へ遷移する（`confirm: true` 必須）。実行中に呼んだ場合は、GUI と同様に実行中タスクを終了して `PAUSED_USER` を経由する |
| `pause_get_details` | なし | 一時停止中の詳細: 停止理由、対象コミット、作業ツリーの絶対パス、コンフリクトファイル・変更ファイル一覧、失敗タスクの最後の実行の出力（末尾 100 行） |
| `log_get` | `afterSeq?`, `limit`, `types?` | 実行ログ（`execution-log.jsonl`）の範囲取得。`afterSeq` を指定するとその連番より後を先頭から `limit` 件、省略時は末尾の `limit` 件を返す（`limit` は既定 200・上限 1000）。`types` でイベント種別を絞り込む |

### 4.6 履歴参照（読み取り専用）

| ツール | 主な入力 | 出力・動作 |
|---|---|---|
| `history_graph_get` | `side: 'source' \| 'output' \| 'predicted'`, `offset`, `limit` | 履歴グラフの行（コミット情報・参照ラベル）。レーンの描画データは返さない。`source` は元リポジトリ、`output` は出力リポジトリ（完了後）、`predicted` は現在のレシピによる予測（Plan 画面の右側と同じ） |
| `history_compare_get` | `offset`, `limit` | 行揃えの対応関係と差分バッジ（`docs/domain.md` 6.3節）。右側はセッション状態に応じて、`PLANNING` / `INITIALIZING` では予測、`COMPLETED` では出力リポジトリ、それ以外ではリプレイの進行状況とする |
| `commit_get` | `side`, `sha` | コミット詳細と変更ファイル一覧 |
| `diff_get` | `from: { side, sha }`, `to: { side, sha }`, `path?` | 読み取り専用の unified diff。巨大ファイル・バイナリの扱いは GUI と同じ（`docs/architecture.md` 第8節）。`path` 省略時は全変更ファイルを返すが、本文差分を含めるのは先頭 50 ファイルまでとし、総数と省略の有無を返す。`path` は改名元のパスでも指定できる |

### 4.7 完了

| ツール | 主な入力 | 出力・動作 |
|---|---|---|
| `session_finalize` | `confirm` | 最終化（参照の確定・旧オブジェクトの除去、`docs/domain.md` 3.5節）。`READY_TO_FINALIZE`、または最終化で失敗した `FAILED`（`lastError.stage: 'finalizing'`）でのみ実行できる。取り消せないため `confirm: true` 必須 |
| `completion_get_summary` | なし | 完了サマリ（`CompletionSummary`）と出力リポジトリのパス、手動確認コマンド |

## 5. 実行制御

### 5.1 直列化と状態チェック

- 変更系の操作（ワークスペース作成・切り替え、レシピ・検証設定の変更、リプレイ制御、最終化）は、GUI 操作と MCP 操作を含めてアプリ内の単一キューで直列化する。
- 各操作は実行時点のセッション状態で可否を判定し、許可されない状態では `INVALID_STATE`（現在の状態と許可される状態を含む）を返す。
- 長時間処理（取り込み・リプレイ・最終化）の実行中にワークスペースを切り替えようとした場合は `BUSY` を返す。
- 参照系のツールは直列化の対象外とし、いつでも呼べる。

### 5.2 長時間処理

- `workspace_create`・`replay_start`・`replay_resume`・`replay_retry_verification`・`replay_rerun_verification`・`replay_skip_verification`・`session_finalize` は処理を開始した時点（セッション状態が遷移した時点。それより先に終われば終了時点）で戻り、完了は待たない。開始前に失敗した場合はそのエラーを返し、開始後の失敗はセッションの状態・直近エラーと実行ログに残る。
- `replay_pause`・`replay_recover_head`・`replay_abort`・`replay_reset_to_planning` は短時間で終わるため、完了まで待って結果を返す。
- 進捗は `session_get` / `replay_wait` で取得する。`replay_wait` の呼び出しでクライアントが MCP の進捗トークンを指定した場合は、待機中に処理済みコミット数が増えるたびに、処理済みコミット数・総数を進捗通知として送る。
- クライアントの切断は処理を止めない（GUI からも同じ処理を見ているため）。中断は `replay_pause` / `replay_abort` の明示操作でのみ行う。

### 5.3 確認フラグ

取り消せない操作と任意のコマンドを登録する操作（`verification_set`・`replay_skip_verification`・`replay_abort`・`replay_reset_to_planning`・`session_finalize`）は、引数 `confirm: true` が無ければ何もせず `CONFIRMATION_REQUIRED` を返す。エラーには操作の影響（例: 「旧オブジェクトを除去します。この操作は取り消せません」）を含める。GUI 側の確認ダイアログは表示しない。

## 6. 手動修正の流れ（エージェントによる修正）

1. `replay_wait` で一時停止を検知する。
2. `pause_get_details` で停止理由・作業ツリーのパス・対象ファイルを取得する。
3. クライアント自身のファイル操作で作業ツリーを直接編集する（本アプリは外部エディタで編集された場合と区別しない）。
4. 状態に応じて `replay_resume` または `replay_retry_verification` を呼ぶ。確定したコミットは GUI 操作と同様に `manuallyModified: true` となる。

## 7. 応答形式とエラー

- 成功時は、構造化データ（MCP の `structuredContent`）と、同じ内容の JSON テキストを返す。各ツールの出力スキーマを宣言する。
- 失敗時はツール結果を `isError: true` とし、`{ code, message, details? }` を JSON テキストで返す（失敗時は `structuredContent` を返さない）。
- 入力スキーマ違反（型・必須項目・未知のプロパティ）は、ツールの処理に入る前に MCP SDK が検出し、SDK 既定の形式（`isError: true` と `Input validation error: ...` で始まるテキスト）で返す。`{ code }` の JSON にはならない。
- 内部のエラー種別を下表のコードへ対応付けた場合は、元の種別を `details.cause`、元の詳細を `details.info` に入れる（例: 編集できない状態は `INVALID_STATE`、検証設定・URI・名前の誤りは `INVALID_ARGUMENT`）。`INVALID_STATE` の `details` には現在の状態（`state`）と、判明している場合は許可される状態（`allowed`）を含める。

| コード | 意味 |
|---|---|
| `INVALID_ARGUMENT` | ルール・検証設定・ポートなどのバリデーションエラー（入力スキーマ違反は上記の SDK 形式） |
| `NO_ACTIVE_WORKSPACE` | ワークスペースを開いていない |
| `INVALID_STATE` | 現在のセッション状態では実行できない |
| `REVISION_CONFLICT` | `baseRevision` が現在の revision と一致しない |
| `CONFIRMATION_REQUIRED` | `confirm: true` が必要 |
| `BUSY` | 長時間処理の実行中で受け付けられない |
| `GIT_UNSUPPORTED` | git が未検出、またはバージョン不足 |
| `NOT_FOUND` | 指定したワークスペース・コミット・パスが存在しない |
| `INVALID_RECIPE` | 編集レシピがバリデーションを通らないためリプレイを開始できない |
| `PLAN_BLOCKED` | ドライランにエラー重大度の警告があるためリプレイを開始できない |
| `SCRIPT_NOT_FOUND` | 外部スクリプト指定の検証タスクのスクリプトが存在しない |
| `REMOTE_NOT_EMPTY` | 出力リポジトリに remote が登録されている |
| `HEAD_MISMATCH` | 一時停止中の出力リポジトリの HEAD が当該コミット断面と一致しない |
| `CONFLICT_UNRESOLVED` | コンフリクトマーカーまたはパス衝突の候補ファイルが残っている |
| `INTERNAL_ERROR` | 想定外のエラー（詳細は実行ログを参照） |

## 8. 記録

- MCP 経由の変更系操作は、実行ログへ `mcp_call` イベントとして記録する（ツール名・クライアント名・結果コード。`confirm` 等の引数の要約を含め、トークンは含めない）。引数の要約は `名前=値` の列挙で、文字列は 40 文字、配列は件数、全体は 200 文字で切り詰める。参照系のツールは記録しない。
- GUI のステータスバーに MCP の状態（無効 / 待ち受け中 / 接続中のクライアント数 / ポート使用中エラー）を表示する（`docs/specs/gui-views.md`）。

## 9. 受入条件

### 正常系
- [ ] 設定で MCP を有効化すると `127.0.0.1:<port>/mcp` で待ち受け、正しいトークンを付けたクライアントがツール一覧を取得できる。
- [ ] MCP 経由で、単純文字列・大小区別・正規表現を含む複数の置換ルールを設定し、Dry-Run の結果が GUI で同じルールを設定した場合と一致する。
- [ ] MCP 経由で、完全パスと glob の削除ルールを設定し、空コミットのドロップ／保持を切り替えると、Dry-Run のドロップ予定がそれに応じて変わる。
- [ ] MCP 経由で取り込み → ルール設定 → リプレイ → 最終化まで実行でき、出力リポジトリの remote が空のままである。入力リポジトリは変更されない。
- [ ] 検証失敗で一時停止した後、クライアントが作業ツリーを直接修正して `replay_retry_verification` を呼ぶと、再検証を経て続行し、確定コミットが `manuallyModified: true` になる。
- [ ] MCP 経由の操作（ルール変更・状態遷移・進捗）が GUI に即時反映される。
- [ ] GUI でルールを変更した後、古い `baseRevision` で `rules_set_replacements` を呼ぶと `REVISION_CONFLICT` が返り、GUI の変更が保持される。
- [ ] MCP 経由の変更系操作が実行ログに `mcp_call` として記録され、トークンが含まれない。

### 異常系
- [ ] MCP が無効のときはポートを待ち受けない。
- [ ] トークンなし・不一致のリクエストは 401、許可されない `Host` / `Origin` のリクエストは 403 で拒否される。
- [ ] 設定したポートが使用中の場合、別ポートへ切り替えずに GUI にエラーを表示する。
- [ ] `confirm: true` なしの `session_finalize`・`replay_abort`・`replay_reset_to_planning`・`replay_skip_verification`・`verification_set` は `CONFIRMATION_REQUIRED` を返し、状態が変わらない。
- [ ] `REPLAYING` 中のレシピ変更は `INVALID_STATE` を返す。
- [ ] userinfo を含む URI での `workspace_create` は拒否され、ワークスペースは作成されない。
- [ ] push・remote 設定・任意 git コマンドを行うツールがツール一覧に存在しない。
- [ ] トークンを再生成すると、既存の MCP セッションが切断され、旧トークンでは接続できない。
