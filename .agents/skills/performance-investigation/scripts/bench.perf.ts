/**
 * 性能計測ベンチ（Electron 非依存で services 層を直接駆動する）。
 * vitest.perf.config.ts 経由で実行し、環境変数で対象を指定する。
 *
 * - PERF_SOURCE  (必須) 入力リポジトリのパス（gen-fixture-repo.mjs の出力など）
 * - PERF_OUT     結果 JSON の出力先（既定: <cwd>/.cache/perf/result.json）
 * - PERF_RECIPE  レシピ差分 JSON ファイル（既定: TOKEN 置換 + secrets/** 削除）
 * - PERF_PHASES  計測するフェーズ（カンマ区切り。既定: workspace,dryRun,history,replay,finalize）
 * - PERF_CPU_PROF .cpuprofile の出力ディレクトリ（指定時のみ CPU プロファイルを取る）
 * - PERF_KEEP    1 なら一時ワークスペースを削除しない
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { Session } from 'node:inspector/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import type { RewriteRecipe } from '@shared/types';
import { it } from 'vitest';
import { GitCli, type GitRunOptions, type GitRunResult } from '../../../../src/main/infra/git-cli';
import { createProcessTreeKiller } from '../../../../src/main/infra/process-tree-killer';
import { RecentWorkspaces } from '../../../../src/main/infra/recent-workspaces';
import { HistoryService } from '../../../../src/main/services/history-service';
import { PlanService } from '../../../../src/main/services/plan-service';
import { ReplayService } from '../../../../src/main/services/replay-service';
import { type OpenedWorkspace, WorkspaceService } from '../../../../src/main/services/workspace-service';

type PhaseName = 'workspace' | 'dryRun' | 'history' | 'replay' | 'finalize';

/** git サブコマンドごとの集計。 */
interface GitStat {
  count: number;
  totalMs: number;
}

/** フェーズごとの計測結果。 */
interface PhaseResult {
  ms: number;
  gitSpawns: number;
  gitMs: number;
  persistentSpawns: number;
  bySubcommand: Record<string, GitStat>;
}

const ALL_PHASES: readonly PhaseName[] = ['workspace', 'dryRun', 'history', 'replay', 'finalize'];

const DEFAULT_RECIPE: Partial<RewriteRecipe> = {
  replaceRules: [
    {
      id: 'perf-token',
      enabled: true,
      pattern: 'TOKEN-',
      replacement: 'REDACTED-',
      isRegex: false,
      caseSensitive: true,
      targets: { fileContent: true, filePath: false, commitMessage: true, authorCommitter: false },
    },
  ],
  deleteRules: [{ id: 'perf-secrets', enabled: true, kind: 'glob', pattern: 'secrets/**' }],
};

/**
 * git の起動回数・所要時間を数える GitCli。
 */
class CountingGitCli extends GitCli {
  stats = new Map<string, GitStat>();
  persistentSpawns = 0;

  /**
   * 集計してから git を実行する。
   * @param args git の引数
   * @param options 実行オプション
   * @returns 実行結果
   */
  override async run(args: readonly string[], options: GitRunOptions): Promise<GitRunResult> {
    const started = performance.now();
    try {
      return await super.run(args, options);
    } finally {
      const key = args.find((a) => !a.startsWith('-')) ?? '(none)';
      const stat = this.stats.get(key) ?? { count: 0, totalMs: 0 };
      stat.count += 1;
      stat.totalMs += performance.now() - started;
      this.stats.set(key, stat);
    }
  }

  /**
   * 常駐プロセス起動を数える。
   * @param args git の引数
   * @param cwd 作業ディレクトリ
   * @returns 子プロセス
   */
  override spawnPersistent(args: readonly string[], cwd: string): ChildProcessWithoutNullStreams {
    this.persistentSpawns += 1;
    return super.spawnPersistent(args, cwd);
  }

  /** 集計をリセットする。 */
  reset(): void {
    this.stats = new Map();
    this.persistentSpawns = 0;
  }
}

/**
 * ヒープ・RSS の最大値を一定間隔で記録する。
 * @returns 停止して最大値を返す関数
 */
function samplePeakMemory(): () => { heapUsedMb: number; rssMb: number } {
  let heap = 0;
  let rss = 0;
  const sample = (): void => {
    const usage = process.memoryUsage();
    heap = Math.max(heap, usage.heapUsed);
    rss = Math.max(rss, usage.rss);
  };
  const timer = setInterval(sample, 50);
  return () => {
    clearInterval(timer);
    sample();
    return { heapUsedMb: Math.round(heap / 1048576), rssMb: Math.round(rss / 1048576) };
  };
}

/**
 * 1フェーズを計測する。
 * @param git 計数付き GitCli
 * @param body 計測対象
 * @returns 計測結果
 */
async function measure(git: CountingGitCli, body: () => Promise<unknown>): Promise<PhaseResult> {
  git.reset();
  const started = performance.now();
  await body();
  const ms = performance.now() - started;
  const bySubcommand = Object.fromEntries(
    [...git.stats.entries()]
      .sort((a, b) => b[1].totalMs - a[1].totalMs)
      .map(([k, v]) => [k, { count: v.count, totalMs: Math.round(v.totalMs) }]),
  );
  const values = [...git.stats.values()];
  return {
    ms: Math.round(ms),
    gitSpawns: values.reduce((sum, s) => sum + s.count, 0),
    gitMs: Math.round(values.reduce((sum, s) => sum + s.totalMs, 0)),
    persistentSpawns: git.persistentSpawns,
    bySubcommand,
  };
}

/**
 * 出力リポジトリの全参照の指紋（正しさ不変条件の比較用）。
 * @param git GitCli
 * @param repo 出力リポジトリ
 * @returns 参照一覧と SHA-256
 */
async function refFingerprint(git: GitCli, repo: string): Promise<{ refs: string[]; sha256: string }> {
  const text = await git.runText(['for-each-ref', '--format=%(objectname) %(refname)'], { cwd: repo });
  const refs = text.split('\n').filter((line) => line !== '');
  return { refs, sha256: createHash('sha256').update(refs.join('\n')).digest('hex') };
}

/**
 * レシピ差分を読む。
 * @returns レシピ差分
 */
async function loadRecipePatch(): Promise<Partial<RewriteRecipe>> {
  const file = process.env.PERF_RECIPE;
  return file ? (JSON.parse(await readFile(file, 'utf8')) as Partial<RewriteRecipe>) : DEFAULT_RECIPE;
}

/**
 * CPU プロファイラを開始する（PERF_CPU_PROF 指定時のみ）。
 * @param phase フェーズ名
 * @returns 停止して .cpuprofile を保存する関数
 */
async function startCpuProfile(phase: PhaseName): Promise<() => Promise<void>> {
  const dir = process.env.PERF_CPU_PROF;
  if (!dir) return async () => undefined;
  const session = new Session();
  session.connect();
  await session.post('Profiler.enable');
  await session.post('Profiler.start');
  return async () => {
    const { profile } = await session.post('Profiler.stop');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `${phase}.cpuprofile`), JSON.stringify(profile));
    session.disconnect();
  };
}

/**
 * 計測対象のサービス群を組み立てる。
 * @param git 計数付き GitCli
 * @param workspace 開いたワークスペース
 * @returns サービス群
 */
function createServices(git: CountingGitCli, workspace: OpenedWorkspace) {
  const plan = new PlanService({ git, workspace });
  const history = new HistoryService({ git, workspace, plan, predict: (recipe) => plan.dryRun(recipe) });
  const replay = new ReplayService({
    git,
    workspace,
    killer: createProcessTreeKiller(),
    platform: process.platform,
    now: () => new Date(),
    newId: () => `perf-${Date.now()}`,
  });
  return { plan, history, replay };
}

/**
 * 履歴ビューを開いて全行を範囲取得する（GUI の仮想スクロールを模して 200 行ずつ）。
 * @param history 履歴サービス
 */
async function readAllHistoryRows(history: HistoryService): Promise<void> {
  const info = await history.open({ source: 'plan', mode: 'aligned' });
  for (let start = 0; start < info.left.rowCount; start += 200) {
    await history.rows({ viewId: info.viewId, side: 'left', start, count: 200 });
  }
}

it('performance bench', async () => {
  const source = process.env.PERF_SOURCE;
  if (!source) throw new Error('PERF_SOURCE（入力リポジトリのパス）を指定してください');
  const phases = (process.env.PERF_PHASES?.split(',') ?? ALL_PHASES) as PhaseName[];
  const outFile = resolve(process.env.PERF_OUT ?? join(process.cwd(), '.cache', 'perf', 'result.json'));
  const temp = await mkdtemp(join(tmpdir(), 'histforge-perf-'));
  const git = new CountingGitCli();
  const results: Partial<Record<PhaseName, PhaseResult>> = {};
  const stopMemory = samplePeakMemory();
  const workspaces = new WorkspaceService({
    git,
    getGitEnvironment: async () => ({
      status: 'ok',
      version: { major: 2, minor: 45, patch: 0 },
      raw: 'perf',
      required: { major: 2, minor: 38, patch: 0 },
    }),
    recent: new RecentWorkspaces(join(temp, 'recent-workspaces.json')),
    appVersion: '0.0.0-perf',
    now: () => new Date(),
    newId: () => `perf-${Date.now()}`,
  });

  const run = async (phase: PhaseName, body: () => Promise<unknown>): Promise<void> => {
    if (!phases.includes(phase)) return;
    const stopProfile = await startCpuProfile(phase);
    results[phase] = await measure(git, body);
    await stopProfile();
  };

  let workspace: OpenedWorkspace | undefined;
  await run('workspace', async () => {
    workspace = await workspaces.create({ sourceUri: resolve(source), parentDir: temp, workspaceName: 'ws' });
  });
  workspace ??= await workspaces.create({ sourceUri: resolve(source), parentDir: temp, workspaceName: 'ws' });
  const services = createServices(git, workspace);
  const { recipe } = workspace.store.current;
  await services.plan.saveRecipe({ ...recipe, ...(await loadRecipePatch()) }, recipe.revision);

  try {
    await run('dryRun', () => services.plan.dryRun());
    await run('history', () => readAllHistoryRows(services.history));
    await run('replay', () => services.replay.start());
    await run('finalize', () => services.replay.finalize());
    const commitCount = (await git.runText(['rev-list', '--all', '--count'], { cwd: resolve(source) })).trim();
    const result = {
      measuredAt: new Date().toISOString(),
      source: resolve(source),
      sourceCommits: Number(commitCount),
      gitVersion: (await git.runText(['--version'], { cwd: temp })).trim(),
      platform: `${process.platform}-${process.arch} node ${process.version}`,
      finalState: workspace.store.current.state,
      phases: results,
      peakMemory: stopMemory(),
      fingerprint: await refFingerprint(git, workspace.layout.outputRepo),
    };
    await mkdir(dirname(outFile), { recursive: true });
    await writeFile(outFile, `${JSON.stringify(result, null, 2)}\n`);
    process.stdout.write(`[perf] 結果を書き出しました: ${outFile}\n`);
  } finally {
    await services.history.close();
    await services.replay.dispose();
    if (process.env.PERF_KEEP !== '1') await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
