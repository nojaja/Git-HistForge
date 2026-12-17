import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type {
  CompletionSummary,
  CurrentCommitContext,
  ExecutionLogRecord,
  PauseInfo,
  WorktreeChange,
} from '@shared/types';
import { z } from 'zod';
import { McpToolError } from '../errors';
import { limitSchema, sharedObject } from '../schemas';
import { PAUSED_STATES, requireView } from '../session-summary';
import { registerTool, type ToolContext } from '../tool-registry';

/** 失敗したタスクの出力として返す行数。 */
export const FAILED_TASK_LOG_LINES = 100;

/** 実行ログの種類。 */
const LOG_KINDS = ['state', 'git_start', 'task_start', 'output', 'run_end', 'mcp_call', 'app'] as const;

/**
 * 1. 処理名: 失敗したタスクの出力
 * 2. 処理概要: 指定したタスクの最後の実行の標準出力・標準エラーを、末尾から指定行数だけ返す。
 * 3. 実装理由: 一時停止の原因をクライアントが判断できるようにするため（docs/specs/mcp-interface.md 4.5 pause_get_details）。
 * @param records 実行ログ
 * @param taskId タスク ID
 * @returns 出力の末尾
 */
export function failedTaskOutput(records: readonly ExecutionLogRecord[], taskId: string): string[] {
  const start = records.findLast((record) => record.kind === 'task_start' && record.taskId === taskId);
  if (start?.kind !== 'task_start') return [];
  const lines = records
    .filter((record) => record.kind === 'output' && record.runId === start.runId)
    .flatMap((record) => (record.kind === 'output' ? record.text.split(/\r?\n/) : []))
    .filter((line) => line !== '');
  return lines.slice(-FAILED_TASK_LOG_LINES);
}

/**
 * 1. 処理名: 実行ログの範囲
 * 2. 処理概要: 種類で絞り込み、afterSeq の指定があればその後から limit 件、なければ末尾の limit 件を返す。
 * 3. 実装理由: 続きを連番で取り直せるようにしつつ、最初の呼び出しで直近のログを得られるようにするため。
 * @param records 実行ログ
 * @param afterSeq この連番より後だけを返す
 * @param limit 最大件数
 * @param kinds 種類（省略時はすべて）
 * @returns 範囲のログ
 */
export function selectLogs(
  records: readonly ExecutionLogRecord[],
  afterSeq: number | undefined,
  limit: number,
  kinds: readonly string[] | undefined,
): ExecutionLogRecord[] {
  const matched = records.filter(
    (record) => (afterSeq === undefined || record.seq > afterSeq) && (!kinds || kinds.includes(record.kind)),
  );
  return afterSeq === undefined ? matched.slice(-limit) : matched.slice(0, limit);
}

/**
 * 1. 処理名: 状態参照のツールの登録
 * 2. 処理概要: pause_get_details・log_get・completion_get_summary を登録する。
 * 3. 実装理由: docs/specs/mcp-interface.md 4.5・4.7 の参照系ツールを提供するため。
 * @param server MCP サーバー
 * @param context ツールの文脈
 */
export function registerStatusTools(server: McpServer, context: ToolContext): void {
  const { controller } = context;
  registerTool(server, context, {
    name: 'pause_get_details',
    title: '一時停止の詳細',
    description:
      '一時停止中の停止理由・対象コミット・作業ツリー（出力リポジトリ）の絶対パス・コンフリクトファイル・変更ファイル一覧・' +
      '失敗したタスクの出力の末尾を返す。作業ツリーを直接編集してから replay_resume / replay_retry_verification を呼ぶ。',
    input: {},
    output: {
      state: z.string(),
      pause: sharedObject<PauseInfo>(),
      currentCommit: sharedObject<CurrentCommitContext>().nullable(),
      workingTree: z.string(),
      conflictFiles: z.array(z.string()),
      collisions: z.array(z.object({ path: z.string(), sources: z.array(z.string()) })),
      changedFiles: z.array(sharedObject<WorktreeChange>()),
      failedTaskLog: z.array(z.string()),
    },
    kind: 'read',
    states: PAUSED_STATES,
    handler: async () => {
      const view = requireView(controller);
      const { state, replay } = view.session;
      const pause = replay?.pause;
      if (!PAUSED_STATES.includes(state) || !pause)
        throw new McpToolError('INVALID_STATE', `状態 ${state} は一時停止中ではありません`);
      const [changedFiles, records] = await Promise.all([controller.worktreeChanges(), controller.readAllLogs()]);
      return {
        state,
        pause,
        currentCommit: replay.current,
        workingTree: view.paths.outputRepo,
        conflictFiles: pause.reason === 'conflict' ? pause.files : [],
        collisions: pause.reason === 'conflict' ? pause.collisions : [],
        changedFiles,
        failedTaskLog: pause.reason === 'verify_failed' ? failedTaskOutput(records, pause.taskId) : [],
      };
    },
  });
  registerTool(server, context, {
    name: 'log_get',
    title: '実行ログの取得',
    description:
      '実行ログ（execution-log.jsonl）を返す。afterSeq を指定するとその連番より後を古い順に limit 件、省略すると末尾の limit 件を返す。' +
      'types で種類を絞り込める。',
    input: {
      afterSeq: z.number().int().optional(),
      limit: limitSchema(1000, 200),
      types: z.array(z.enum(LOG_KINDS)).optional(),
    },
    output: { records: z.array(sharedObject<ExecutionLogRecord>()), lastSeq: z.number().nullable() },
    kind: 'read',
    handler: async (args) => {
      const all = await controller.readAllLogs();
      const records = selectLogs(all, args.afterSeq, args.limit, args.types);
      return { records, lastSeq: all.at(-1)?.seq ?? null };
    },
  });
  registerTool(server, context, {
    name: 'completion_get_summary',
    title: '完了サマリ',
    description:
      '完了サマリ（書き換え前後のコミット数・ドロップ・統合・手動修正・参照の対応・remote 未設定と旧オブジェクト除去の確認結果）と、' +
      '出力リポジトリのパス、手動で確認・push するためのコマンド例を返す。push は本アプリでは行わない。',
    input: {},
    output: {
      summary: sharedObject<CompletionSummary>(),
      outputRepoPath: z.string(),
      commands: z.array(z.string()),
    },
    kind: 'read',
    states: ['COMPLETED'],
    handler: async () => {
      const view = requireView(controller);
      const result = view.session.result;
      if (view.session.state !== 'COMPLETED' || !result)
        throw new McpToolError('INVALID_STATE', `状態 ${view.session.state} では完了サマリがありません`);
      return {
        summary: result,
        outputRepoPath: view.paths.outputRepo,
        commands: [
          'git log --graph --all --decorate',
          `git remote add origin ${view.session.source.uri}`,
          'git push --force --all',
          'git push --force --tags',
        ],
      };
    },
  });
}
