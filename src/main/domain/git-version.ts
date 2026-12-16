import type { GitEnvironment, SemVer } from '@shared/types';
import { compareSemVer } from '@shared/semver';

export { compareSemVer, formatSemVer } from '@shared/semver';

/** 必須 git バージョン（`git merge-tree --write-tree` のため。docs/architecture.md 第7節）。 */
export const MIN_GIT_VERSION: SemVer = Object.freeze({ major: 2, minor: 38, patch: 0 });

/** `git --version` を実行した結果。 */
export type GitVersionProbeResult =
  | { kind: 'output'; stdout: string }
  | { kind: 'not_found' }
  | { kind: 'failed'; message: string };

const GIT_VERSION_PATTERN = /^git version (\d+)\.(\d+)(?:\.(\d+))?/;

/** `git --version` の出力からバージョンを取り出す。解析できなければ null。 */
export function parseGitVersion(output: string): SemVer | null {
  const match = GIT_VERSION_PATTERN.exec(output.trim());
  if (!match) return null;
  const [, major, minor, patch] = match;
  return { major: Number(major), minor: Number(minor), patch: Number(patch ?? 0) };
}

export function isSupportedGitVersion(version: SemVer, required: SemVer = MIN_GIT_VERSION): boolean {
  return compareSemVer(version, required) >= 0;
}

/** プローブ結果を GitEnvironment へ評価する。 */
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
