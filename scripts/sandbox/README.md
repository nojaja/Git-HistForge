# Windows Sandbox でのミューテーションテスト

`@mizchi/mutator` は、ソースに変異を入れた状態でテストを繰り返し実行します。変異したコードは開発者の環境で何をするか分からないため、本プロジェクトのミューテーションテスト（`npm run test:mutation`）は、使い捨ての Windows Sandbox の中でだけ実行します。Sandbox を使わずに mutator を実行する npm スクリプトは用意していません。

本プロジェクトのテストは実際に `git`・子プロセス・ローカル HTTP サーバーを動かすため、変異によっては次のことが起こり得ます。

- 子プロセスの強制終了が効かず、node プロセスが残り続ける（mutator は Windows では取り残しを回収しない）
- `127.0.0.1` に限定している待ち受けアドレスが外れ、LAN に公開される
- Git の安全設定（フックの無効化など）が外れ、開発者のグローバル設定が効く

## 前提

- Windows 10/11 Pro / Enterprise / Education（Home は不可）と、CPU の仮想化支援が有効なこと
- Windows Sandbox を有効にしておくこと（初回のみ。管理者 PowerShell で実行し、再起動する）

  ```powershell
  Enable-WindowsOptionalFeature -Online -FeatureName Containers-DisposableClientVM -All
  ```

- ホストで `npm install` 済みであること（Sandbox はネットワークを無効にするため、ホストの `node_modules` を持ち込む）
- Git for Windows と node がホストに入っていること（Sandbox へ読み取り専用で見せる）

## 使い方

時間がかかるため、対象を「パート」に分けて実行できます。パートは [`mutation-sandbox.json`](mutation-sandbox.json) の `parts` で定義しています。

```powershell
npm run test:mutation                              # 全パートを --since HEAD（差分のみ）で実行
npm run test:mutation -- --part <名前>             # 1パートの全変異
npm run test:mutation -- --part <A> --part <B>     # 複数パートを順に実行
npm run test:mutation -- --part all                # 全パートの全変異（長時間）
npm run test:mutation -- --part <名前> --since main  # パート内の main との差分だけ
npm run test:mutation -- --list-parts              # パートの一覧
npm run test:mutation -- --prepare-only            # 準備（tar・request.json・.wsb）だけ行い、Sandbox は起動しない
```

- `--part` 以外の引数は、そのまま mutator へ渡します。範囲は `--part` で決めるため、`--include` は使えません。
- 複数パートは、1回の Sandbox 起動の中で順に実行します。
- Sandbox の画面が開き、終わると自動で閉じます。進行状況はホストのターミナルにも表示されます。
- Windows Sandbox は同時に1つしか起動できません。

| パート | 対象 | 型チェック |
|---|---|---|
| `main-domain` | `src/main/domain/` | `tsconfig.node.json` |
| `main-infra-core` | `src/main/infra/` のうち、下の3パート以外 | `tsconfig.node.json` |
| `main-infra-repo` | `src/main/infra/` のうち、出力・ミラーの作業ツリーや ref を書き換えるファイル | `tsconfig.node.json` |
| `main-infra-process` | `src/main/infra/` のうち、子プロセスを起動・停止するファイル | `tsconfig.node.json` |
| `main-infra-killer` | `src/main/infra/process-tree-killer.ts` | `tsconfig.node.json` |
| `main-services` | `src/main/services/` | `tsconfig.node.json` |
| `main-mcp` | `src/main/mcp/` | `tsconfig.node.json` |
| `main-entry` | `src/main/*.ts`, `src/main/ipc/` | `tsconfig.node.json` |
| `preload` | `src/preload/` | `tsconfig.node.json` |
| `renderer` | `src/renderer/`（`.ts` のみ。`.vue` は mutator の対象外） | `tsconfig.web.json` |
| `shared` | `src/shared/` | `tsconfig.node.json` |

ルートの `tsconfig.json` は他の設定を参照するだけ（`files: []`）なので、mutator の型チェックには使えません。そのためパートごとに tsconfig を指定しています。`--part` を省いたときも全パートに分けて実行するのは、このためです。

パートを追加・変更したら、次のコマンドで検証してください。全パートを合わせて mutator の対象（`coverageCheck`。`mutator.config.ts` の `include` / `exclude` と同じ値にする）をちょうど1回ずつ覆っているか、tsconfig が存在するかを確かめます。

```powershell
node scripts/sandbox/check-mutation-parts.mjs
```

## 設定（`mutation-sandbox.json`）

| 項目 | 意味 |
|---|---|
| `parts` | パート名 → `include`（mutator の `--include` に渡す glob）と `tsconfig`（`--typecheck-tsconfig`。省略可） |
| `defaultMutatorArgs` | 引数を何も付けずに実行したときの mutator 引数（既定 `--since HEAD`） |
| `coverageCheck` | `check-mutation-parts.mjs` が使う対象。`mutator.config.ts` の `include` / `exclude` と同じ値にする |
| `copyExcludeDirs` | Sandbox へコピーしないフォルダ（ビルド成果物など）。`.sandbox`・`.mutator`・`node_modules` は常に除く |
| `nodeModulesExclude` | `node_modules` の tar に入れないパス（テストで使わない大きなバイナリなど） |
| `isolatedGitConfig` | Sandbox 内で `GIT_CONFIG_GLOBAL` として使う gitconfig の行。開発者のグローバル・システム設定は読ませない |
| `testEnv` | Sandbox 内でテストに渡す環境変数 |
| `memoryMB` / `timeoutMin` / `syncIntervalSec` | Sandbox のメモリ、完了を待つ上限（分）、キャッシュを書き戻す間隔（秒） |
| `mutatorCli` | mutator の CLI のパス |

| 環境変数 | 意味 |
|---|---|
| `MUTATION_SANDBOX_KEEP_OPEN=1` | 実行後に Sandbox を閉じない（調査用） |
| `MUTATION_SANDBOX_TIMEOUT_MIN` | `timeoutMin` を上書きする |
| `MUTATION_SANDBOX_MEMORY_MB` | `memoryMB` を上書きする |
| `MUTATION_SANDBOX_REFRESH_NM=1` | `node_modules` の tar を必ず作り直す（`node_modules` を手で書き換えた場合など） |

## キャッシュと再実行

再実行で前回の結果を使えるように、次の3つをホスト側に残します。

| キャッシュ | 置き場所 | 効果 |
|---|---|---|
| mutator の結果（`.mutator/`） | `.sandbox/io/mutator-cache/` | 事前のテスト実行・型チェック・判定済みの変異を再利用する。パート（`--include` の組み合わせ）ごとに別々に保存される |
| 実行途中の判定（`*.resume.sqlite`） | 同上 | 中断した実行を、次回は続きから再開する |
| `node_modules` の tar | `.sandbox/node_modules/` | Sandbox への持ち込みを1ファイルの展開で済ませる。ロックファイルが変わったときだけ作り直す |

- mutator のキャッシュは、実行中も `syncIntervalSec` ごとと各パートの終了時にホストへ書き戻します。Sandbox を途中で閉じた場合やタイムアウトした場合も、直前の書き戻しまでの結果は残り、同じコマンドを再実行すると続きから再開します。
- 書き戻しは [`sync-mutator-cache.mjs`](sync-mutator-cache.mjs) が行います。SQLite は `VACUUM INTO` で整合した写しを取り、どのファイルも一時ファイルに書いてから置き換えるので、書き戻しの途中で止まっても前回の写しは壊れません。
- キャッシュの再利用は、ソース・テスト・設定ファイルの内容と、Sandbox 内のリポジトリのパス（`C:\sbx\work\repo`。毎回同じ）で判定されます。ソースを変えたパートは、変えた部分に関係する変異だけが再実行されます。
- キャッシュを捨てて最初からやり直すときは、`.sandbox/io/mutator-cache/` を削除します。

## 結果

`.sandbox/io/`（Git 管理外）に書き戻されます。

| ファイル | 内容 |
|---|---|
| `mutator.out.log` / `mutator.err.log` | mutator の標準出力・標準エラー（全パート分） |
| `report/<パート>/mutation.json` | パートごとの mutator のレポート |
| `result.json` | 全体とパートごとの終了コード・所要時間 |
| `sandbox-entry.log` | Sandbox 内の処理の記録（キャッシュの書き戻しを含む） |

スクリプトの終了コードは mutator の終了コード（0 成功 / 1 引数の誤り / 2 閾値未達 / 4 変異なしでテストが失敗）で、複数パートのときは最大値です。Sandbox を開始できない（10〜12）、途中で閉じられた（13）、起動しない（14）、タイムアウトした（15）場合は 10 以上を返します。

## 仕組み

| 構成 | 内容 |
|---|---|
| [`run-mutator-sandbox.ps1`](run-mutator-sandbox.ps1) | ホスト側。引数とパートを解釈し、`node_modules` の tar と `.sandbox/mutator.wsb` を用意して Sandbox を起動し、`result.json` ができるまで待つ |
| [`sandbox-entry.ps1`](sandbox-entry.ps1) | Sandbox 内で自動実行される入口。リポジトリのコピーと `node_modules` の展開、キャッシュの復元を行い、パートを順に実行し、結果を書き戻して Sandbox を終了する |
| [`sync-mutator-cache.mjs`](sync-mutator-cache.mjs) | mutator のキャッシュを、壊れた途中状態を残さずに書き戻す |
| [`check-mutation-parts.mjs`](check-mutation-parts.mjs) | パート定義の検証 |
| [`mutation-sandbox.json`](mutation-sandbox.json) | プロジェクト固有の設定 |

| Sandbox 内 | ホスト | 書き込み |
|---|---|---|
| `C:\sbx\src` | リポジトリ | 不可 |
| `C:\sbx\node` | 実行中の node の実体があるフォルダ | 不可 |
| `C:\sbx\git` | Git for Windows のインストール先 | 不可 |
| `C:\sbx\io` | `.sandbox/io/` | 可 |

- mutator は Sandbox 内のコピー（`C:\sbx\work\repo`）に対して実行します。ジャンクションは辿りません。
- ネットワーク・クリップボード・プリンタ・GPU・音声・カメラは無効です。
- `node_modules` の tar には、テストで使わない Electron 本体（`node_modules/electron/dist`）を含めません。
- 隔離用の gitconfig（`isolatedGitConfig`）には次の設定だけを置きます。
  - `safe.directory = *`：管理者で動くと作成物の所有者が Administrators になり、コピーしたリポジトリもテストが `%TEMP%` に作るリポジトリも、所有者チェックで拒否されるため
  - `user.name` / `user.email`：一部のテストは識別情報を渡さずに `git merge` などを行うため

## 注意

- 入口スクリプトは `WDAGUtilityAccount`（Sandbox の利用者）以外では `shutdown` しません。`MUTATION_SANDBOX_ROOT` を指定すると、ホスト上でも同じ手順を試せます（動作確認用）。
- ホストのターミナルで Ctrl+C を押しても、Sandbox は動き続けます。止めるときは Sandbox のウィンドウを閉じてください（キャッシュは直前の書き戻しまで残ります）。
- Sandbox 内はホストより遅くなります（事前のテスト実行で 2〜3 倍程度）。タイムアウトは `vitest.mutator.config.ts` で延ばしていますが、テスト本体に個別指定したタイムアウトは延びません。
