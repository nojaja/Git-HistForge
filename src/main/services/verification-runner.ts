import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { ShellKind, VerificationConfig, VerificationTask } from '@shared/types';
import {
  buildVerificationEnv,
  defaultShell,
  resolveTaskCommand,
  type VerificationEnvInput,
} from '../domain/verification-run';
import type { WorkspaceLayout } from '../domain/workspace-layout';
import type { ExecutionLogger } from '../infra/execution-logger';
import type { ProcessTreeKiller } from '../infra/process-tree-killer';
import { runTask } from '../infra/task-runner';

/** 成功後クリーンアップを検証失敗として報告するときのタスク ID。 */
export const POST_SUCCESS_CLEANUP_TASK_ID = 'post-success-cleanup';

/** 検証の実行結果。 */
export type VerificationOutcome =
  | { kind: 'passed' }
  | {
      kind: 'failed';
      taskId: string;
      taskName: string;
      exitCode: number | null;
      timedOut: boolean;
      killedByUser: boolean;
    };

/** VerificationRunner の依存。 */
export interface VerificationRunnerDeps {
  layout: WorkspaceLayout;
  logger: ExecutionLogger;
  killer: ProcessTreeKiller;
  platform: NodeJS.Platform;
  newId: () => string;
}

/** 1つのコマンドの実行指定。 */
interface CommandSpec {
  taskId: string;
  taskName: string;
  command: string;
  shell: ShellKind;
  cwd: string;
  env: Record<string, string>;
  timeoutSec: number;
}

/**
 * 1. 処理名: 外部スクリプトの存在確認
 * 2. 処理概要: 有効な外部スクリプトタスクのうち、解決後のスクリプトファイルが存在しないものを返す。
 * 3. 実装理由: リプレイ開始前と各実行直前に、存在しないスクリプトをエラーとして検知するため
 *    （docs/specs/verification-tasks.md 3.1）。
 * @param tasks 検証タスク
 * @param scriptDir `<workspace>/script/` の絶対パス
 * @returns 見つからないスクリプトのパス
 */
export async function findMissingScripts(tasks: readonly VerificationTask[], scriptDir: string): Promise<string[]> {
  const missing: string[] = [];
  for (const task of tasks.filter((item) => item.enabled)) {
    const { scriptPath } = resolveTaskCommand(task, scriptDir);
    if (scriptPath !== null && !(await isFile(scriptPath))) missing.push(scriptPath);
  }
  return missing;
}

/**
 * 1. 処理名: ファイルの存在確認
 * 2. 処理概要: パスが通常のファイルとして存在するかを返す。
 * 3. 実装理由: 外部スクリプトの存在確認で、ディレクトリを誤ってスクリプトとみなさないため。
 * @param path 絶対パス
 * @returns ファイルなら true
 */
async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/**
 * 1. 処理名: 検証タスクの実行器
 * 2. 処理概要: 1コミット分の検証タスクを登録順に実行し、最初の失敗で中断する。すべて成功したら
 *    成功後クリーンアップコマンドを実行する。各実行の開始・出力・終了を実行ログへ記録する。
 * 3. 実装理由: 検証タスクの実行規則（docs/specs/verification-tasks.md 第3〜5節）をリプレイ制御から切り離すため。
 */
export class VerificationRunner {
  /**
   * 1. 処理名: 実行器の生成
   * 2. 処理概要: ワークスペースのパス・実行ログ・プロセスツリーの終了処理を受け取る。
   * 3. 実装理由: テストで実行環境を差し替えられるようにするため。
   * @param deps 依存
   */
  constructor(private readonly deps: VerificationRunnerDeps) {}

  /**
   * 1. 処理名: 1コミット分の検証
   * 2. 処理概要: 有効なタスクを順に実行し、失敗・タイムアウト・中断があればその時点で結果を返す。
   * 3. 実装理由: いずれかのタスクが失敗した時点で即座に中断する規則（docs/specs/verification-tasks.md 第3節）のため。
   * @param config 検証設定
   * @param envInput HISTFORGE_* 環境変数の元になる情報
   * @param attempt 検証試行回数（1始まり）
   * @param signal ユーザーによる中断
   * @returns 検証結果
   */
  async run(
    config: VerificationConfig,
    envInput: VerificationEnvInput,
    attempt: number,
    signal: AbortSignal,
  ): Promise<VerificationOutcome> {
    const histforgeEnv = buildVerificationEnv(envInput);
    for (const task of config.tasks.filter((item) => item.enabled)) {
      const resolved = resolveTaskCommand(task, this.deps.layout.scriptDir);
      if (resolved.scriptPath !== null && !(await isFile(resolved.scriptPath))) {
        await this.deps.logger.append(
          { kind: 'app', level: 'error', message: `外部スクリプトが見つかりません: ${resolved.scriptPath}` },
          envInput.origSha,
        );
        return {
          kind: 'failed',
          taskId: task.id,
          taskName: task.name,
          exitCode: null,
          timedOut: false,
          killedByUser: false,
        };
      }
      const spec: CommandSpec = {
        taskId: task.id,
        taskName: task.name,
        command: resolved.command,
        shell: task.shell ?? defaultShell(this.deps.platform),
        cwd: join(this.deps.layout.outputRepo, task.workingSubDir),
        env: { ...task.env, ...histforgeEnv },
        timeoutSec: task.timeoutSec,
      };
      const outcome = await this.runCommand(spec, envInput.origSha, attempt, signal);
      if (outcome.kind === 'failed') return outcome;
    }
    return this.runCleanup(config, histforgeEnv, envInput.origSha, attempt, signal);
  }

  /**
   * 1. 処理名: 成功後クリーンアップの実行
   * 2. 処理概要: 設定されていれば、出力リポジトリのルートでクリーンアップコマンドを実行する。
   * 3. 実装理由: 全タスク成功後・作業ツリー清掃前に任意の後始末を行うため（docs/specs/verification-tasks.md 3.2）。
   * @param config 検証設定
   * @param env HISTFORGE_* 環境変数
   * @param origSha 元コミット
   * @param attempt 検証試行回数
   * @param signal ユーザーによる中断
   * @returns 検証結果
   */
  private runCleanup(
    config: VerificationConfig,
    env: Record<string, string>,
    origSha: string,
    attempt: number,
    signal: AbortSignal,
  ): Promise<VerificationOutcome> {
    const cleanup = config.postSuccessCleanup;
    if (!cleanup) return Promise.resolve({ kind: 'passed' });
    const spec: CommandSpec = {
      taskId: POST_SUCCESS_CLEANUP_TASK_ID,
      taskName: '成功後クリーンアップ',
      command: cleanup.command,
      shell: cleanup.shell ?? defaultShell(this.deps.platform),
      cwd: this.deps.layout.outputRepo,
      env,
      timeoutSec: 0,
    };
    return this.runCommand(spec, origSha, attempt, signal);
  }

  /**
   * 1. 処理名: コマンドの実行と記録
   * 2. 処理概要: コマンドを実行し、開始（環境変数はキー名のみ）・出力・終了を実行ログへ記録する。
   * 3. 実装理由: 秘密情報を含み得る環境変数の値をログへ残さずに、実行の経過を追えるようにするため。
   * @param spec 実行指定
   * @param origSha 元コミット
   * @param attempt 検証試行回数
   * @param signal ユーザーによる中断
   * @returns 検証結果
   */
  private async runCommand(
    spec: CommandSpec,
    origSha: string,
    attempt: number,
    signal: AbortSignal,
  ): Promise<VerificationOutcome> {
    const { logger } = this.deps;
    const runId = this.deps.newId();
    await logger.append(
      {
        kind: 'task_start',
        runId,
        taskId: spec.taskId,
        taskName: spec.taskName,
        attempt,
        command: spec.command,
        cwd: spec.cwd,
        shell: spec.shell,
        envKeys: Object.keys(spec.env).sort(),
      },
      origSha,
    );
    const outputs: Promise<void>[] = [];
    const result = await runTask(
      {
        shell: spec.shell,
        command: spec.command,
        cwd: spec.cwd,
        env: { ...process.env, ...spec.env },
        timeoutMs: spec.timeoutSec > 0 ? spec.timeoutSec * 1000 : null,
        signal,
        onOutput: (stream, text) => outputs.push(logger.append({ kind: 'output', runId, stream, text }, origSha)),
      },
      this.deps.killer,
      this.deps.platform,
    );
    await Promise.all(outputs);
    if (result.spawnError !== null) {
      await logger.append({ kind: 'app', level: 'error', message: `起動できません: ${result.spawnError}` }, origSha);
    }
    const { exitCode, signal: exitSignal, timedOut, killedByUser, durationMs } = result;
    await logger.append(
      { kind: 'run_end', runId, exitCode, signal: exitSignal, timedOut, killedByUser, durationMs },
      origSha,
    );
    if (exitCode === 0 && !timedOut && !killedByUser) return { kind: 'passed' };
    return { kind: 'failed', taskId: spec.taskId, taskName: spec.taskName, exitCode, timedOut, killedByUser };
  }
}
