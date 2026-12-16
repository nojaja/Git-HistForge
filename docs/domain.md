# Domain Model & Business Rules

## 1. 用語集（Glossary）

| 業務呼称 | コード上の名称 | 定義 |
|---|---|---|
| 入力リポジトリ | `SourceRepository` | ユーザーが指定したリモートURLまたはローカルパス。読み取り専用で扱う。 |
| ソースミラー | `SourceMirror` | ワークスペース内 `.source-mirror/` に作成した bare clone。リプレイ時の参照元。 |
| 出力リポジトリ | `TargetRepository` | ワークスペース内 `<repo-name>/` に再構築される編集後のリポジトリ。`origin` 未設定。 |
| 編集レシピ | `RewriteRecipe` | Planフェーズで定義する全編集ルール（置換・削除・Squash・個別メタデータ編集・検証設定）の集合。 |
| リプレイ計画 | `ReplayPlan` | 対象ブランチの全到達可能コミットをトポロジカル順（親→子）に並べ、各コミットの実行種別を決定した手順列。 |
| 影響コミット | `ImpactedCommit` | 編集ルールまたは手動介入によって内容・パス・親構成・メタデータに変化が生じたコミット。 |
| 検証タスク | `VerificationTask` | リプレイ中のコミット断面で実行するビルド・テストコマンドまたは外部スクリプト。 |
| 手動介入 | `ManualIntervention` | 検証失敗・コンフリクトによりリプレイが一時停止し、外部エディタで作業ツリーを修正して再試行する操作。 |

## 2. DAG再構築と不変条件（Invariants）

### 2.1 トポロジカル順序
- 対象に選択された全ブランチの先端（HEAD）から到達可能なすべてのコミットを抽出し、**必ずすべての親コミットが子コミットより先に処理される順序（親→子のトポロジカル順）** で並べる。
- 複数ブランチ間で順序が一意でない場合は、コミット日時昇順 → 元SHA昇順で決定論的にソートする。

### 2.2 親コミットの書き換え写像
- 各コミット $C$ の親リスト $[P_1, P_2, \dots, P_n]$ は、処理済みマップ `commitMap[P_i]` を参照して新親リスト $[P'_1, P'_2, \dots, P'_n]$ に写像する。
- マージコミット（親が2つ以上）は、第1親（first-parent）および第2親以降の順序を厳密に保持したまま新コミットを生成する。
- 親 $P_i$ が空コミット自動ドロップにより削除された場合、`commitMap[P_i]` は $P_i$ の直近の有効な祖先（ドロップ先）を指すものとし、DAGの連結性を維持する。

### 2.3 メタデータの保持と上書き
- 個別編集が指定されていない限り、元コミットの以下6項目を完全に保持する：
  - `GIT_AUTHOR_NAME`
  - `GIT_AUTHOR_EMAIL`
  - `GIT_AUTHOR_DATE`（タイムゾーンオフセット含む厳密形式、例: `unix_timestamp +0900`）
  - `GIT_COMMITTER_NAME`
  - `GIT_COMMITTER_EMAIL`
  - `GIT_COMMITTER_DATE`
- 文字列置換ルールが `author/committer` 対象で有効な場合、元値に置換ルールを適用した値を新値とする。個別編集が指定されている場合は、**ルール置換結果よりも個別編集を優先**する。
- GPG/SSH署名（`gpgsig` ヘッダ）は引き継がない。

### 2.4 タグの付け替え規則
- 対象コミット集合に含まれるコミットを指すタグを付け替え対象とする。
- **軽量タグ（Lightweight Tag）**: 対応する新コミットSHA（ドロップ時はその直近祖先）へ付け替える。
- **注釈付きタグ（Annotated Tag）**: タガー名・メール・日時・タグメッセージを保持したまま、新コミットSHAを指す注釈付きタグとして再作成する（タグメッセージもコミットメッセージ置換ルール対象とするか設定可能。署名は破棄）。

## 3. 編集操作の適用順序と不変条件

単一コミットに複数ルールが該当する場合、決定論的な結果を保証するため以下の固定順序で適用する。

1. **ファイル削除ルール**（完全パス / glob）— 削除対象ファイルは後続の置換処理を行わない
2. **ファイル・ディレクトリパス置換ルール** — ルール登録順に適用
   - 置換後に既存ファイルとパス衝突が発生した場合は、自動上書きせず一時停止（`PAUSED_CONFLICT`）としてユーザーへ解消を委ねる
3. **テキストファイル本文の置換ルール** — バイナリ判定でテキストとみなされたファイルのみ、ルール登録順に適用
4. **メタデータ置換ルール** — コミットメッセージ、Author/Committer氏名・メールへルール登録順に適用
5. **個別コミット編集の上書き** — ユーザーが当該コミットに明示指定したメッセージ・Author/Committer・日時を適用
6. **Squash統合判定** — 連続コミット統合対象の場合、差分とメタデータを統合先ルールに従って結合

### 3.1 バイナリファイル判定ルール
- テキスト置換から除外するバイナリ判定は、Gitの慣習に準拠し「ファイル先頭8,000バイト以内に NUL バイト（`0x00`）を含むか」で判定する。
- 補助的に拡張子ベースの強制除外リスト（ユーザー編集可能）を併用できる。

### 3.2 連続2コミット統合（Squash）の不変条件
コミット $B$ を直前の親コミット $A$ へ統合（`squash(A, B)`）できるのは、以下の条件をすべて満たす場合に限る。

1. $B$ の親が1つだけであり、それが $A$ である（$B$ はマージコミットではない）。
2. 対象DAG内において、$A$ を親として参照するコミットが $B$ 以外に存在しない（$A$ から別ブランチが分岐していない）。
3. 連鎖統合（例: $A \leftarrow B \leftarrow C$ で $B$ を $A$ へ、さらに $C$ を統合後 $AB$ へ統合）は、上記条件を再帰的に満たす限り許可する。
4. $A$ にブランチ先端またはタグが付与されている場合、統合自体は許可するが、Plan画面で**参照が統合後のコミットへ移動する旨の事前警告**を表示する。
5. 統合後のデフォルトメタデータは「日時・Author/Committerは $A$ または $B$ を選択可（既定: $B$）、メッセージは $A$ と $B$ の連結（Plan画面で編集可）」とする。

### 3.3 空コミットの扱い
- ファイル削除や置換の結果、親コミット（単一親の場合）のツリーと完全一致（差分ゼロ）になったコミットの扱い：
  - **自動ドロップ（デフォルト）**: コミットを生成せず、`commitMap[C] = commitMap[parent]` としてスキップする。ただし、**元から空コミットだったもの**および**マージコミット（親が2つ以上）** はDAG構造と意図を保つため自動ドロップしない。
  - **空コミットとして保持**: 設定切替時、`--allow-empty` 相当でコミットを保持する。

## 4. セッション状態遷移

```mermaid
stateDiagram-v2
    [*] --> INITIALIZING : ワークスペース作成・クローン開始
    INITIALIZING --> PLANNING : ミラー作成・DAG解析完了
    INITIALIZING --> FAILED : 取得/認証エラー

    PLANNING --> REPLAYING : リプレイ開始
    REPLAYING --> VERIFYING : コミット断面生成完了（検証対象）
    REPLAYING --> REPLAYING : 非検証コミット確定・次へ
    REPLAYING --> PAUSED_CONFLICT : パス衝突 / パッチ適用コンフリクト

    VERIFYING --> REPLAYING : 検証成功・一時ファイル清掃・次へ
    VERIFYING --> PAUSED_VERIFY_FAILED : 検証コマンド失敗 / タイムアウト

    PAUSED_CONFLICT --> REPLAYING : 外部修正完了・続行
    PAUSED_VERIFY_FAILED --> VERIFYING : 外部修正を反映し再コミット＆再検証
    PAUSED_VERIFY_FAILED --> REPLAYING : 検証スキップして続行（明示操作）

    REPLAYING --> PAUSED_USER : ユーザー一時停止
    PAUSED_USER --> REPLAYING : 再開

    REPLAYING --> FINALIZING : 全コミット完了・ブランチ/タグ反映
    FINALIZING --> COMPLETED : origin未設定確認・完了

    PAUSED_CONFLICT --> ABORTED : セッション中止
    PAUSED_VERIFY_FAILED --> ABORTED : セッション中止
    PAUSED_USER --> ABORTED : セッション中止
```

## 5. 検証タスクへ注入する環境変数仕様

リポジトリ内コマンド・リポジトリ外スクリプト（`workspace/script/*`）のいずれを実行する場合も、以下の環境変数を自動付与する。

| 環境変数名 | 値の説明 |
|---|---|
| `HISTFORGE_WORKSPACE_DIR` | ワークスペースルートの絶対パス |
| `HISTFORGE_WORK_REPO_DIR` | 再構築中出力リポジトリ（`<workspace>/<repo-name>`）の絶対パス |
| `HISTFORGE_EXTERNAL_SCRIPT_DIR` | 外部スクリプトディレクトリ（`<workspace>/script`）の絶対パス |
| `HISTFORGE_ORIG_COMMIT_SHA` | 現在処理中の元コミットSHA（40桁） |
| `HISTFORGE_NEW_COMMIT_SHA` | 検証時点で生成されている仮/新コミットSHA（コミット後検証時） |
| `HISTFORGE_ORIG_COMMIT_DATE` | 元コミットのCommitter日時（ISO/Git形式） |
| `HISTFORGE_ORIG_AUTHOR_NAME` | 元コミットのAuthor名 |
| `HISTFORGE_ORIG_AUTHOR_EMAIL` | 元コミットのAuthorメール |
| `HISTFORGE_REPLAY_INDEX` | 現在のリプレイ順番号（1始まり） |
| `HISTFORGE_REPLAY_TOTAL` | リプレイ計画内の総コミット数 |