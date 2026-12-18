---
name: performance-investigation
description: Git-HistForge のボトルネックを計測で特定し、正しさ（出力 ref の一致）を保ったまま性能を改善する手順。規模を指定したテスト用リポジトリの生成、Electron を使わない services 層のベンチマーク（フェーズ別の時間・git 起動回数・ヒープ・CPU プロファイル）、前後比較による採否判定までを行う。ユーザーが性能調査・遅さの原因調査・高速化・大規模リポジトリ対応を依頼したときに使用する。
---

# 性能ボトルネック調査・改善 Skill

**推測で直さず、必ず計測してから直す。** さらに **最適化の前後で出力リポジトリの全 ref が一致すること** を必須の条件とする。このアプリは履歴を書き換えるツールなので、ハッシュが変わることは仕様の変更（不具合）を意味する。

## 同梱ツール

| ファイル | 役割 |
|---|---|
| `scripts/gen-fixture-repo.mjs` | `git fast-import` で、規模を指定した決定論的なリポジトリを生成する（マージ・タグ・秘密ファイルを含む） |
| `scripts/bench.perf.ts` | services 層（Workspace → Plan.dryRun → History → Replay → Finalize）を直接動かして計測する |
| `scripts/vitest.perf.config.mts` | ベンチマーク専用の vitest 設定（`npm test` や `npm run qa` には含まれない） |
| `scripts/compare-bench.mjs` | 前後の結果 JSON を比較し、ACCEPT / HOLD / REJECT を判定する（ref が一致しなければ終了コード 1） |
| `references/checklist.md` | 観点 A〜I の詳細チェックリスト |

> コマンドは **PowerShell から** 実行する（Git Bash で `/d/` 形式のカレントディレクトリにいると vitest が設定を読めない）。以下の `$S` は作業用の一時ディレクトリ（例: スクラッチパッド）、`$D` は調査名。

```powershell
$K = ".agents/skills/performance-investigation/scripts"
```

## Phase 0: シナリオと規模を決める

1. ユーザーと対象の操作を決める: `workspace`（取り込み）/ `dryRun`（計画プレビュー）/ `history`（履歴グラフを全行取得）/ `replay` / `finalize`。不明な場合はすべてを対象にする。
2. テスト用リポジトリを生成する。最初は小規模で動作を確認し、そのあと規模を上げる。
   ```powershell
   node $K/gen-fixture-repo.mjs --out "$S/fx1k"  --commits 1000
   node $K/gen-fixture-repo.mjs --out "$S/fx10k" --commits 10000 --files 2000
   ```
   主なオプション: `--files`（ファイル数）、`--changes`（1コミットで変更するファイル数）、`--merge-every`、`--secret-every`、`--tag-every`、`--blob-kb`、`--seed`。ユーザーの実リポジトリを使う場合も、入力は読み取り専用で扱われる（非破壊）。
3. レシピを変えて計測する場合は、`RewriteRecipe` の一部を書いた JSON を用意して `PERF_RECIPE` に指定する。既定のレシピは「`TOKEN-` → `REDACTED-` の置換」と「`secrets/**` の削除」。

## Phase 1: ベースラインを計測する

```powershell
$env:PERF_SOURCE = "$S/fx1k"
$env:PERF_OUT    = "docs/artifacts/$D/before/run1.json"
$env:PERF_CPU_PROF = "docs/artifacts/$D/before/prof"   # 任意: フェーズごとの .cpuprofile
# $env:PERF_PHASES = "replay,finalize"                 # 任意: 計測するフェーズを絞る
npx vitest run --config $K/vitest.perf.config.mts
```

- 結果 JSON の内容: フェーズごとの `ms`、`gitSpawns`（git の起動回数）、`gitMs`、`persistentSpawns`（常駐プロセスの起動数）、`bySubcommand`（サブコマンド別の回数と時間。時間の長い順）、`peakMemory`、`fingerprint`（出力 ref の一覧と SHA-256）。
- **同じ条件で3回計測し**（run1〜3）、中央値をベースラインにする。CPU プロファイルを取ると遅くなるので、時間の比較にはプロファイルなしの計測を使う。
- `.cpuprofile` は Chrome DevTools の Performance パネル、または VS Code で開ける。
- Renderer（観点 F）の計測は `npm run dev` で DevTools の Performance パネルを使い、操作手順と所見を `before/renderer.md` に書く。
- 保存先は `docs/artifacts/$D/`（Git 管理外。運用は `docs/artifacts/README.md` に従う）。

## Phase 2: ホットスポットを特定して分類する

1. 時間のかかったフェーズの順に、次の2つを確認する:
   - `gitMs / ms` が大きい → git 実行が中心（観点 A・H）。`bySubcommand` で `count` がコミット数に比例するものを探す。
   - `gitMs` が小さいのに `ms` が大きい → JavaScript 側の CPU 処理が中心（観点 B・C・E）。`.cpuprofile` の Self Time 上位を見る。
2. 規模を変えた計測（1k → 10k）で、処理時間の伸び方が線形か、それ以上かを確認する（観点 C）。
3. `references/checklist.md` の A〜I に分類し、候補ごとに次の3点を書く:
   - 根拠となる計測値
   - 原因箇所（`file:line`）
   - 改善の上限（Amdahl の法則: そのボトルネックがなくなった場合に全体が何%短くなるか）
4. 効果の大きい順に並べた一覧を `docs/artifacts/$D/fix_proposal.md` に書き、**実装前にユーザーに提示して、どれを実装するか合意を取る。**

## Phase 3: 改善案を制約と照らし合わせる

改善案ごとに、次の項目をすべて満たすことを確認する。1つでも満たせない案は採用しない。

- [ ] git の操作は `git` CLI のみで行う（ADR 0001。ネイティブライブラリや自前のオブジェクト書き込みは使わない）
- [ ] 元のリポジトリを変更しない。`origin` を設定せず、`push` もしない
- [ ] リプレイはトポロジカル順の逐次処理のまま（ADR 0002）。中断と再開の仕様を壊さない
- [ ] Windows と Linux の互換性を保つ（パス・改行・プロセスの終了処理は既存の抽象化を通す）
- [ ] 出力のコミット・タグ・ref を変えない（Phase 4 の `fingerprint` で確認する）
- [ ] 仕様や設計に影響する変更は、正本ドキュメント（`docs/INDEX.md` から辿る）と照らし合わせる

## Phase 4: 1件ずつ改善して検証する

1. **1つの改善につき1変更**にする。既存のテストが通る状態を保ち、必要なら単体テストや結合テストを追加する。
2. Phase 1 と同じ条件で `after/run1〜3.json` を計測し、中央値どうしを比べる:
   ```powershell
   node $K/compare-bench.mjs docs/artifacts/$D/before/run2.json docs/artifacts/$D/after/run2.json --min-gain 5
   ```
3. 判定:
   - `REJECT`（`output refs identical: NO`）→ 正しさが壊れている。必ず元に戻すか修正する。
   - `HOLD`（改善が閾値未満）→ ノイズの可能性がある。再計測しても同じなら採用しない（コードの複雑さが増えるだけのため）。
   - `ACCEPT` → 採用する。次の改善は、この `after` を新しい `before` として計測する。
4. 少なくとも1つの改善は、大規模（例: 10k）のリポジトリでも確認する。

## Phase 5: 品質ゲートとドキュメント反映

1. `completion-mandatory-quality-gates` スキルに従い、`npm run qa` を全項目通過させる。
2. 処理方式の変更（常駐化・一括化・キャッシュ導入など）は `docs/architecture.md` に反映する。設計判断にあたるものは `docs/adr/` に ADR を追加し、`docs/INDEX.md` を更新する。
3. ユーザーに次の内容を報告する:
   - フェーズ別の前後比較表（`compare-bench.mjs` の出力）
   - 計測条件（マシン・git のバージョン・規模・計測回数）
   - 採用した改善と採用しなかった改善、それぞれの理由
   - 残っているボトルネック

## 禁止事項

- 計測値を示さずに「高速化した」と報告すること
- 出力 ref が一致しない最適化を採用すること。テストの期待値を書き換えて通すこと
- 品質ゲートの設定（閾値・対象）を変えること。ベンチマークを `npm test` に組み込むこと（時間がかかるため）
- Defender の除外設定や OS のチューニングを「製品の改善」として報告すること（計測条件としての記録は可）
