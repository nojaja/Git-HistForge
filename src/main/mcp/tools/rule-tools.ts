import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type {
  DeletedPathSummary,
  PlannedCommit,
  PlanWarning,
  RefMapEntry,
  RewriteRecipe,
  RuleHitSummary,
  SessionState,
  VerificationConfig,
} from '@shared/types';
import { z } from 'zod';
import {
  commitEditSchema,
  confirmSchema,
  deleteRuleSchema,
  limitSchema,
  offsetSchema,
  replaceRuleSchema,
  revisionSchema,
  sharedObject,
  shaSchema,
  squashSchema,
  verificationConfigSchema,
} from '../schemas';
import { requireView } from '../session-summary';
import { registerTool, type ToolContext } from '../tool-registry';

/** レシピを変更できる状態（docs/domain.md 4.1）。 */
const RECIPE_STATES: readonly SessionState[] = ['PLANNING'];

/** 検証設定を変更できる状態。 */
const VERIFICATION_STATES: readonly SessionState[] = [
  'PLANNING',
  'PAUSED_CONFLICT',
  'PAUSED_VERIFY_FAILED',
  'PAUSED_USER',
];

/** 影響コミットの絞り込み。 */
const AFFECTED_FILTERS = ['affected', 'all', 'direct', 'propagated', 'dropped', 'squashed'] as const;
type AffectedFilter = (typeof AFFECTED_FILTERS)[number];

/** レシピ変更ツールの出力。 */
const revisionOutput = { revision: z.number() };

/**
 * 1. 処理名: 影響コミットの判定
 * 2. 処理概要: 計画済みコミットが絞り込みの条件に当てはまるかを返す。
 * 3. 実装理由: plan_get_affected_commits の filter（affected: 変化するもの、direct: ルールが直接当たるもの、
 *    propagated: 親の変化だけで作り直すもの、dropped: ドロップ、squashed: Squash の構成・結果、all: すべて）を判定するため。
 * @param commit 計画済みコミット
 * @param filter 絞り込み
 * @returns 当てはまれば true
 */
function matchesFilter(commit: PlannedCommit, filter: AffectedFilter): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'affected':
      return commit.outcome !== 'reused';
    case 'direct':
      return commit.direct;
    case 'propagated':
      return !commit.direct && commit.outcome !== 'reused';
    case 'dropped':
      return commit.outcome === 'dropped_empty';
    case 'squashed':
      return commit.outcome === 'squashed_into_next' || commit.outcome === 'squash_result';
  }
  return false;
}

/**
 * 1. 処理名: レシピ・プランのツールの登録
 * 2. 処理概要: rules_*・plan_* のツールを登録する。
 * 3. 実装理由: docs/specs/mcp-interface.md 4.2・4.3 のツールを提供するため。
 * @param server MCP サーバー
 * @param context ツールの文脈
 */
export function registerRuleTools(server: McpServer, context: ToolContext): void {
  const { controller } = context;
  const update = (baseRevision: number, change: (recipe: RewriteRecipe) => RewriteRecipe) =>
    controller.updateRecipe(baseRevision, change).then((saved) => ({ revision: saved.revision }));

  registerTool(server, context, {
    name: 'rules_get',
    title: '編集レシピの取得',
    description:
      '保存済みの編集レシピ全体と版数（revision）を返す。変更系ツールの baseRevision にはこの revision を渡す。',
    input: {},
    output: { revision: z.number(), recipe: sharedObject<RewriteRecipe>() },
    kind: 'read',
    handler: async () => {
      const recipe = requireView(controller).session.recipe;
      return { revision: recipe.revision, recipe };
    },
  });
  registerTool(server, context, {
    name: 'rules_set_replacements',
    title: '文字列置換ルールの設定',
    description:
      '文字列置換ルールの一覧を丸ごと置き換える（単純文字列・大小区別・正規表現・対象範囲・fileGlobFilter）。' +
      'baseRevision が現在と違えば REVISION_CONFLICT、ルールに誤りがあれば INVALID_ARGUMENT とルールごとのエラーを返し、変更しない。',
    input: { baseRevision: revisionSchema, rules: z.array(replaceRuleSchema) },
    output: revisionOutput,
    kind: 'write',
    states: RECIPE_STATES,
    handler: (args) => update(args.baseRevision, (recipe) => ({ ...recipe, replaceRules: args.rules })),
  });
  registerTool(server, context, {
    name: 'rules_set_file_removals',
    title: 'ファイル削除ルールの設定',
    description:
      'ファイル完全削除ルール（kind: path は完全パス、glob は glob）の一覧を丸ごと置き換え、emptyCommitPolicy で' +
      '変更の無くなったコミットのドロップ（drop）／保持（keep）を切り替える。',
    input: {
      baseRevision: revisionSchema,
      rules: z.array(deleteRuleSchema),
      emptyCommitPolicy: z.enum(['drop', 'keep']).optional(),
    },
    output: revisionOutput,
    kind: 'write',
    states: RECIPE_STATES,
    handler: (args) =>
      update(args.baseRevision, (recipe) => ({
        ...recipe,
        deleteRules: args.rules,
        emptyCommitPolicy: args.emptyCommitPolicy ?? recipe.emptyCommitPolicy,
      })),
  });
  registerTool(server, context, {
    name: 'rules_set_squashes',
    title: 'Squash 指定の設定',
    description: 'Squash 指定（commit を第1親 into へ統合）の一覧を丸ごと置き換える。',
    input: { baseRevision: revisionSchema, squashes: z.array(squashSchema) },
    output: revisionOutput,
    kind: 'write',
    states: RECIPE_STATES,
    handler: (args) => update(args.baseRevision, (recipe) => ({ ...recipe, squashes: args.squashes })),
  });
  registerTool(server, context, {
    name: 'rules_set_commit_edits',
    title: '個別コミット編集の設定',
    description: '元コミットの SHA ごとのメタデータ編集（Author / Committer / 日時 / メッセージ）を丸ごと置き換える。',
    input: { baseRevision: revisionSchema, edits: z.record(shaSchema, commitEditSchema) },
    output: revisionOutput,
    kind: 'write',
    states: RECIPE_STATES,
    handler: (args) => update(args.baseRevision, (recipe) => ({ ...recipe, commitEdits: args.edits })),
  });
  registerTool(server, context, {
    name: 'rules_set_options',
    title: 'レシピのその他の設定',
    description:
      '対象ブランチ・バイナリ扱いの拡張子・タグメッセージへの適用・メッセージ内のハッシュ書き換えを変更する（省略した項目は変えない）。',
    input: {
      baseRevision: revisionSchema,
      selectedBranches: z.array(z.string()).optional(),
      binaryExtensionDenylist: z.array(z.string()).optional(),
      applyMessageRulesToTagMessage: z.boolean().optional(),
      rewriteCommitHashesInMessages: z.boolean().optional(),
    },
    output: revisionOutput,
    kind: 'write',
    states: RECIPE_STATES,
    handler: (args) =>
      update(args.baseRevision, (recipe) => ({
        ...recipe,
        selectedBranches: args.selectedBranches ?? recipe.selectedBranches,
        binaryExtensionDenylist: args.binaryExtensionDenylist ?? recipe.binaryExtensionDenylist,
        applyMessageRulesToTagMessage: args.applyMessageRulesToTagMessage ?? recipe.applyMessageRulesToTagMessage,
        rewriteCommitHashesInMessages: args.rewriteCommitHashesInMessages ?? recipe.rewriteCommitHashesInMessages,
      })),
  });
  registerTool(server, context, {
    name: 'plan_dry_run',
    title: 'ドライラン解析',
    description:
      '保存済みのレシピで影響を予測する（影響コミット数・ルール別ヒット件数・削除されるファイル・ドロップ予定・警告・参照の移動）。' +
      'Plan 画面の影響プレビューと同じ内容。コミットごとの一覧は plan_get_affected_commits で取得する。',
    input: {},
    output: {
      recipeRevision: z.number(),
      totals: z.object({
        commits: z.number(),
        direct: z.number(),
        propagated: z.number(),
        reused: z.number(),
        dropped: z.number(),
        squashed: z.number(),
      }),
      ruleHits: z.record(z.string(), sharedObject<RuleHitSummary>()),
      deletedPaths: z.array(sharedObject<DeletedPathSummary>()),
      droppedCommits: z.array(z.string()),
      warnings: z.array(sharedObject<PlanWarning>()),
      refMap: z.array(sharedObject<RefMapEntry>()),
      verificationTargetCount: z.number(),
      blocked: z.boolean(),
    },
    kind: 'read',
    handler: async () => {
      const result = await controller.dryRun(requireView(controller).session.recipe);
      return {
        recipeRevision: result.recipeRevision,
        totals: result.totals,
        ruleHits: result.ruleHits,
        deletedPaths: result.deletedPaths,
        droppedCommits: result.commits.filter((commit) => commit.outcome === 'dropped_empty').map((c) => c.origSha),
        warnings: result.warnings,
        refMap: result.refMap,
        verificationTargetCount: result.verificationTargets.length,
        blocked: result.blocked,
      };
    },
  });
  registerTool(server, context, {
    name: 'plan_get_affected_commits',
    title: '影響を受けるコミット',
    description:
      '保存済みのレシピで影響を受けるコミットを、リプレイ順に範囲指定で返す。filter: affected（既定。変化するもの）/ all / ' +
      'direct（ルールが直接当たる）/ propagated（親の変化だけで作り直す）/ dropped / squashed。',
    input: {
      offset: offsetSchema,
      limit: limitSchema(500, 100),
      filter: z.enum(AFFECTED_FILTERS).default('affected'),
    },
    output: { total: z.number(), commits: z.array(sharedObject<PlannedCommit>()) },
    kind: 'read',
    handler: async (args) => {
      const result = await controller.dryRun(requireView(controller).session.recipe);
      const matched = result.commits.filter((commit) => matchesFilter(commit, args.filter));
      return { total: matched.length, commits: matched.slice(args.offset, args.offset + args.limit) };
    },
  });
  registerTool(server, context, {
    name: 'plan_search_paths',
    title: '履歴内のパスの検索',
    description:
      '元の履歴（全参照）に一度でも現れたファイルのパスを検索する。query に * ? [ { を含む場合は削除ルールと同じ glob、' +
      'それ以外は大小区別なしの部分一致。空ならすべて。削除ルール（rules_set_file_removals）の対象探しに使う。',
    input: { query: z.string().default(''), limit: limitSchema(1000, 100) },
    output: { paths: z.array(z.string()), total: z.number(), truncated: z.boolean() },
    kind: 'read',
    handler: (args) => controller.searchPaths({ query: args.query, limit: args.limit }),
  });
  registerTool(server, context, {
    name: 'verification_get',
    title: '検証設定の取得',
    description: '現在の検証設定（対象モード・タスク・掃除の方法・成功後の後片付け）を返す。',
    input: {},
    output: { config: sharedObject<VerificationConfig>() },
    kind: 'read',
    handler: async () => ({ config: requireView(controller).session.verification }),
  });
  registerTool(server, context, {
    name: 'verification_set',
    title: '検証設定の変更',
    description:
      '検証設定を丸ごと置き換える。タスクに任意のコマンドを登録するため confirm: true が必要。計画中と一時停止中に変更できる。',
    input: { config: verificationConfigSchema, confirm: confirmSchema },
    output: { config: sharedObject<VerificationConfig>() },
    kind: 'write',
    confirm:
      '検証タスクのコマンドを、リプレイ中に出力リポジトリで実行するよう登録します。内容を確認したうえで confirm: true を指定してください',
    states: VERIFICATION_STATES,
    handler: async (args) => ({ config: await controller.saveVerification(args.config) }),
  });
}
