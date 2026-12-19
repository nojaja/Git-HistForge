import { mkdtemp, rename, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { folderNameProblem, workspaceLayout } from '../domain/workspace-layout';
import type { GitCli } from '../infra/git-cli';
import { initOutputRepository } from '../infra/output-repo';
import type { OpenedWorkspace } from './workspace-service';

/**
 * 存在するファイル・ディレクトリを一時退避する。
 * @param from 移動元
 * @param to 退避先
 * @returns 退避した場合 true
 */
async function moveIfPresent(from: string, to: string): Promise<boolean> {
  try {
    await rename(from, to);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * 新しい出力を先に初期化し、元の出力と確定記録を退避してから切り替える。
 * セッションを保存できなかった場合は退避した内容を戻す。
 * @param git git CLI
 * @param workspace 対象のワークスペース
 */
export async function resetReplayOutput(git: GitCli, workspace: OpenedWorkspace): Promise<void> {
  const { layout, store } = workspace;
  const root = resolve(layout.root);
  const output = resolve(layout.outputRepo);
  const commitMap = resolve(layout.commitMap);
  if (
    dirname(output) !== root ||
    folderNameProblem(basename(output), true) ||
    commitMap !== join(root, 'commit-map.jsonl')
  ) {
    throw new Error('ワークスペース内の出力リポジトリと確定記録を確認できません');
  }
  const staging = await mkdtemp(join(root, '.histforge-reset-'));
  const next = workspaceLayout(staging, 'new-output');
  const oldOutput = join(staging, 'old-output');
  const oldMap = join(staging, 'old-commit-map.jsonl');
  const undo: Array<() => Promise<void>> = [];
  const removeStaging = () => rm(staging, { recursive: true, force: true });
  try {
    await initOutputRepository(git, next, store.current.source.defaultBranch ?? 'main');
    if (await moveIfPresent(output, oldOutput)) undo.push(() => rename(oldOutput, output));
    if (await moveIfPresent(commitMap, oldMap)) undo.push(() => rename(oldMap, commitMap));
    await rename(next.outputRepo, output);
    undo.push(() => rename(output, next.outputRepo));
    await store.transition('PLANNING', {
      context: { mirrorReady: true },
      patch: (session) => ({ ...session, replay: null, result: null, lastError: null }),
    });
  } catch (error) {
    if (store.current.state !== 'PLANNING') {
      for (const revert of undo.reverse()) await revert();
    }
    await removeStaging();
    throw error;
  }
  await removeStaging();
}
