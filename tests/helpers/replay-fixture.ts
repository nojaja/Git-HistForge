import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RewriteRecipe, VerificationConfig, VerificationTask } from '@shared/types';
import { GitCli } from '../../src/main/infra/git-cli';
import { createProcessTreeKiller } from '../../src/main/infra/process-tree-killer';
import { PlanService } from '../../src/main/services/plan-service';
import { ReplayService } from '../../src/main/services/replay-service';
import type { OpenedWorkspace } from '../../src/main/services/workspace-service';
import { createTestRepo, type TestRepo } from './git-repo';
import { createTempDir } from './temp-dir';
import { createWorkspaceService } from './workspace-fixture';

/** テストで使う node 実行ファイル（引用符付き）。 */
export const NODE = `"${process.execPath}"`;

/** リプレイの結合テスト用の環境。 */
export interface ReplayFixture {
  source: TestRepo;
  git: GitCli;
  workspace: OpenedWorkspace;
  service: ReplayService;
  /** 出力リポジトリで git を実行する。 */
  out(args: readonly string[]): Promise<string>;
  /** 出力リポジトリの作業ツリーへファイルを書き込む。 */
  writeOutput(path: string, content: string): Promise<void>;
  saveRecipe(patch: Partial<RewriteRecipe>): Promise<void>;
  setVerification(patch: Partial<VerificationConfig>): Promise<void>;
  /** アプリの再起動を模して、ワークスペースを開き直す。 */
  reopen(): Promise<void>;
  cleanup(): Promise<void>;
}

/**
 * テスト用の検証タスク（リポジトリ内コマンド）。
 * @param id タスク ID
 * @param command コマンド行
 * @returns 検証タスク
 */
export function inRepoTask(id: string, command: string): VerificationTask {
  return { id, name: id, enabled: true, sourceType: 'in_repo', command, workingSubDir: '.', env: {}, timeoutSec: 60 };
}

/**
 * ファイルに禁止語が含まれていれば失敗する node コマンド。
 * @param file 検査するファイル
 * @param word 禁止語
 * @returns コマンド行
 */
export function failIfContains(file: string, word: string): string {
  return `${NODE} -e "process.exit(require('fs').readFileSync('${file}','utf8').includes('${word}')?1:0)"`;
}

/**
 * リプレイの結合テスト用の環境を作る。
 * @param build 入力リポジトリの履歴を作る関数
 * @returns テスト環境
 */
export async function createReplayFixture(build: (repo: TestRepo) => Promise<void>): Promise<ReplayFixture> {
  const temp = await createTempDir('histforge-replay-');
  const source = await createTestRepo();
  await build(source);
  const git = new GitCli();
  const workspaces = createWorkspaceService(temp.path).service;
  let tick = 0;
  const createService = (workspace: OpenedWorkspace): ReplayService =>
    new ReplayService({
      git,
      workspace,
      killer: createProcessTreeKiller(),
      platform: process.platform,
      now: () => new Date(Date.UTC(2026, 1, 1, 0, 0, tick++)),
      newId: () => `run-${tick++}`,
    });
  const fixture = {
    source,
    git,
    workspace: await workspaces.create({ sourceUri: source.path, parentDir: temp.path, workspaceName: 'ws' }),
  } as ReplayFixture;
  fixture.service = createService(fixture.workspace);
  fixture.out = async (args) => (await git.runText(args, { cwd: fixture.workspace.layout.outputRepo })).trimEnd();
  fixture.writeOutput = (path, content) =>
    writeFile(join(fixture.workspace.layout.outputRepo, ...path.split('/')), content);
  fixture.saveRecipe = async (patch) => {
    const plan = new PlanService({ git, workspace: fixture.workspace });
    const { recipe } = fixture.workspace.store.current;
    await plan.saveRecipe({ ...recipe, ...patch }, recipe.revision);
  };
  fixture.setVerification = async (patch) => {
    await fixture.workspace.store.update((session) => ({
      ...session,
      verification: { ...session.verification, ...patch },
    }));
  };
  fixture.reopen = async () => {
    await fixture.service.dispose();
    fixture.workspace = await workspaces.open(fixture.workspace.layout.root);
    fixture.service = createService(fixture.workspace);
  };
  fixture.cleanup = async () => {
    await fixture.service.dispose();
    await source.cleanup();
    await temp.cleanup();
  };
  return fixture;
}
