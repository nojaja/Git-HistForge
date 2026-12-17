import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { GitEnvironment } from '@shared/types';
import { GitCli } from '../../src/main/infra/git-cli';
import { RecentWorkspaces } from '../../src/main/infra/recent-workspaces';
import { WorkspaceService } from '../../src/main/services/workspace-service';

/** 利用可能な git 環境（テスト用）。 */
export const GIT_OK: GitEnvironment = {
  status: 'ok',
  version: { major: 2, minor: 45, patch: 0 },
  raw: 'git version 2.45.0',
  required: { major: 2, minor: 38, patch: 0 },
};

/**
 * テスト用の WorkspaceService を作る。時刻と ID は決定論的に進める。
 * @param userData 最近のワークスペース一覧の保存先ディレクトリ
 * @param environment 返す git 環境
 * @returns サービスと最近のワークスペース一覧
 */
export function createWorkspaceService(
  userData: string,
  environment: GitEnvironment = GIT_OK,
): { service: WorkspaceService; recent: RecentWorkspaces } {
  let tick = 0;
  const recent = new RecentWorkspaces(join(userData, 'recent-workspaces.json'));
  const service = new WorkspaceService({
    git: new GitCli(),
    getGitEnvironment: async () => environment,
    recent,
    appVersion: '0.0.0-test',
    now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)),
    newId: () => `id-${tick++}`,
  });
  return { service, recent };
}

/**
 * ディレクトリ配下の全ファイルの内容ハッシュを取る（非破壊の確認用）。
 * @param root 対象ディレクトリ
 * @returns 相対パス → 内容の SHA-1
 */
export async function snapshotTree(root: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = join(entry.parentPath, entry.name);
    result[full.slice(root.length)] = createHash('sha1')
      .update(await readFile(full))
      .digest('hex');
  }
  return result;
}
