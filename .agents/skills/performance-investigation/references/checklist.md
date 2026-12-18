# ボトルネック観点チェックリスト（A〜I）

Phase 2（分類）で、計測で見つかったホットスポットをどの観点に当たるか分類する。各項目の「確認方法」は推測ではなく計測結果（`bench.perf.ts` の結果 JSON・`.cpuprofile`）で裏付けること。

## A. プロセス起動コスト（最優先で疑う）

Windows では `git` 1回の起動に 100〜300ms かかることがある（Defender のスキャン・DLL ロード）。コミット数 N に比例して起動回数が増える箇所は、ほぼ確実にボトルネックになる。

- [ ] 結果 JSON の `bySubcommand` で、`count` がコミット数に比例するサブコマンドはあるか（例: `count ≒ sourceCommits`）
- [ ] 常駐プロセス（`cat-file --batch` のような標準入出力を使う方式）にまとめられないか
  - 読み取り: `cat-file --batch` / `--batch-check`
  - 書き込み: `hash-object --stdin-paths`、`mktree --batch`、`update-ref --stdin`（ref 更新をトランザクションでまとめる）、`fast-import`
- [ ] 1コミットの処理中に、同じ情報を別の git 呼び出しで何度も取っていないか
- [ ] 制約: 必ず `git` CLI を使う（ADR 0001）。ネイティブ Git ライブラリや自前のオブジェクト書き込みには置き換えない

## B. 同じ処理の繰り返し（キャッシュ不足）

- [ ] 同じ blob に対する置換・バイナリ判定・差分計算を、コミットごとにやり直していないか（キーは blob SHA + レシピ revision）
- [ ] 同じ tree の変換結果を再利用しているか（変更のないサブツリーは SHA のまま使えるか）
- [ ] キャッシュの上限と解放のタイミングは決まっているか（E のメモリとのトレードオフ）

## C. 計算量

- [ ] 対象の候補: `src/main/domain/` の `dag.ts`、`replay-planner.ts`、`tree-diff.ts`、`tree-transformer.ts`、`replace.ts`、`path-search.ts`、`graph-layout.ts`、`history-compare.ts`、`hash-reference.ts`
- [ ] ループの中で `Array.includes` / `find` / `indexOf` / `filter` を使い O(n²) になっていないか（`Set` / `Map` に置き換えられるか）
- [ ] 文字列連結・`split`・正規表現の再コンパイルをループの中で繰り返していないか
- [ ] `.cpuprofile` の Self Time 上位に domain 層の関数が出ていないか
- [ ] 規模を 1k → 10k に増やしたときに、処理時間が線形以上に伸びていないか（規模別に計測して比べる）

## D. ファイル I/O と永続化

- [ ] `commit-map.jsonl` / `execution-log.jsonl` に1件ずつ同期書き込みや fsync をしていないか（まとめて書き出す余地はあるか）
- [ ] `session.json` を全量で書き直す頻度がコミット単位になっていないか
- [ ] 制約: 中断再開の仕様（docs/specs/workspace-and-session.md）を壊さないこと。どこまで書けば耐障害性が保たれるかを仕様で確認する

## E. メモリ

- [ ] `peakMemory.heapUsedMb` が規模に比例して際限なく増えていないか
- [ ] 全コミットや全 blob の内容を `Map` に保持し続けていないか
- [ ] 子プロセスの stdout を `Buffer.concat` で何度も連結していないか（大きい出力はストリームで処理する）

## F. IPC と Renderer

- [ ] 範囲取得 API（docs/architecture.md 第8節）の範囲を超えて全件を転送していないか
- [ ] 進捗イベントをコミットごとに送っていないか（間引いているか）
- [ ] 大きい配列やオブジェクトに `shallowRef` / `markRaw` を使い、深いリアクティブ化を避けているか
- [ ] 仮想スクロールで描画される DOM 行数が、表示範囲 + 余裕分に収まっているか
- [ ] 確認方法: `npm run dev` で DevTools の Performance パネルを使い、Long Task（50ms 超）と IPC の待ち時間を見る

## G. 待ちと並列化

- [ ] 互いに依存しない git の読み取りを、直列の `await` で待っていないか（`Promise.all` で並べられるか。ただし同時起動数には上限を設ける）
- [ ] `operation-queue.ts` が、読み取り専用の操作まで不要に直列にしていないか
- [ ] 制約: リプレイはトポロジカル順の逐次処理（ADR 0002）。コミットの書き込み順は変えない

## H. 起動と初回処理

- [ ] `workspace` フェーズで `config` / `rev-parse` などの小さい呼び出しが何回も起動されていないか（`git config` を1回の呼び出しにまとめる、`rev-parse` に複数引数を渡す）
- [ ] clone / fetch の引数は適切か（不要な checkout をしていないか）

## I. Windows 特有の事情と計測条件

- [ ] 前後の比較は同じマシン・同じ電源設定・同じ Defender 設定で行う（除外設定は計測条件として記録するだけで、製品の改善策にはしない）
- [ ] `core.autocrlf` などによる改行変換のコストは発生していないか
- [ ] 計測は最低3回行い、中央値で比べる（1回目はディスクキャッシュの影響を受けやすい）
