# ADR 0003: git-filter-repo の分析に基づく書き換え規則の採用

- **Status**: Accepted
- **Date**: 2026-12-17

## Context

初期設計書（`docs/domain.md`, `docs/specs/*`）では、空コミットのドロップに伴うマージの縮退、メッセージ中の旧コミットハッシュ、文字コード、旧オブジェクトの除去、手動修正の波及がマージに達した場合など、履歴書き換えの境界条件が未定義だった。

同種の機能を持つ [git-filter-repo](https://github.com/newren/git-filter-repo)（`docs/reference/git-filter-repo/`、非正本）は多数の実リポジトリで検証された境界条件の扱いを持つため、そのドキュメント・ソース・テストを分析し（分析メモ: [`docs/reference/git-filter-repo-analysis.md`](../reference/git-filter-repo-analysis.md)）、本プロジェクトへの採否を判断した。

なお ADR 0002 のとおり、本プロジェクトは `fast-export | fast-import` の一括方式ではなく逐次リプレイ方式を採用しており、git-filter-repo の実装をそのまま流用するものではない。採用するのは**規則（振る舞い）**のみである。

## Decision

### 採用する（git-filter-repo 準拠）
1. **縮退マージの扱い**: `--prune-degenerate auto` 相当。書き換えにより冗長化した親のみ除去し、元から冗長だった親（`--no-ff`）は保持する。非マージ化して差分ゼロなら剪定する（`domain.md` 2.2.1）。
2. **空コミットの剪定**: `--prune-empty auto` 相当。元から空のコミットは保持するが、親がドロップされた場合は剪定する。親がすべて消えたコミットはルートに繰り上げる（`domain.md` 3.3）。
3. **旧コミットハッシュの書き換え**: 既定 ON。一意に解決できるハッシュのみ同じ桁数で置換し、解決できないものは残して警告する（`domain.md` 2.2.2）。
4. **バイト列基準の置換**: 単純文字列はバイト単位で置換し、正規表現は既定で特殊フラグ（multiline / dotAll）なし（`domain.md` 3.1.1）。
5. **タガーへの人名・メールルール適用**（`domain.md` 2.4）。
6. **パス衝突の許容条件**: 衝突エントリが同一 blob・同一モードなら統合する（`domain.md` 第3節）。
7. **旧オブジェクトの除去と検証**: 隠し参照削除 → `reflog expire --expire=now --all` → `gc --prune=now`、最初に変更されたコミットの `cat-file` による不在確認（`domain.md` 3.5）。
8. **LFS / Submodule の検出**: `.gitattributes` の `filter=lfs` と LFS ポインタ形式の検出、モード `160000` の内容非変換。

### 採用しない（本プロジェクト独自の判断）
1. **glob の意味**: git-filter-repo は fnmatch（`*` が `/` をまたぐ）だが、設計書の例（`**/*.bin`）と利用者の慣れを優先し globstar 方式を採用する。
2. **メッセージの UTF-8 再エンコード**: git-filter-repo の既定は再エンコードだが、「メタデータ厳密保持」を優先し再エンコードしない。
3. **パス衝突時の即時エラー終了**: 対話的に解消できる `PAUSED_CONFLICT` とする。
4. **全参照の書き換え**（stash, notes 等）: 対象は選択ブランチと到達可能タグのみとし、その他は警告して出力しない。

### git-filter-repo に該当がなく独自に定義した事項
- 手動修正の波及がマージに達した場合は、手動差分を持つ親ごとに第1親から順に3-way合成する（`domain.md` 3.4）。git-filter-repo はスナップショット方式で差分の波及を扱わない（同 FAQ）。
- `external_script` の実行規則（`specs/verification-tasks.md` 3.1）。

## Consequences

- **ポジティブ**: 実績のあるツールと同じ境界条件の結果となり、ユーザーが git-filter-repo の知識で挙動を予測できる。秘密情報除去の用途で、旧オブジェクトが残らないことを完了時に検証できる。
- **ネガティブ**: 縮退マージの剪定は設計書初版の「マージは自動ドロップしない」に例外を設けるため、Dry-Run と完了サマリで非マージ化を明示する必要がある。3-way合成に `git merge-tree --write-tree` を使うため、必須 git バージョンが 2.38 以上となる。
