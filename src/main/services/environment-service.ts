import type { GitEnvironment } from '@shared/types';
import { evaluateGitProbe, type GitVersionProbeResult } from '../domain/git-version';

export interface EnvironmentService {
  getGitEnvironment(): Promise<GitEnvironment>;
}

export interface EnvironmentServiceDeps {
  probeGitVersion: () => Promise<GitVersionProbeResult>;
}

/** 実行環境（git CLI）の検出。呼び出しのたびに再検出する。 */
export function createEnvironmentService(deps: EnvironmentServiceDeps): EnvironmentService {
  return {
    async getGitEnvironment() {
      return evaluateGitProbe(await deps.probeGitVersion());
    },
  };
}
