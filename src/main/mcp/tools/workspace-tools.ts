import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { formatSemVer } from '@shared/semver';
import type { GitEnvironment, RecentWorkspace } from '@shared/types';
import { z } from 'zod';
import { sharedObject } from '../schemas';
import { currentSummary, sessionShape, summarizeView } from '../session-summary';
import { registerTool, type ToolContext } from '../tool-registry';

/**
 * 1. 処理名: git 環境の表示
 * 2. 処理概要: 検出した git の状態を、版数を文字列にした形で返す。
 * 3. 実装理由: GUI の環境ステータスバーと同じ内容をクライアントへ返すため。
 * @param environment git 環境
 * @returns 表示用の git 環境
 */
function describeEnvironment(environment: GitEnvironment) {
  const hasVersion = environment.status === 'ok' || environment.status === 'unsupported';
  return {
    status: environment.status,
    version: hasVersion ? formatSemVer(environment.version) : null,
    required: formatSemVer(environment.required),
    message: environment.status === 'error' ? environment.message : null,
  };
}

/**
 * 1. 処理名: 環境・ワークスペースのツールの登録
 * 2. 処理概要: get_git_environment・workspace_list_recent・workspace_create・workspace_open・session_get を登録する。
 * 3. 実装理由: docs/specs/mcp-interface.md 4.1 のツールを提供するため。
 * @param server MCP サーバー
 * @param context ツールの文脈
 */
export function registerWorkspaceTools(server: McpServer, context: ToolContext): void {
  const { controller } = context;
  registerTool(server, context, {
    name: 'get_git_environment',
    title: 'git 環境の確認',
    description: '検出した git のバージョンと、本アプリで使えるか（2.38 以上か）を返す。',
    input: {},
    output: {
      status: z.enum(['ok', 'unsupported', 'not_found', 'error']),
      version: z.string().nullable(),
      required: z.string(),
      message: z.string().nullable(),
    },
    kind: 'read',
    handler: async () => describeEnvironment(await context.gitEnvironment()),
  });
  registerTool(server, context, {
    name: 'workspace_list_recent',
    title: '最近のワークスペース',
    description: '最近開いたワークスペースのパス・最終状態・進捗を新しい順に返す。',
    input: {},
    output: { workspaces: z.array(sharedObject<RecentWorkspace>()) },
    kind: 'read',
    handler: async () => ({ workspaces: await controller.listRecent() }),
  });
  registerTool(server, context, {
    name: 'workspace_create',
    title: 'ワークスペースの作成',
    description:
      '入力リポジトリ（HTTPS / SSH / ローカルパス）を取り込んでワークスペースを作る。入力を確認して取り込みを始めた時点で戻る。' +
      '進捗は session_get または replay_wait（until: any_change）で確認する。認証情報を含む URI は拒否する。',
    input: {
      sourceUri: z.string().min(1).describe('入力リポジトリの URI またはローカルパス'),
      parentDir: z.string().min(1).describe('ワークスペースを作る親フォルダの絶対パス'),
      name: z.string().min(1).describe('ワークスペース名（フォルダ名）'),
      branches: z.array(z.string()).optional().describe('書き換え対象にするブランチ（省略時はすべて）'),
    },
    output: { workspacePath: z.string(), state: z.literal('INITIALIZING') },
    kind: 'write',
    handler: async (args) => {
      const workspacePath = await controller.startCreateWorkspace({
        sourceUri: args.sourceUri,
        parentDir: args.parentDir,
        workspaceName: args.name,
        ...(args.branches ? { branches: args.branches } : {}),
      });
      return { workspacePath, state: 'INITIALIZING' as const };
    },
  });
  registerTool(server, context, {
    name: 'workspace_open',
    title: 'ワークスペースを開く',
    description: '既存のワークスペースを開き、GUI の表示も切り替える。実行中の処理があれば BUSY を返す。',
    input: { path: z.string().min(1).describe('ワークスペースの絶対パス') },
    output: sessionShape,
    kind: 'write',
    handler: async (args) => summarizeView(await controller.openWorkspace(args.path)),
  });
  registerTool(server, context, {
    name: 'session_get',
    title: 'セッションの状態',
    description:
      '開いているワークスペースの状態・進捗・一時停止情報・直近エラーを返す（取り込み中は importing: true）。',
    input: {},
    output: sessionShape,
    kind: 'read',
    handler: async () => currentSummary(controller),
  });
}
