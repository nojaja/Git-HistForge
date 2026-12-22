import type { PlannedCommit, VerificationConfig } from '@shared/types';
import { parseCommit } from '../domain/commit-object';
import { isVerificationTarget } from '../domain/replay-planner';
import { CatFileBatch } from '../infra/cat-file-batch';
import type { GitCli } from '../infra/git-cli';
import { type PreparedIntegration, publishHistoryIntegration } from '../infra/history-integration';
import { OutputRepo } from '../infra/output-repo';
import { VerificationRunner, type VerificationRunnerDeps } from './verification-runner';

/** 統合コミットの検証に必要な入力。 */
interface VerificationInput {
  git: GitCli;
  deps: VerificationRunnerDeps;
  prepared: string;
  workRepoDir: string;
  branch: string;
  preview: PreparedIntegration;
  retainedAdded?: boolean;
  config: VerificationConfig;
  signal: AbortSignal;
}

/**
 * 1. 処理名: 統合の検証対象の構築
 * 2. 処理概要: 出力 ID と元の入力 ID を対応付け、B のルール変更も検証候補に加える。
 * 3. 実装理由: 保持した前半と取り込んだ後半の両方に検証設定を適用するため。
 * @param preview 統合結果
 * @param retainedAdded B を土台にするか
 * @returns コミットと検証情報
 */
function verificationCommits(preview: PreparedIntegration, retainedAdded?: boolean) {
  const added = preview.addedPlan?.commits ?? [];
  const originals = new Map(added.map((commit) => [commit.newSha, commit]));
  const retained = retainedAdded
    ? added.flatMap((commit) => (commit.newSha ? [{ ...commit, to: commit.newSha }] : []))
    : [];
  const stitched = preview.commits.map((commit, index) => {
    const original = retainedAdded ? undefined : originals.get(commit.from);
    const origSha = original?.origSha ?? commit.from;
    const outcome: PlannedCommit['outcome'] = origSha === commit.to ? 'reused' : 'rewritten';
    return {
      to: commit.to,
      origSha,
      outcome,
      direct: Boolean(original?.direct) || (index === 0 && preview.changes.length > 0),
    };
  });
  return [...retained, ...stitched];
}

/**
 * 1. 処理名: 統合コミットの検証
 * 2. 処理概要: 検証対象の統合コミットを専用リポジトリに展開して既存タスクを実行する。
 * 3. 実装理由: 検証が作業ツリーを書き換えても、公開する断面に影響させないため。
 * @param input 検証の環境と対象
 */
export async function verifyIntegration(input: VerificationInput): Promise<void> {
  const { git, deps, prepared, workRepoDir, branch, preview, signal, config } = input;
  const commits = verificationCommits(preview, input.retainedAdded);
  const targets = commits
    .map((commit, index) => ({ commit, index }))
    .filter(({ commit }) => isVerificationTarget(commit, config));
  if (targets.length === 0) return;
  await publishHistoryIntegration(git, prepared, workRepoDir, branch, signal, preview.branches);
  const repo = new OutputRepo(git, workRepoDir);
  const verifier = new VerificationRunner({ ...deps, layout: { ...deps.layout, outputRepo: workRepoDir } });
  const reader = CatFileBatch.start(git, prepared, signal);
  try {
    for (const { commit, index } of targets) {
      signal.throwIfAborted();
      await repo.checkoutDetached(commit.to);
      await repo.clean(config.cleanMode);
      const original = await reader.read(commit.origSha);
      if (original?.type !== 'commit') throw new Error(`検証対象のコミットを読み込めません (${commit.origSha})`);
      const parsed = parseCommit(original.content);
      const result = await verifier.run(
        config,
        {
          workspaceDir: deps.layout.root,
          workRepoDir,
          scriptDir: deps.layout.scriptDir,
          origSha: commit.origSha,
          newSha: commit.to,
          origCommitDate: parsed.committer.date,
          origAuthorName: parsed.author.name,
          origAuthorEmail: parsed.author.email,
          replayIndex: index + 1,
          replayTotal: commits.length,
        },
        1,
        signal,
      );
      signal.throwIfAborted();
      if (result.kind === 'failed') throw new Error(`統合の検証に失敗しました (${commit.origSha}, ${result.taskName})`);
    }
  } finally {
    await reader.close();
  }
}
