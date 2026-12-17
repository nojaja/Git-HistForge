import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { GitEnvironment } from '@shared/types';
import type { AppController } from '../services/app-controller';
import { HistoryViews } from './history-views';
import type { ToolContext } from './tool-registry';
import { registerHistoryTools } from './tools/history-tools';
import { registerReplayTools } from './tools/replay-tools';
import { registerRuleTools } from './tools/rule-tools';
import { registerStatusTools } from './tools/status-tools';
import { registerWorkspaceTools } from './tools/workspace-tools';

/** MCP サーバーの名前（initialize の serverInfo.name）。 */
export const MCP_SERVER_NAME = 'git-histforge';

/** クライアントへ渡す利用の手引き。 */
const INSTRUCTIONS = [
  'Git-HistForge の GUI と同じ操作を行う。対象は GUI で開いているワークスペース。',
  '流れ: workspace_create / workspace_open → rules_get → rules_set_*（baseRevision に最新の revision）→ plan_dry_run →',
  'replay_start → replay_wait → 一時停止なら pause_get_details で原因を確認し、作業ツリーを直接編集して replay_resume / replay_retry_verification →',
  'READY_TO_FINALIZE で session_finalize（confirm: true）→ completion_get_summary。',
  'push・remote の設定は行わない（最終確認と push は利用者が手動で行う）。',
].join('\n');

/** MCP サーバーの依存。 */
export interface McpServerDeps {
  controller: AppController;
  gitEnvironment(): Promise<GitEnvironment>;
  /** アプリのバージョン。 */
  version: string;
}

/**
 * 1. 処理名: MCP サーバーの組み立て
 * 2. 処理概要: すべてのツールを登録した MCP サーバーを作る。接続（セッション）ごとに1つ作る。
 * 3. 実装理由: Electron に依存せず、Service を注入して組み立てるため（docs/architecture.md 第4節）。
 *    テストではメモリ内トランスポートで接続する。
 * @param deps 依存
 * @returns MCP サーバー
 */
export function createMcpServer(deps: McpServerDeps): McpServer {
  const server = new McpServer({ name: MCP_SERVER_NAME, version: deps.version }, { instructions: INSTRUCTIONS });
  const context: ToolContext = {
    controller: deps.controller,
    gitEnvironment: () => deps.gitEnvironment(),
    clientName: () => server.server.getClientVersion()?.name ?? 'unknown',
  };
  registerWorkspaceTools(server, context);
  registerRuleTools(server, context);
  registerReplayTools(server, context);
  registerStatusTools(server, context);
  registerHistoryTools(server, context, new HistoryViews(deps.controller));
  return server;
}
