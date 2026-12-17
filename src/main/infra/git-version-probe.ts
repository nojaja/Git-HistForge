import { spawn } from 'node:child_process';
import type { GitVersionProbeResult } from '../domain/git-version';
import { buildGitEnv } from './git-env';

/**
 * 1. 処理名: Git バージョンプローブオプション
 * 2. 処理概要: `probeGitVersion` の実行対象・引数・タイムアウトを指定する設定インターフェース。
 * 3. 実装理由: テスト時に実行バイナリや引数を差し替え可能にするため。
 */
export interface ProbeGitVersionOptions {
  /** 実行ファイル（既定: PATH 上の `git`）。 */
  gitExecutable?: string;
  /** 引数（既定: `['--version']`）。テスト用に差し替え可能。 */
  args?: readonly string[];
  timeoutMs?: number;
}

/**
 * 1. 処理名: Git バージョンプローブ実行
 * 2. 処理概要: `git --version` をシェルを介さず引数配列で実行し、標準出力またはエラー種別を返す。
 * 3. 実装理由: シェルインジェクションを防ぎ、未導入（ENOENT）やタイムアウトを明確に区別するため（Phase 1 で GitCli アダプタへ統合予定）。
 * @param options 実行オプション（実行ファイル・引数・タイムアウト）
 * @returns プローブ実行結果を解決する Promise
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
