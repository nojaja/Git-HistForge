import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CommitDetail, FileChangeDiff, HistorySide, HistorySource } from '@shared/types';
import { z } from 'zod';
import { compareSourceFor, type HistoryViews, type McpHistoryRow } from '../history-views';
import { limitSchema, offsetSchema, sharedObject, shaSchema } from '../schemas';
import { requireView } from '../session-summary';
import { registerTool, type ToolContext } from '../tool-registry';

/** コミットを読むリポジトリの指定。 */
const repositorySideSchema = z
  .enum(['source', 'output'])
  .describe('source: 取り込んだ元の履歴（ソースミラー）、output: 出力リポジトリ');

/** コミットの指定。 */
const commitRefSchema = z.strictObject({ side: repositorySideSchema, sha: shaSchema });

/** 行の出力スキーマ。 */
const rowSchema = sharedObject<McpHistoryRow>();

/** history_graph_get の側と、使う表示元・側の対応。 */
const GRAPH_SIDES: Readonly<Record<'source' | 'output' | 'predicted', { source: HistorySource; side: HistorySide }>> = {
  source: { source: 'output', side: 'left' },
  output: { source: 'output', side: 'right' },
  predicted: { source: 'plan', side: 'right' },
};

/**
 * 1. 処理名: 履歴参照のツールの登録
 * 2. 処理概要: history_graph_get・history_compare_get・commit_get・diff_get を登録する。
 * 3. 実装理由: docs/specs/mcp-interface.md 4.6 の読み取り専用ツールを提供するため。
 * @param server MCP サーバー
 * @param context ツールの文脈
 * @param views MCP の履歴ビュー
 */
export function registerHistoryTools(server: McpServer, context: ToolContext, views: HistoryViews): void {
  const { controller } = context;
  registerTool(server, context, {
    name: 'history_graph_get',
    title: '履歴グラフの行',
    description:
      '履歴グラフの行（コミット・件名・Author・日時・参照ラベル）を範囲で返す。side: source（元の履歴）/ output（確定した編集後の履歴）/ ' +
      'predicted（保存済みレシピによる予測）。レーンの描画データは返さない。',
    input: {
      side: z.enum(['source', 'output', 'predicted']),
      offset: offsetSchema,
      limit: limitSchema(500, 100),
    },
    output: { side: z.string(), total: z.number(), rows: z.array(rowSchema) },
    kind: 'read',
    handler: async (args) => {
      const target = GRAPH_SIDES[args.side];
      const range = await views.range(target.source, 'independent', [target.side], args.offset, args.limit);
      const result = range[target.side] ?? { total: 0, rows: [] };
      return { side: args.side, ...result };
    },
  });
  registerTool(server, context, {
    name: 'history_compare_get',
    title: '履歴比較',
    description:
      '編集前後の行揃えの比較を範囲で返す。各行の左（元）と右（編集後）、差分バッジ、対応する行番号（counterpart）を含む。' +
      '右側は計画中は予測、リプレイ中は確定した結果、完了後は出力リポジトリ。',
    input: { offset: offsetSchema, limit: limitSchema(500, 100) },
    output: {
      source: z.enum(['plan', 'replay', 'output']),
      total: z.number(),
      rows: z.array(z.object({ index: z.number(), left: rowSchema.nullable(), right: rowSchema.nullable() })),
    },
    kind: 'read',
    handler: async (args) => {
      const source = compareSourceFor(requireView(controller).session.state);
      const range = await views.range(source, 'aligned', ['left', 'right'], args.offset, args.limit);
      const left = range.left?.rows ?? [];
      const right = range.right?.rows ?? [];
      const count = Math.max(left.length, right.length);
      const rows = Array.from({ length: count }, (_, position) => ({
        index: args.offset + position,
        left: left[position] ?? null,
        right: right[position] ?? null,
      }));
      return { source, total: Math.max(range.left?.total ?? 0, range.right?.total ?? 0), rows };
    },
  });
  registerTool(server, context, {
    name: 'commit_get',
    title: 'コミット詳細',
    description: 'コミットのメタデータ・メッセージ・参照と、第1親との変更ファイル一覧を返す。',
    input: { side: repositorySideSchema, sha: shaSchema },
    output: { commit: sharedObject<CommitDetail>() },
    kind: 'read',
    handler: async (args) => ({ commit: await controller.history().commitBySha(args) }),
  });
  registerTool(server, context, {
    name: 'diff_get',
    title: '差分',
    description:
      '2つのコミットの読み取り専用の unified diff を返す。from と to は別のリポジトリ（元と出力）でもよい。path を指定するとそのファイルだけを返す。' +
      '1 MiB を超えるファイル・バイナリは本文差分を返さず、サイズと blob ID だけを返す。本文差分は 50 ファイルまで（truncated で通知）。',
    input: { from: commitRefSchema, to: commitRefSchema, path: z.string().min(1).optional() },
    output: { files: z.array(sharedObject<FileChangeDiff>()), total: z.number(), truncated: z.boolean() },
    kind: 'read',
    handler: (args) => controller.history().diffBySha(args.from, args.to, args.path ?? null),
  });
}
