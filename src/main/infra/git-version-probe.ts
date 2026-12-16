import { spawn } from 'node:child_process';
import type { GitVersionProbeResult } from '../domain/git-version';
import { buildGitEnv } from './git-env';

export interface ProbeGitVersionOptions {
  /** 実行ファイル（既定: PATH 上の `git`）。 */
  gitExecutable?: string;
  /** 引数（既定: `['--version']`）。テスト用に差し替え可能。 */
  args?: readonly string[];
  timeoutMs?: number;
}

/**
 * `git --version` を引数配列で実行する（シェルを介さない）。
 * Phase 1 で GitCli アダプタへ統合する。
 */
export function probeGitVersion(options: ProbeGitVersionOptions = {}): Promise<GitVersionProbeResult> {
  const { gitExecutable = 'git', args = ['--version'], timeoutMs = 10_000 } = options;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: GitVersionProbeResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const child = spawn(gitExecutable, [...args], {
      env: buildGitEnv(),
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));

    const timer = setTimeout(() => {
      child.kill();
      finish({ kind: 'failed', message: `git --version が ${timeoutMs}ms 以内に終了しませんでした` });
    }, timeoutMs);

    child.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') {
        finish({ kind: 'not_found' });
      } else {
        finish({ kind: 'failed', message: err.message });
      }
    });

    child.on('close', (code) => {
      if (code === 0) {
        finish({ kind: 'output', stdout: Buffer.concat(stdout).toString('utf8') });
      } else {
        const detail = Buffer.concat(stderr).toString('utf8').trim();
        finish({ kind: 'failed', message: `exit code ${code ?? 'null'}${detail ? `: ${detail}` : ''}` });
      }
    });
  });
}
