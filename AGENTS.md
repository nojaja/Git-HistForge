# AGENTS.md

## Project Overview

**Git-HistForge** は、Gitリポジトリの過去履歴を非破壊で整理・文字列置換・不要ファイル削除し、変更コミット単位で `build` / `test` 検証および外部エディタによる手動修正リトライを行える Electron + Vue 3 + TypeScript 製デスクトップGUIアプリである。

## Commands

```bash
npm install          # 依存パッケージのインストール
npm run dev          # Electron + Vite 開発起動
npm run typecheck    # TypeScript 型チェック（main / preload / renderer）
npm run lint         # Linter 実行
npm test             # ユニット・統合テスト実行（Vitest）
npm run build        # ビルドおよび electron-builder パッケージ生成
```

## Critical Constraints

1. **元リポジトリ非破壊 & `origin` 未設定**: 出力リポジトリに対して `git push` や `origin` 自動設定を実装してはならない。最終確認と `force push` は常にユーザー手動とする。
2. **認証情報の非保持**: パスワード・PAT・秘密鍵をアプリ内で保存・入力受付しない。OS/Git既存の認証機構に委譲する。
3. **`git` CLI ベース実行**: Gitリポジトリ操作はローカル導入済みの `git` コマンド実行で行う（ネイティブGitライブラリへ置換しない）。
4. **エディタ・マージUI非内包**: アプリ内にコードエディタや3-wayマージエディタを実装しない。手動修正とコンフリクト解消は外部エディタへ委譲する。
5. **Windows優先＋Linux机上互換**: パス結合・改行コード・子プロセス強制終了はクロスプラットフォームを意識し、OS依存処理は抽象化する（動作確認対象はWindows）。
6. **`docs/artifacts/` の参照**: `docs/artifacts/` は `.gitignore` 対象であり自動検索から除外されるため、不具合調査・修正作業時は明示パスで参照すること。

## Documentation Entry Point

実装・設計変更の前に必ず [`docs/INDEX.md`](docs/INDEX.md) を確認し、該当する正本ドキュメントを参照すること。