import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ShapeOutput, ZodRawShapeCompat } from '@modelcontextprotocol/sdk/server/zod-compat.js';
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type { CallToolResult, ServerNotification, ServerRequest } from '@modelcontextprotocol/sdk/types.js';
import type { GitEnvironment, SessionState } from '@shared/types';
import type { AppController } from '../services/app-controller';
import { McpToolError, toErrorBody } from './errors';

/** ツールの呼び出しに付く情報（中断・進捗通知・セッション）。 */
export type ToolExtra = RequestHandlerExtra<ServerRequest, ServerNotification>;

/** ツールが使う、アプリ側の機能。 */
export interface ToolContext {
  controller: AppController;
  gitEnvironment(): Promise<GitEnvironment>;
  /** 接続しているクライアントの名前（initialize の clientInfo.name）。 */
  clientName(): string;
}

/** ツールの種類（MCP のツール注釈と、実行ログへの記録の有無を決める）。 */
export type ToolKind = 'read' | 'write' | 'destructive';

/** ツールの定義。 */
export interface ToolDefinition<I extends ZodRawShapeCompat, O extends ZodRawShapeCompat> {
  name: string;
  title: string;
  description: string;
  input: I;
  output: O;
  kind: ToolKind;
  /** 確認フラグが必要な操作の影響（指定時は confirm: true がなければ CONFIRMATION_REQUIRED）。 */
  confirm?: string;
  /** 実行できる状態（INVALID_STATE の詳細に含める）。 */
  states?: readonly SessionState[];
  handler(args: ShapeOutput<I>, extra: ToolExtra): Promise<ShapeOutput<O>>;
}

/** 引数の要約に含める文字列の最大長。 */
const SUMMARY_VALUE_LIMIT = 40;
/** 引数の要約全体の最大長。 */
const SUMMARY_LIMIT = 200;

/**
 * 1. 処理名: 引数の値の要約
 * 2. 処理概要: 文字列・数値・真偽値はそのまま（長い文字列は省略）、配列は件数、オブジェクトは {…} で表す。
 * 3. 実装理由: 実行ログに操作の内容を残しつつ、ルールの全文やメッセージ本文で肥大化させないため。
 * @param value 値
 * @returns 要約
 */
function summarizeValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.length}]`;
  if (typeof value === 'object' && value !== null) return '{…}';
  const text = String(value);
  return text.length > SUMMARY_VALUE_LIMIT ? `${text.slice(0, SUMMARY_VALUE_LIMIT)}…` : text;
}

/**
 * 1. 処理名: 引数の要約
 * 2. 処理概要: ツールの引数を `名前=値` の並びにまとめる。
 * 3. 実装理由: mcp_call の記録に引数の要約（confirm 等）を含めるため（docs/specs/mcp-interface.md 第8節）。
 *    アクセストークンは引数に含まれないため、要約にも現れない。
 * @param args 引数
 * @returns 要約
 */
export function summarizeArgs(args: unknown): string {
  if (typeof args !== 'object' || args === null) return '';
  const text = Object.entries(args)
    .filter(([, value]) => value !== undefined)
    .map(([name, value]) => `${name}=${summarizeValue(value)}`)
    .join(', ');
  return text.length > SUMMARY_LIMIT ? `${text.slice(0, SUMMARY_LIMIT)}…` : text;
}

/**
 * 1. 処理名: 変更操作の記録
 * 2. 処理概要: 変更系のツールの呼び出しを、開いているワークスペースの実行ログへ mcp_call として記録する。
 * 3. 実装理由: MCP 経由の操作を GUI のログビューアで区別して確認できるようにするため。記録の失敗で操作の結果を変えない。
 * @param context ツールの文脈
 * @param tool ツール名
 * @param args 引数
 * @param resultCode 結果（成功は OK）
 * @returns 完了
 */
async function recordCall(context: ToolContext, tool: string, args: unknown, resultCode: string): Promise<void> {
  try {
    await context.controller.appendLog({
      kind: 'mcp_call',
      tool,
      clientName: context.clientName(),
      resultCode,
      argsSummary: summarizeArgs(args),
    });
  } catch {
    // ワークスペースを閉じた直後など、記録できない場合は記録しない
  }
}

/**
 * 1. 処理名: 状態エラーの詳細
 * 2. 処理概要: INVALID_STATE に、現在の状態と実行できる状態を加える。
 * 3. 実装理由: クライアントが次に取るべき操作を判断できるようにするため（docs/specs/mcp-interface.md 5.1）。
 * @param context ツールの文脈
 * @param states 実行できる状態
 * @param details 元の詳細
 * @returns 詳細
 */
function stateDetails(context: ToolContext, states: readonly SessionState[] | undefined, details: unknown): unknown {
  return {
    state: context.controller.currentView()?.session.state ?? null,
    ...(states ? { allowed: states } : {}),
    ...(details === undefined ? {} : { info: details }),
  };
}

/**
 * 1. 処理名: ツールの登録
 * 2. 処理概要: 入出力スキーマと注釈を付けてツールを登録する。実行時は確認フラグを確かめ、成功は構造化データと JSON テキスト、
 *    失敗は isError と { code, message, details? } の JSON テキストで返す。変更系は実行ログへ記録する。
 * 3. 実装理由: 全ツールで応答形式・確認フラグ・記録を同じにするため（docs/specs/mcp-interface.md 第5・7・8節）。
 * @param server MCP サーバー
 * @param context ツールの文脈
 * @param definition ツールの定義
 */
export function registerTool<I extends ZodRawShapeCompat, O extends ZodRawShapeCompat>(
  server: McpServer,
  context: ToolContext,
  definition: ToolDefinition<I, O>,
): void {
  const callback = async (args: ShapeOutput<I>, extra: ToolExtra): Promise<CallToolResult> => {
    try {
      if (definition.confirm && (args as { confirm?: unknown }).confirm !== true)
        throw new McpToolError('CONFIRMATION_REQUIRED', definition.confirm);
      const result = (await definition.handler(args, extra)) as Record<string, unknown>;
      if (definition.kind !== 'read') await recordCall(context, definition.name, args, 'OK');
      return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
    } catch (error) {
      const body = toErrorBody(error);
      if (body.code === 'INVALID_STATE') body.details = stateDetails(context, definition.states, body.details);
      if (definition.kind !== 'read') await recordCall(context, definition.name, args, body.code);
      return { isError: true, content: [{ type: 'text', text: JSON.stringify(body) }] };
    }
  };
  server.registerTool(
    definition.name,
    {
      title: definition.title,
      description: definition.description,
      inputSchema: definition.input,
      outputSchema: definition.output,
      annotations: {
        readOnlyHint: definition.kind === 'read',
        destructiveHint: definition.kind === 'destructive',
        openWorldHint: false,
      },
    },
    callback as never,
  );
}
