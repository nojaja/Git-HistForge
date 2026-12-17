import type { CurrentCommitContext, PauseInfo, SessionError, SessionState, SessionView } from '@shared/types';
import { z } from 'zod';
import type { AppController } from '../services/app-controller';
import { McpToolError } from './errors';
import { sharedObject } from './schemas';

/** セッションの要約の出力スキーマ（session_get 等の共通出力）。 */
export const sessionShape = {
  workspacePath: z.string(),
  outputRepoPath: z.string().nullable(),
  scriptDir: z.string().nullable(),
  state: z.string(),
  importing: z.boolean(),
  recipeRevision: z.number().nullable(),
  sourceUri: z.string().nullable(),
  branches: z.array(z.string()),
  progress: z
    .object({
      totalCommits: z.number(),
      confirmedCount: z.number(),
      current: sharedObject<CurrentCommitContext>().nullable(),
    })
    .nullable(),
  pause: sharedObject<PauseInfo>().nullable(),
  lastError: sharedObject<SessionError>().nullable(),
};

/** セッションの要約。 */
export type SessionSummary = z.infer<z.ZodObject<typeof sessionShape>>;

/** 一時停止中の状態。 */
export const PAUSED_STATES: readonly SessionState[] = ['PAUSED_CONFLICT', 'PAUSED_VERIFY_FAILED', 'PAUSED_USER'];

/** リプレイが終わった状態（replay_wait の finished）。 */
export const FINISHED_STATES: readonly SessionState[] = ['READY_TO_FINALIZE', 'COMPLETED', 'ABORTED', 'FAILED'];

/**
 * 1. 処理名: セッションの要約
 * 2. 処理概要: 開いているワークスペースの状態・進捗・一時停止情報・直近エラーを要約する。
 * 3. 実装理由: session_get と、状態を変えるツールの応答を同じ形にするため（docs/specs/mcp-interface.md 4.1）。
 * @param view 開いているワークスペース
 * @returns 要約
 */
export function summarizeView(view: SessionView): SessionSummary {
  const { session, paths } = view;
  const replay = session.replay;
  return {
    workspacePath: paths.root,
    outputRepoPath: paths.outputRepo,
    scriptDir: paths.scriptDir,
    state: session.state,
    importing: false,
    recipeRevision: session.recipe.revision,
    sourceUri: session.source.uri,
    branches: Object.keys(session.source.refsSnapshot.heads).sort(),
    progress: replay
      ? { totalCommits: replay.totalCommits, confirmedCount: replay.confirmedCount, current: replay.current }
      : null,
    pause: replay?.pause ?? null,
    lastError: session.lastError,
  };
}

/**
 * 1. 処理名: 現在のセッションの要約
 * 2. 処理概要: 開いているワークスペースの要約を返す。取り込み中（まだ開いていない）なら取り込み中の要約を返し、
 *    どちらでもなければ NO_ACTIVE_WORKSPACE とする。
 * 3. 実装理由: workspace_create の直後から session_get で進み具合を確認できるようにするため。
 * @param controller アプリ操作の入口
 * @returns 要約
 */
export function currentSummary(controller: AppController): SessionSummary {
  const view = controller.currentView();
  if (view) return summarizeView(view);
  const importing = controller.importingWorkspace();
  if (importing === null) throw new McpToolError('NO_ACTIVE_WORKSPACE', 'ワークスペースを開いていません');
  return {
    workspacePath: importing,
    outputRepoPath: null,
    scriptDir: null,
    state: 'INITIALIZING',
    importing: true,
    recipeRevision: null,
    sourceUri: null,
    branches: [],
    progress: null,
    pause: null,
    lastError: null,
  };
}

/**
 * 1. 処理名: 開いているワークスペースの取得
 * 2. 処理概要: 開いているワークスペースを返す。なければ NO_ACTIVE_WORKSPACE とする。
 * 3. 実装理由: ワークスペースが必要なツールの前提確認を1か所にまとめるため。
 * @param controller アプリ操作の入口
 * @returns 開いているワークスペース
 */
export function requireView(controller: AppController): SessionView {
  const view = controller.currentView();
  if (!view) throw new McpToolError('NO_ACTIVE_WORKSPACE', 'ワークスペースを開いていません');
  return view;
}
