import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { SessionState } from '@shared/types';
import { z } from 'zod';
import type { ReplayCommand } from '../../services/replay-commands';
import { McpToolError } from '../errors';
import { commitEditSchema, confirmSchema } from '../schemas';
import { currentSummary, PAUSED_STATES, requireView, sessionShape } from '../session-summary';
import { waitForSession } from '../session-wait';
import { registerTool, type ToolContext, type ToolExtra } from '../tool-registry';

/** replay_wait の待ち時間の上限（ミリ秒）。 */
export const MAX_WAIT_MS = 300_000;

/** replay_resume で続行できる状態。 */
const RESUMABLE: readonly SessionState[] = ['PAUSED_CONFLICT', 'PAUSED_USER'];

/**
 * 1. 処理名: 進捗通知の送信関数
 * 2. 処理概要: クライアントが進捗トークンを指定していれば、確定数・総数を進捗通知として送る関数を返す。
 * 3. 実装理由: replay_wait の待機中にリプレイの進み具合を伝えるため（docs/specs/mcp-interface.md 5.2）。
 * @param extra 呼び出しの情報
 * @returns 送信関数（トークンがなければ undefined）
 */
function progressNotifier(extra: ToolExtra) {
  const progressToken = extra._meta?.progressToken;
  if (progressToken === undefined) return undefined;
  return (progress: number, total: number, state: SessionState): void => {
    void extra
      .sendNotification({
        method: 'notifications/progress',
        params: { progressToken, progress, total, message: state },
      })
      .catch(() => undefined);
  };
}

/**
 * 1. 処理名: リプレイ制御のツールの登録
 * 2. 処理概要: replay_*・session_finalize のツールを登録する。リプレイを進める操作は、処理が始まった時点で戻る。
 * 3. 実装理由: docs/specs/mcp-interface.md 4.5・4.7 のツールを提供するため。リプレイ・検証は長時間に及ぶため、
 *    進み具合は replay_wait / session_get で確認する。
 * @param server MCP サーバー
 * @param context ツールの文脈
 */
export function registerReplayTools(server: McpServer, context: ToolContext): void {
  const { controller } = context;
  const launch = async (command: ReplayCommand) => {
    await controller.startReplay(command);
    return currentSummary(controller);
  };
  const run = async (command: ReplayCommand) => {
    await controller.runReplay(command);
    return currentSummary(controller);
  };

  registerTool(server, context, {
    name: 'replay_start',
    title: 'リプレイの開始',
    description:
      '保存済みのレシピでリプレイを開始し、処理が始まった時点で戻る（完了は待たない）。レシピの誤り（INVALID_RECIPE）・' +
      'ドライランのエラー（PLAN_BLOCKED）・外部スクリプトの欠落（SCRIPT_NOT_FOUND）・remote の登録（REMOTE_NOT_EMPTY）があれば開始しない。',
    input: {},
    output: sessionShape,
    kind: 'write',
    states: ['PLANNING'],
    handler: () => launch({ kind: 'start' }),
  });
  registerTool(server, context, {
    name: 'replay_wait',
    title: 'リプレイの待機',
    description:
      '指定の状態になるかタイムアウトまで待ち、その時点の状態を返す。until: paused（一時停止またはリプレイ終了）/ finished' +
      '（READY_TO_FINALIZE・COMPLETED・ABORTED・FAILED）/ any_change（状態か確定数が変わる）。進捗トークンを指定すると確定数を進捗通知で送る。',
    input: {
      until: z.enum(['paused', 'finished', 'any_change']),
      timeoutMs: z.number().int().min(0).max(MAX_WAIT_MS).default(60_000),
    },
    output: { reached: z.boolean(), ...sessionShape },
    kind: 'read',
    handler: async (args, extra) => {
      currentSummary(controller);
      const onProgress = progressNotifier(extra);
      const reached = await waitForSession({
        until: args.until,
        timeoutMs: args.timeoutMs,
        signal: extra.signal,
        current: controller.currentView(),
        subscribe: (listener) => controller.onSession(listener),
        ...(onProgress ? { onProgress } : {}),
      });
      return { reached, ...currentSummary(controller) };
    },
  });
  registerTool(server, context, {
    name: 'replay_pause',
    title: '一時停止',
    description:
      '実行中のリプレイを一時停止する（実行中の検証タスクは強制終了する）。停止は replay_wait（until: paused）で確認する。',
    input: {},
    output: sessionShape,
    kind: 'write',
    handler: async () => {
      controller.replay().requestPause();
      return currentSummary(controller);
    },
  });
  registerTool(server, context, {
    name: 'replay_resume',
    title: 'リプレイの続行',
    description:
      'PAUSED_USER からの再開、または PAUSED_CONFLICT で作業ツリーの手動修正を取り込んで確定し、続行する。コンフリクトマーカーが' +
      '残る場合は CONFLICT_UNRESOLVED（force: true で強制確定。パス衝突の候補ファイルが残る場合は force でも拒否）。処理が始まった時点で戻る。',
    input: { force: z.boolean().optional() },
    output: sessionShape,
    kind: 'write',
    states: RESUMABLE,
    handler: (args) => {
      const state = requireView(controller).session.state;
      if (state === 'PAUSED_CONFLICT') return launch({ kind: 'resolve', force: args.force === true });
      if (state === 'PAUSED_USER') return launch({ kind: 'resume' });
      throw new McpToolError('INVALID_STATE', `状態 ${state} では続行できません`);
    },
  });
  registerTool(server, context, {
    name: 'replay_retry_verification',
    title: '変更を取り込んで再検証',
    description:
      'PAUSED_VERIFY_FAILED で、作業ツリーの手動修正を取り込んで当該コミットを作り直し、再検証する。files で取り込むファイルを限定でき' +
      '（省略時はすべて。取り込まなかった変更は破棄）、edit でメタデータを同時に編集できる。処理が始まった時点で戻る。',
    input: {
      files: z.array(z.string()).optional().describe('取り込むファイル（Git 内部パス）'),
      edit: commitEditSchema.optional(),
    },
    output: sessionShape,
    kind: 'write',
    states: ['PAUSED_VERIFY_FAILED'],
    handler: (args) => launch({ kind: 'retry', files: args.files ?? null, edit: args.edit ?? null }),
  });
  registerTool(server, context, {
    name: 'replay_rerun_verification',
    title: '検証のみ再実行',
    description:
      'PAUSED_VERIFY_FAILED で、コミットを作り直さずに作業ツリーを当該断面へ戻して検証だけを再実行する。処理が始まった時点で戻る。',
    input: {},
    output: sessionShape,
    kind: 'write',
    states: ['PAUSED_VERIFY_FAILED'],
    handler: () => launch({ kind: 'rerun' }),
  });
  registerTool(server, context, {
    name: 'replay_recover_head',
    title: 'HEAD の復旧',
    description:
      '一時停止中に HEAD が当該コミットからずれた場合（HEAD_MISMATCH）、作業ツリーを当該コミット断面へ戻す。',
    input: {},
    output: sessionShape,
    kind: 'write',
    states: ['PAUSED_VERIFY_FAILED', 'PAUSED_CONFLICT'],
    handler: () => run({ kind: 'recoverHead' }),
  });
  registerTool(server, context, {
    name: 'replay_skip_verification',
    title: '検証をスキップして続行',
    description:
      'PAUSED_VERIFY_FAILED で、当該コミットの検証を飛ばして確定し、続行する（confirm: true が必要）。処理が始まった時点で戻る。',
    input: { confirm: confirmSchema },
    output: sessionShape,
    kind: 'write',
    confirm: 'このコミットの検証をスキップして確定します。検証されていないコミットが残ります',
    states: ['PAUSED_VERIFY_FAILED'],
    handler: () => launch({ kind: 'skip' }),
  });
  registerTool(server, context, {
    name: 'replay_abort',
    title: 'リプレイの中止',
    description:
      'セッションを中止して ABORTED にする（confirm: true が必要）。実行中に呼ぶと、実行中のタスクを終了して一時停止を経てから中止する。' +
      '再計画するには replay_reset_to_planning を呼ぶ。',
    input: { confirm: confirmSchema },
    output: sessionShape,
    kind: 'destructive',
    confirm: 'リプレイを中止します。確定済みのコミットは再計画（replay_reset_to_planning）で破棄されます',
    states: [...PAUSED_STATES, 'READY_TO_FINALIZE', 'REPLAYING', 'VERIFYING'],
    handler: () => run({ kind: 'abort' }),
  });
  registerTool(server, context, {
    name: 'replay_reset_to_planning',
    title: '再計画へ戻る',
    description:
      'ABORTED / FAILED / COMPLETED から出力リポジトリを作り直して PLANNING へ戻す（confirm: true が必要）。',
    input: { confirm: confirmSchema },
    output: sessionShape,
    kind: 'destructive',
    confirm: '出力リポジトリと確定済みのコミットを破棄して作り直します。この操作は取り消せません',
    states: ['ABORTED', 'FAILED', 'COMPLETED'],
    handler: () => run({ kind: 'reset' }),
  });
  registerTool(server, context, {
    name: 'session_finalize',
    title: '最終化',
    description:
      '参照を確定し、出力リポジトリから旧オブジェクトを除去する（confirm: true が必要）。READY_TO_FINALIZE、または最終化で失敗した' +
      ' FAILED でのみ実行できる。処理が始まった時点で戻り、完了は replay_wait（until: finished）で確認する。',
    input: { confirm: confirmSchema },
    output: sessionShape,
    kind: 'destructive',
    confirm: '旧オブジェクトを除去します。この操作は取り消せません',
    states: ['READY_TO_FINALIZE', 'FAILED'],
    handler: () => launch({ kind: 'finalize' }),
  });
}
