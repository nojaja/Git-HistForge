import { compareSemVer } from '@shared/semver';
import type { GitEnvironment, SemVer } from '@shared/types';

export { compareSemVer, formatSemVer } from '@shared/semver';

/** 必須 git バージョン（`git merge-tree --write-tree` のため。docs/architecture.md 第7節）。 */
export const MIN_GIT_VERSION: SemVer = Object.freeze({ major: 2, minor: 38, patch: 0 });

/** `git --version` を実行した結果。 */
export type GitVersionProbeResult =
  { kind: 'output'; stdout: string } | { kind: 'not_found' } | { kind: 'failed'; message: string };

const GIT_VERSION_PATTERN = /^git version (\d+)\.(\d+)(?:\.(\d+))?/;

/**
 * 1. 処理名: Git バージョン出力解析
 * 2. 処理概要: `git --version` の標準出力から SemVer 構造体を抽出する（解析不能時は null）。
 * 3. 実装理由: Git for Windows や Apple Git など環境固有の接尾辞を無視して同一基準で判定するため。
 * @param output `git --version` の標準出力文字列
 * @returns 抽出した SemVer、または解析不能時は null
 */
export function parseGitVersion(output: string): SemVer | null {
  const match = GIT_VERSION_PATTERN.exec(output.trim());
  if (!match) return null;
  const [, major, minor, patch] = match;
  return { major: Number(major), minor: Number(minor), patch: Number(patch ?? 0) };
}

/**
 * 1. 処理名: 対応 Git バージョン判定
 * 2. 処理概要: 検出した Git バージョンが必須要件バージョン以上かを判定する。
 * 3. 実装理由: 必須機能（`git merge-tree --write-tree` 等）が動作可能な環境か事前に検証するため。
 * @param version 検出した Git の SemVer
 * @param required 必須要件バージョン（既定: MIN_GIT_VERSION）
 * @returns 要件を満たす場合 true
 */
export function isSupportedGitVersion(version: SemVer, required: SemVer = MIN_GIT_VERSION): boolean {
  return compareSemVer(version, required) >= 0;
}

/**
 * 1. 処理名: Git プローブ結果評価
 * 2. 処理概要: `git --version` の生プローブ結果を状態付きの GitEnvironment へ変換する。
 * 3. 実装理由: 実行失敗・未導入・非対応バージョンを統一されたドメイン型として上位層へ伝えるため。
 * @param probe `git --version` の実行プローブ結果
 * @param required 必須要件バージョン（既定: MIN_GIT_VERSION）
 * @returns 評価済みの GitEnvironment 状態オブジェクト
 */
export function evaluateGitProbe(probe: GitVersionProbeResult, required: SemVer = MIN_GIT_VERSION): GitEnvironment {
  switch (probe.kind) {
    case 'not_found':
      return { status: 'not_found', required };
    case 'failed':
      return { status: 'error', message: probe.message, required };
    case 'output': {
      const raw = probe.stdout.trim();
      const version = parseGitVersion(raw);
      if (!version) {
        return { status: 'error', message: `git のバージョン出力を解析できません: ${raw}`, required };
      }
      return isSupportedGitVersion(version, required)
        ? { status: 'ok', version, raw, required }
        : { status: 'unsupported', version, raw, required };
    }
  }
}
