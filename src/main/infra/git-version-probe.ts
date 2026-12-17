import type { GitVersionProbeResult } from '../domain/git-version';
import { buildGitEnv } from './git-env';
import { runProcess } from './process-runner';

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
 * 3. 実装理由: 未導入（ENOENT）・タイムアウト・非ゼロ終了を区別して環境チェックへ伝えるため。
 *    GitCli と異なり実行ファイルの検査が目的のため、共通の `-c` 設定は付けない。
 * @param options 実行オプション（実行ファイル・引数・タイムアウト）
 * @returns プローブ実行結果を解決する Promise
 */
export async function probeGitVersion(options: ProbeGitVersionOptions = {}): Promise<GitVersionProbeResult> {
  const { gitExecutable = 'git', args = ['--version'], timeoutMs = 10_000 } = options;
  const result = await runProcess(gitExecutable, args, { env: buildGitEnv(), timeoutMs });
  if (result.kind === 'spawn_error') {
    return result.code === 'ENOENT' ? { kind: 'not_found' } : { kind: 'failed', message: result.message };
  }
  if (result.timedOut) {
    return { kind: 'failed', message: `git --version が ${timeoutMs}ms 以内に終了しませんでした` };
  }
  if (result.exitCode === 0) {
    return { kind: 'output', stdout: result.stdout.toString('utf8') };
  }
  const detail = result.stderr.toString('utf8').trim();
  return { kind: 'failed', message: `exit code ${result.exitCode ?? 'null'}${detail ? `: ${detail}` : ''}` };
}
