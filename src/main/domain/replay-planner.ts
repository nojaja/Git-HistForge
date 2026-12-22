import type {
  ChangedFile,
  ChangedFileKind,
  CommitMetadataOverride,
  DeletedPathSummary,
  PlannedCommit,
  PlanWarning,
  RewriteRecipe,
  RuleHitSummary,
  Sha,
  VerificationConfig,
} from '@shared/types';
import { type ParsedCommit, parseCommit } from './commit-object';
import {
  addHits,
  applyMetadataEdit,
  buildCommitObject,
  type CommitMetadata,
  type HashLookupResult,
  type MetadataRewrite,
  rewriteMetadata,
} from './commit-rewrite';
import { EMPTY_TREE_SHA, type GitObjectReader, hashGitObject, type ObjectSink } from './git-object';
import { ShaPrefixIndex } from './hash-reference';
import { type AncestorCheck, createAncestorCheck, mapParents, type ParentMapping } from './parent-mapping';
import { PlanCollector } from './plan-collector';
import { type CompiledReplaceRule, compileReplaceRules, rulesForTarget } from './replace';
import type { SquashGroup } from './squash';
import { diffTreePaths } from './tree-diff';
import {
  type HitCounts,
  type PathCollision,
  type TransformedFile,
  TreeTransformer,
  type TreeTransformResult,
} from './tree-transformer';

/** リプレイ計画（Dry-Run 結果）。 */
export interface ReplayPlan {
  commits: PlannedCommit[];
  byOrig: Map<Sha, PlannedCommit>;
  deletedPaths: DeletedPathSummary[];
  ruleHits: Record<string, RuleHitSummary>;
  warnings: PlanWarning[];
}

/** リプレイ計画の入力。 */
export interface PlanInput {
  reader: GitObjectReader;
  /** 対象コミット（トポロジカル順）。 */
  order: readonly Sha[];
  recipe: RewriteRecipe;
  /** 検証済みの Squash グループ。 */
  squashGroups: readonly SquashGroup[];
  /** 取り込む範囲の先頭。範囲外の親を切り離して計画する。 */
  boundaryRoot?: Sha;
  /** 新しく作った blob・tree・commit の受け口（リプレイ時のみ）。 */
  sink?: ObjectSink | undefined;
  /** 手動差分の 3-way 合成器（リプレイ時のみ。Dry-Run では手動差分が生じない）。 */
  merger?: TreeMerger | undefined;
  /** パス衝突で停止する（リプレイ時）。Dry-Run では先頭の候補を採用して続ける。 */
  pauseOnCollision?: boolean | undefined;
  /** 解析を終えた元コミット数を通知し、停止を受け付ける。 */
  onStep?: ((processed: number) => Promise<void>) | undefined;
}

/** 手動差分の合成1回分（docs/domain.md 3.4）。 */
export interface ManualMerge {
  /** ルール変換後の元親のツリー。 */
  base: Sha;
  /** 新しい親の確定ツリー。 */
  theirs: Sha;
}

/** 手動差分の合成結果。 */
export type MergeOutcome = { kind: 'merged'; tree: Sha } | { kind: 'conflict'; tree: Sha; files: string[] };

/**
 * 1. 処理名: 手動差分の合成器
 * 2. 処理概要: ルール変換後のツリーへ、新しい親の手動差分を第1親から順に 3-way 合成する。
 * 3. 実装理由: 合成には git（merge-tree）が必要なため、ドメインロジックからはインターフェースとして呼び出すため。
 */
export interface TreeMerger {
  merge(ours: Sha, merges: readonly ManualMerge[]): Promise<MergeOutcome>;
}

/** 手動で確定したツリーによる再計画の指定。 */
export interface StepOverride {
  /** 作業ツリーから確定したツリー。 */
  tree: Sha;
  /** レシピの個別編集に重ねて適用するメタデータ編集。 */
  edit?: CommitMetadataOverride | undefined;
}

/** 1コミット分の計画結果。 */
export type StepResult =
  /** Squash グループの途中（最終コミットでまとめて計画する）。 */
  | { kind: 'deferred' }
  | { kind: 'planned'; commits: PlannedCommit[]; ruleTree: Sha; manual: boolean }
  /** パス置換による衝突（docs/specs/replay-and-intervention.md 2章）。 */
  | { kind: 'collision'; ruleTree: Sha; parents: Sha[]; collisions: PathCollision[]; files: TransformedFile[] }
  /** 手動差分の合成でコンフリクトした。 */
  | { kind: 'conflict'; tree: Sha; parents: Sha[]; files: string[] };

/** 復元する確定済みコミット（commit-map.jsonl から）。 */
export type RestoredCommit = Pick<
  PlannedCommit,
  'origSha' | 'outcome' | 'mapsTo' | 'newSha' | 'newTreeSha' | 'newParents'
>;

/** ツリーの決定結果。 */
type TreeResolution =
  { kind: 'tree'; tree: Sha } | { kind: 'collision' } | { kind: 'conflict'; tree: Sha; files: string[] };

type Affected = Record<ChangedFileKind, Set<string>>;

/** 読み込んだコミットの状態。 */
interface CommitState {
  sha: Sha;
  parsed: ParsedCommit;
  newTree: Sha;
  affected: Affected;
  deletedByPath: Map<string, Sha | null>;
  /** 元パス → 文字列置換がヒットしたファイル。 */
  replacedByPath: Map<string, TransformedFile>;
  collisions: PathCollision[];
  files: TransformedFile[];
}

/** 自身の差分へのルールの影響。 */
interface DirectTouch {
  changedFiles: ChangedFile[];
  hits: HitCounts;
}

const KINDS: readonly ChangedFileKind[] = ['deleted', 'renamed', 'content'];

/**
 * 1. 処理名: 影響パスの抽出
 * 2. 処理概要: ツリー変換結果から、削除・パス変更・本文変更されたファイルの元パスを種別ごとに取り出す。
 * 3. 実装理由: コミット自身の差分と照合して直接変更かを判定するため。
 * @param tree ツリー変換結果
 * @returns 種別 → 元パス集合
 */
function affectedPaths(tree: TreeTransformResult): Affected {
  return {
    deleted: new Set(tree.deleted.map((file) => file.path)),
    renamed: new Set(tree.files.filter((file) => file.path !== file.origPath).map((file) => file.origPath)),
    content: new Set(tree.files.filter((file) => file.sha !== file.origSha).map((file) => file.origPath)),
  };
}

/**
 * 元パスから、文字列置換でヒットしたファイルを引けるようにする。
 * @param tree ツリー変換結果
 * @returns 元パス → ファイル
 */
function replacedByPath(tree: TreeTransformResult): Map<string, TransformedFile> {
  const result = new Map<string, TransformedFile>();
  for (const file of tree.files) {
    if (Object.keys(file.pathHits).length || Object.keys(file.contentHits).length) result.set(file.origPath, file);
  }
  return result;
}

/**
 * ヒットしたルールを定義順の番号に変換する。
 * @param hits ルールごとのヒット件数
 * @param numbers ルールIDから定義番号への対応
 * @returns 定義番号の昇順
 */
function hitNumbers(hits: HitCounts, numbers: ReadonlyMap<string, number>): number[] {
  return Object.keys(hits)
    .flatMap((id) => numbers.get(id) ?? [])
    .sort((a, b) => a - b);
}

/**
 * 自身の差分に含まれるパスの変更種別と、文字列置換の前後を記録する。
 * @param path 元のパス
 * @param affected ルールの影響を受けたパス
 * @param replaced 文字列置換がヒットしたファイル
 * @param numbers ルールIDから定義番号への対応
 * @param deletedBlob 削除ルールがヒットした元オブジェクト
 * @returns 変更の記録
 */
function fileTouch(
  path: string,
  affected: Affected,
  replaced: TransformedFile | undefined,
  numbers: ReadonlyMap<string, number>,
  deletedBlob: Sha | null | undefined,
): ChangedFile {
  const kinds = KINDS.filter((kind) => affected[kind].has(path));
  const change = { path, kinds, ...(deletedBlob === undefined ? {} : { deletedBlob }) };
  if (!replaced) return change;
  return {
    ...change,
    replacement: {
      oldPath: path,
      path: replaced.path,
      oldBlob: replaced.origSha,
      newBlob: replaced.sha,
      pathRuleNumbers: hitNumbers(replaced.pathHits, numbers),
      contentRuleNumbers: hitNumbers(replaced.contentHits, numbers),
    },
  };
}

/**
 * 1. 処理名: 影響パスの合成
 * 2. 処理概要: コミットと第1親の影響パスを種別ごとに合わせる。
 * 3. 実装理由: 親側でだけ影響を受けたパス（例: 親で削除済みのファイルの変更）も直接変更として扱うため。
 * @param a 影響パス a
 * @param b 影響パス b（なしは undefined）
 * @returns 合成した影響パス
 */
function unionAffected(a: Affected, b: Affected | undefined): Affected {
  if (!b) return a;
  return {
    deleted: new Set([...a.deleted, ...b.deleted]),
    renamed: new Set([...a.renamed, ...b.renamed]),
    content: new Set([...a.content, ...b.content]),
  };
}

/** 変化なしの記録（復元したコミット用）。 */
const NO_CHANGES: PlannedCommit['changes'] = Object.freeze({
  deletions: false,
  paths: false,
  content: false,
  metadata: false,
  parents: false,
  degenerateParentsTrimmed: false,
});

/** 空コミット判定の材料。 */
interface DropDecisionInput {
  /** 空コミットとして保持する設定。 */
  keep: boolean;
  /** 新しい親の数。 */
  parentCount: number;
  newTree: Sha;
  /** 新しい親のツリー（親なしは空ツリー）。 */
  parentTree: Sha;
  originallyEmpty: boolean;
  /** 単一の元の親がドロップされた。 */
  parentDropped: boolean;
}

/**
 * 1. 処理名: 空コミットのドロップ判定
 * 2. 処理概要: 空コミット設定・親の数・親ツリーとの差分・元から空か・親がドロップされたかから判定する。
 * 3. 実装理由: docs/domain.md 3.3 の規則（元から空の例外、ルートコミット、縮退マージ）を1か所で判定するため。
 * @param params 判定材料
 * @returns ドロップするなら true
 */
function shouldDrop(params: DropDecisionInput): boolean {
  if (params.keep || params.parentCount >= 2 || params.newTree !== params.parentTree) return false;
  return !params.originallyEmpty || params.parentDropped;
}

/**
 * 1. 処理名: 統合メッセージの既定値
 * 2. 処理概要: 各メッセージの末尾の改行を除き、空行区切りで連結する。
 * 3. 実装理由: Squash の既定メッセージ（A と B のメッセージを空行区切りで連結）を作るため。
 * @param messages メッセージ一覧（統合順）
 * @returns 連結したメッセージ
 */
function joinMessages(messages: readonly Buffer[]): Buffer {
  const trimmed = messages.map((message) => {
    let end = message.length;
    while (end > 0 && message[end - 1] === 0x0a) end--;
    return message.subarray(0, end);
  });
  const parts = trimmed.flatMap((message, index) => (index === 0 ? [message] : [Buffer.from('\n\n'), message]));
  return Buffer.concat([...parts, Buffer.from('\n')]);
}

/**
 * 1. 処理名: リプレイ計画器
 * 2. 処理概要: 対象コミットをトポロジカル順に読み、ツリー変換・親の写像・メタデータ書き換え・空判定を行って
 *    各コミットの結果（再利用・書き換え・ドロップ・統合）と予測 SHA を求める。
 * 3. 実装理由: リプレイと同じ規則で Dry-Run を行い、影響範囲・警告・検証対象を事前に示すため（docs/specs/rewrite-rules-and-plan.md 第3節）。
 *    リプレイでは1コミットずつ step を呼び、手動差分の合成・手動確定ツリーでの再計画にも同じ規則を使う。
 */
export class ReplayPlanner {
  private readonly transformer: TreeTransformer;
  private readonly messageRules: CompiledReplaceRule[];
  private readonly personRules: CompiledReplaceRule[];
  private readonly ruleNumbers: ReadonlyMap<string, number>;
  private readonly prefixIndex: ShaPrefixIndex;
  private readonly isAncestor: AncestorCheck;
  private readonly parentsOf = new Map<Sha, Sha[]>();
  private readonly indexOf: Map<Sha, number>;
  private readonly groupOf = new Map<Sha, SquashGroup>();
  private readonly states = new Map<Sha, CommitState>();
  private readonly entries = new Map<Sha, PlannedCommit>();
  private readonly collector = new PlanCollector();

  /**
   * 1. 処理名: 計画器の生成
   * 2. 処理概要: ルールのコンパイル、ハッシュ索引・祖先判定・Squash グループの索引を準備する。
   * 3. 実装理由: コミットごとの処理で準備を繰り返さないため。
   * @param input 計画の入力
   */
  constructor(private readonly input: PlanInput) {
    const { recipe } = input;
    this.ruleNumbers = new Map(recipe.replaceRules.map((rule, index) => [rule.id, index + 1]));
    const compiled = compileReplaceRules(recipe.replaceRules).compiled;
    this.transformer = new TreeTransformer(input.reader, {
      compiled,
      deleteRules: recipe.deleteRules,
      binaryExtensionDenylist: recipe.binaryExtensionDenylist,
      sink: input.sink,
    });
    this.messageRules = rulesForTarget(compiled, 'commitMessage');
    this.personRules = rulesForTarget(compiled, 'authorCommitter');
    this.prefixIndex = new ShaPrefixIndex(input.order);
    this.indexOf = new Map(input.order.map((sha, index) => [sha, index]));
    this.isAncestor = createAncestorCheck(this.parentsOf, this.indexOf);
    for (const group of input.squashGroups) {
      for (const member of group.members) this.groupOf.set(member, group);
    }
  }

  /**
   * 1. 処理名: 計画の実行
   * 2. 処理概要: トポロジカル順に各コミットを読み、Squash グループは最終コミットの位置でまとめて計画する。
   * 3. 実装理由: 親の結果が常に確定済みの状態で子を計画するため。
   * @returns リプレイ計画
   */
  async run(): Promise<ReplayPlan> {
    let processed = 0;
    for (const sha of this.input.order) {
      await this.step(sha);
      if (this.input.onStep) await this.input.onStep(++processed);
    }
    const commits = this.input.order.map((sha) => this.entry(sha));
    return {
      commits,
      byOrig: this.entries,
      deletedPaths: this.collector.deletedPaths(),
      ruleHits: this.collector.ruleHits(),
      warnings: this.collector.warnings(commits),
    };
  }

  /**
   * 1. 処理名: 1コミットの計画
   * 2. 処理概要: コミットを読み込み、単独コミットまたは Squash グループ（最終コミットの位置）として計画する。
   *    override を指定すると、作業ツリーから確定したツリーで計画し直す。
   * 3. 実装理由: リプレイで1コミットずつ進め、衝突・コンフリクト時に止まれるようにするため。
   * @param sha 元コミット（トポロジカル順に呼ぶこと）
   * @param override 手動で確定したツリーとメタデータ編集
   * @returns 計画結果
   */
  async step(sha: Sha, override?: StepOverride): Promise<StepResult> {
    const state = this.states.get(sha) ?? (await this.load(sha));
    const group = this.groupOf.get(sha);
    if (!group) return this.planSingle(state, override);
    if (group.final !== sha) return { kind: 'deferred' };
    for (const member of group.members) if (!this.states.has(member)) await this.load(member);
    return this.planSquash(group, override);
  }

  /**
   * 1. 処理名: 確定済みコミットの復元
   * 2. 処理概要: commit-map.jsonl の確定結果を計画結果として登録する（コミットの読み込みとツリー変換は行い直す）。
   * 3. 実装理由: 中断後の再開時に、確定済みの親を前提として続きのコミットを計画するため。
   * @param commit 確定済みコミット
   */
  async restore(commit: RestoredCommit): Promise<void> {
    if (!this.states.has(commit.origSha)) await this.load(commit.origSha);
    this.entries.set(commit.origSha, {
      ...commit,
      index: this.indexOf.get(commit.origSha) as number,
      changes: NO_CHANGES,
      direct: false,
      becameNonMerge: false,
      signatureDropped: false,
      changedFiles: [],
    });
  }

  /**
   * 1. 処理名: 計画済みコミットの参照
   * 2. 処理概要: 元コミットの計画結果を返す（未計画は undefined）。
   * 3. 実装理由: リプレイ側で確定済みの対応先や Squash グループの結果を参照するため。
   * @param sha 元コミット
   * @returns 計画結果
   */
  entryOf(sha: Sha): PlannedCommit | undefined {
    return this.entries.get(sha);
  }

  /**
   * 1. 処理名: 計画済みコミットの取得
   * 2. 処理概要: 元コミットの計画を返す。未計画なら例外とする。
   * 3. 実装理由: トポロジカル順の前提（親は計画済み）が崩れた場合に早期に検出するため。
   * @param sha 元コミット
   * @returns 計画済みコミット
   */
  private entry(sha: Sha): PlannedCommit {
    const entry = this.entries.get(sha);
    if (!entry) throw new Error(`親コミットが計画されていません: ${sha}`);
    return entry;
  }

  /**
   * 1. 処理名: コミットの読み込み
   * 2. 処理概要: コミットを解析し、ツリーを変換して状態を記録する。
   * 3. 実装理由: 計画に必要な元の情報と変換結果を1回の読み込みで揃えるため。
   * @param sha 元コミット
   * @returns コミットの状態
   */
  private async load(sha: Sha): Promise<CommitState> {
    const object = await this.input.reader.read(sha);
    if (object?.type !== 'commit') throw new Error(`コミットを読み出せません: ${sha}`);
    const parsed = parseCommit(object.content);
    this.parentsOf.set(sha, parsed.parents);
    const tree = await this.transformer.transform(parsed.tree);
    this.collector.addTree(sha, tree);
    const state: CommitState = {
      sha,
      parsed,
      newTree: tree.treeSha,
      affected: affectedPaths(tree),
      deletedByPath: new Map(tree.deleted.map((file) => [file.path, file.mode === '160000' ? null : file.sha])),
      replacedByPath: replacedByPath(tree),
      collisions: tree.collisions,
      files: tree.files,
    };
    this.states.set(sha, state);
    return state;
  }

  /**
   * 1. 処理名: 自身の差分へのルール影響
   * 2. 処理概要: 元の第1親との差分に含まれ、コミットまたは第1親でルールの影響を受けたファイルを求める。
   * 3. 実装理由: 「変更が直接入ったコミット」（検証モード directly_modified_only）と差分ベースのヒット集計に使うため。
   * @param state コミットの状態
   * @returns 影響を受けたファイルとヒット件数
   */
  private async directTouch(state: CommitState): Promise<DirectTouch> {
    const firstParent = state.parsed.parents[0];
    const parent = firstParent === undefined ? undefined : this.states.get(firstParent);
    const affected = unionAffected(state.affected, parent?.affected);
    if (KINDS.every((kind) => affected[kind].size === 0)) return { changedFiles: [], hits: {} };
    const diff = await diffTreePaths(this.input.reader, parent?.parsed.tree ?? null, state.parsed.tree);
    const changedFiles: ChangedFile[] = [];
    const hits: HitCounts = {};
    for (const path of [...diff].sort()) {
      const replaced = state.replacedByPath.get(path);
      const deletedBlob = state.deletedByPath.has(path)
        ? state.deletedByPath.get(path)
        : parent?.deletedByPath.get(path);
      const file = fileTouch(path, affected, replaced, this.ruleNumbers, deletedBlob);
      if (file.kinds.length > 0) changedFiles.push(file);
      if (replaced) {
        addHits(hits, replaced.pathHits);
        addHits(hits, replaced.contentHits);
      }
    }
    return { changedFiles, hits };
  }

  /**
   * 1. 処理名: 旧ハッシュの解決
   * 2. 処理概要: 短縮ハッシュを対象DAG内の元コミットへ解決し、計画済みなら予測した新 SHA を返す。
   * 3. 実装理由: メッセージ中の旧ハッシュ書き換え（docs/domain.md 2.2.2）の解決規則を実装するため。
   * @param token メッセージ中のハッシュ候補
   * @returns 解決結果
   */
  private lookupHash(token: string): HashLookupResult {
    const resolution = this.prefixIndex.resolve(token);
    if (resolution.kind !== 'unique') return { kind: 'unresolved', reason: resolution.kind };
    const target = this.entries.get(resolution.sha);
    if (!target || target.newSha === null) return { kind: 'unresolved', reason: 'not_processed' };
    if (target.outcome === 'dropped_empty') return { kind: 'unresolved', reason: 'dropped' };
    return { kind: 'resolved', sha: target.newSha };
  }

  /**
   * 1. 処理名: メタデータの書き換え
   * 2. 処理概要: レシピの置換ルール・旧ハッシュ書き換え設定・個別編集でメタデータを書き換える。
   * 3. 実装理由: 単独コミットと Squash の構成コミットで同じ設定を使うため。
   * @param state コミットの状態
   * @param edit 適用する個別編集（なしは undefined）
   * @returns 書き換え結果
   */
  private rewriteMetadataOf(state: CommitState, edit: CommitMetadataOverride | undefined): MetadataRewrite {
    const { recipe } = this.input;
    return rewriteMetadata(state.parsed, {
      messageRules: this.messageRules,
      personRules: this.personRules,
      lookupHash: recipe.rewriteCommitHashesInMessages ? (token) => this.lookupHash(token) : null,
      edit,
    });
  }

  /**
   * 1. 処理名: 個別編集の決定
   * 2. 処理概要: レシピの個別編集に、手動確定時のメタデータ編集を重ねる。
   * 3. 実装理由: 「メタデータを編集してやり直す」操作の編集をレシピの編集より優先するため。
   * @param sha 元コミット
   * @param override 手動確定の指定
   * @returns 適用する個別編集（なしは undefined）
   */
  private editFor(sha: Sha, override: StepOverride | undefined): CommitMetadataOverride | undefined {
    const recipeEdit = this.input.recipe.commitEdits[sha];
    return override?.edit ? { ...recipeEdit, ...override.edit } : recipeEdit;
  }

  /**
   * 1. 処理名: 親の写像
   * 2. 処理概要: 元の親を確定済みの対応先へ写し、縮退マージの冗長な親を除く。
   * 3. 実装理由: 単独コミットと Squash で同じ写像を使うため。
   * @param parents 元の親
   * @returns 親の写像結果
   */
  private mapParentsOf(parents: readonly Sha[]): ParentMapping {
    return mapParents(parents, (parent) => this.entry(parent).mapsTo, this.isAncestor);
  }

  /**
   * 1. 処理名: 手動差分の合成指定の作成
   * 2. 処理概要: 新しい親（第1親から順、重複・除去済みの親は除く）のうち、確定ツリーがルール変換後のツリーと
   *    異なるもの（手動差分を祖先に持つもの）について、合成の base と theirs を求める。
   * 3. 実装理由: 手動修正を後続コミットへ波及させる 3-way 合成（docs/domain.md 3.4）の入力を作るため。
   * @param origParents 元の親
   * @param mapping 親の写像結果
   * @returns 合成指定（手動差分がなければ空）
   */
  private manualMerges(origParents: readonly Sha[], mapping: ParentMapping): ManualMerge[] {
    const merges: ManualMerge[] = [];
    const seen = new Set<Sha>();
    for (const parent of origParents) {
      const { mapsTo, newTreeSha } = this.entry(parent);
      if (mapsTo === null || seen.has(mapsTo) || !mapping.parents.includes(mapsTo)) continue;
      seen.add(mapsTo);
      const ruleTree = (this.states.get(parent) as CommitState).newTree;
      if (newTreeSha !== null && newTreeSha !== ruleTree) merges.push({ base: ruleTree, theirs: newTreeSha });
    }
    return merges;
  }

  /**
   * 1. 処理名: 新しいツリーの決定
   * 2. 処理概要: 手動確定ツリーがあればそれを、パス衝突があれば停止を、手動差分があれば合成結果を、
   *    いずれもなければルール変換後のツリーを返す。
   * 3. 実装理由: 単独コミットと Squash で同じ順序でツリーを決めるため（docs/specs/replay-and-intervention.md 2章）。
   * @param state ツリーの元にするコミット（Squash は最終コミット）
   * @param origParents 元の親（Squash は起点の親）
   * @param mapping 親の写像結果
   * @param override 手動確定の指定
   * @returns ツリーの決定結果
   */
  private async resolveTree(
    state: CommitState,
    origParents: readonly Sha[],
    mapping: ParentMapping,
    override: StepOverride | undefined,
  ): Promise<TreeResolution> {
    if (override) return { kind: 'tree', tree: override.tree };
    if (this.input.pauseOnCollision && state.collisions.length > 0) return { kind: 'collision' };
    const merges = this.manualMerges(origParents, mapping);
    if (merges.length === 0) return { kind: 'tree', tree: state.newTree };
    if (!this.input.merger) throw new Error('手動差分を合成できません（合成器が設定されていません）');
    const outcome = await this.input.merger.merge(state.newTree, merges);
    return outcome.kind === 'merged' ? { kind: 'tree', tree: outcome.tree } : outcome;
  }

  /**
   * 1. 処理名: 停止結果の作成
   * 2. 処理概要: パス衝突・コンフリクトの停止結果に、新しい親と衝突ファイルの情報を付ける。
   * 3. 実装理由: リプレイ側が作業ツリーへ衝突候補やコンフリクトを展開できるようにするため。
   * @param resolution ツリーの決定結果（停止）
   * @param state ツリーの元にしたコミット
   * @param mapping 親の写像結果
   * @returns 停止の計画結果
   */
  private pauseResult(
    resolution: Exclude<TreeResolution, { kind: 'tree' }>,
    state: CommitState,
    mapping: ParentMapping,
  ): StepResult {
    const parents = mapping.parents.map((parent) => this.entry(parent).newSha as Sha);
    if (resolution.kind === 'conflict') {
      return { kind: 'conflict', tree: resolution.tree, parents, files: resolution.files };
    }
    const sources = new Set(state.collisions.flatMap((collision) => collision.sources));
    return {
      kind: 'collision',
      ruleTree: state.newTree,
      parents,
      collisions: state.collisions,
      files: state.files.filter((file) => sources.has(file.origPath)),
    };
  }

  /**
   * 1. 処理名: 計画結果の作成
   * 2. 処理概要: 計画したコミットの結果をまとめる。
   * 3. 実装理由: 単独コミットと Squash で同じ形の結果を返すため。
   * @param shas 計画した元コミット
   * @param ruleTree ルール変換後のツリー（Squash は最終コミットのもの）
   * @param override 手動確定の指定
   * @returns 計画結果
   */
  private planned(shas: readonly Sha[], ruleTree: Sha, override: StepOverride | undefined): StepResult {
    return { kind: 'planned', commits: shas.map((sha) => this.entry(sha)), ruleTree, manual: override !== undefined };
  }

  /**
   * 1. 処理名: 元から空のコミットか
   * 2. 処理概要: ルートなら空ツリー、単一親なら親と同じツリーのコミットを元から空とする（マージは対象外）。
   * 3. 実装理由: 元から空のコミットを保持する例外規則（docs/domain.md 3.3）を判定するため。
   * @param state コミットの状態
   * @returns 元から空なら true
   */
  private originallyEmpty(state: CommitState): boolean {
    const { parents, tree } = state.parsed;
    if (parents.length === 0) return tree === EMPTY_TREE_SHA;
    if (parents.length > 1) return false;
    return this.states.get(parents[0] as Sha)?.parsed.tree === tree;
  }

  /**
   * 1. 処理名: 空コミット判定の材料
   * 2. 処理概要: 新しい親のツリーと、単一の元の親がドロップされたかを求める。
   * 3. 実装理由: 単独コミットと Squash で同じ判定材料を使うため。
   * @param origParents 元の親
   * @param mapping 親の写像結果
   * @returns 新しい親のツリーと親のドロップ有無
   */
  private parentContext(
    origParents: readonly Sha[],
    mapping: ParentMapping,
  ): { parentTree: Sha; parentDropped: boolean } {
    const newParent = mapping.parents.length === 1 ? (mapping.parents[0] as Sha) : null;
    const onlyParent = origParents.length === 1 ? (origParents[0] as Sha) : null;
    return {
      parentTree: newParent === null ? EMPTY_TREE_SHA : (this.entry(newParent).newTreeSha ?? EMPTY_TREE_SHA),
      parentDropped: onlyParent !== null && this.entry(onlyParent).outcome === 'dropped_empty',
    };
  }

  /**
   * 1. 処理名: 親の同一性判定
   * 2. 処理概要: 新しい親が元の親と同じ並びで、かつすべて再利用（元 SHA のまま）かを判定する。
   * 3. 実装理由: 親が変わらないコミットだけを再利用できるため。
   * @param origParents 元の親
   * @param mapping 親の写像結果
   * @returns 同一なら true
   */
  private parentsUnchanged(origParents: readonly Sha[], mapping: ParentMapping): boolean {
    return (
      mapping.parents.length === origParents.length &&
      mapping.parents.every((sha, index) => sha === origParents[index] && this.entry(sha).outcome === 'reused')
    );
  }

  /**
   * 1. 処理名: 新しいコミットの SHA 予測
   * 2. 処理概要: 新しいツリー・親・メタデータでコミットオブジェクトを組み立て、ID を計算する。
   * 3. 実装理由: 子の親 SHA と旧ハッシュ書き換えに使う新 SHA を、書き込みなしで求めるため。
   * @param parsed ヘッダの元にするコミット
   * @param tree 新しいツリー
   * @param mapping 親の写像結果
   * @param metadata 新しいメタデータ
   * @returns 予測した新 SHA
   */
  private predictSha(parsed: ParsedCommit, tree: Sha, mapping: ParentMapping, metadata: CommitMetadata): Sha {
    const parents = mapping.parents.map((sha) => this.entry(sha).newSha as Sha);
    const content = buildCommitObject(parsed, { tree, parents, metadata });
    const sha = hashGitObject('commit', content);
    this.input.sink?.add('commit', sha, content);
    return sha;
  }

  /**
   * 1. 処理名: ドロップの記録
   * 2. 処理概要: コミットをドロップとして記録する。対応先は新しい親（なければ null）とする。
   * 3. 実装理由: 単独コミットと Squash グループで同じ形のドロップ結果を作るため。
   * @param sha 元コミット
   * @param mapping 親の写像結果
   * @param base 変化の記録などの共通項目
   */
  private recordDropped(
    sha: Sha,
    mapping: ParentMapping,
    base: Pick<PlannedCommit, 'changes' | 'direct' | 'changedFiles' | 'replacementRuleNumbers'>,
  ): void {
    const target = mapping.parents[0] ?? null;
    const targetEntry = target === null ? null : this.entry(target);
    this.entries.set(sha, {
      origSha: sha,
      index: this.indexOf.get(sha) as number,
      outcome: 'dropped_empty',
      mapsTo: targetEntry?.mapsTo ?? null,
      newSha: targetEntry?.newSha ?? null,
      newTreeSha: targetEntry?.newTreeSha ?? null,
      newParents: mapping.parents,
      becameNonMerge: mapping.becameNonMerge,
      signatureDropped: false,
      ...base,
    });
  }

  /**
   * 1. 処理名: 単独コミットの計画
   * 2. 処理概要: 親の写像・差分影響・メタデータ書き換え・空判定を行い、再利用・書き換え・ドロップを決める。
   * 3. 実装理由: Squash 対象外のコミットの結果を docs/domain.md 第2〜3節の規則で決めるため。
   * @param state コミットの状態
   * @param override 手動確定の指定
   * @returns 計画結果
   */
  private async planSingle(state: CommitState, override?: StepOverride): Promise<StepResult> {
    const { parsed, sha } = state;
    const parents = this.input.boundaryRoot === sha ? [] : parsed.parents;
    const mapping = this.mapParentsOf(parents);
    const resolution = await this.resolveTree(state, parents, mapping, override);
    if (resolution.kind !== 'tree') return this.pauseResult(resolution, state, mapping);
    const touch = await this.directTouch(state);
    const metadata = this.rewriteMetadataOf(state, this.editFor(sha, override));
    const context = this.parentContext(parents, mapping);
    const parentsSame = this.parentsUnchanged(parsed.parents, mapping);
    const direct = metadata.directlyChanged || override !== undefined;
    addHits(touch.hits, metadata.hits);
    const base = this.changeSummary(touch, metadata.changed, !parentsSame, mapping.trimmed, direct);
    this.collector.addCommitHits(touch.hits);
    const drop = shouldDrop({
      keep: this.input.recipe.emptyCommitPolicy === 'keep',
      parentCount: mapping.parents.length,
      newTree: resolution.tree,
      ...context,
      originallyEmpty: this.originallyEmpty(state),
    });
    if (drop) {
      this.recordDropped(sha, mapping, base);
      return this.planned([sha], state.newTree, override);
    }
    this.collector.addUnresolved(sha, metadata.unresolved);
    const reused = resolution.tree === parsed.tree && parentsSame && !metadata.changed && !parsed.signed;
    this.entries.set(sha, {
      origSha: sha,
      index: this.indexOf.get(sha) as number,
      outcome: reused ? 'reused' : 'rewritten',
      mapsTo: sha,
      newSha: reused ? sha : this.predictSha(parsed, resolution.tree, mapping, metadata.metadata),
      newTreeSha: resolution.tree,
      newParents: mapping.parents,
      becameNonMerge: mapping.becameNonMerge,
      signatureDropped: parsed.signed,
      ...base,
    });
    return this.planned([sha], state.newTree, override);
  }

  /**
   * 1. 処理名: 変化の記録の作成
   * 2. 処理概要: 差分影響と、メタデータ・親の変化から commit-map の changes と直接変更フラグを作る。
   * 3. 実装理由: 単独コミットと Squash で同じ形の変化の記録を作るため。
   * @param touch 自身の差分へのルール影響
   * @param metadata メタデータが変わった
   * @param parents 親が変わった
   * @param trimmed 縮退マージの親を除いた
   * @param directMetadata ルール・個別編集でメタデータが変わった
   * @returns 変化の記録・直接変更フラグ・変更ファイル
   */
  private changeSummary(
    touch: DirectTouch,
    metadata: boolean,
    parents: boolean,
    trimmed: boolean,
    directMetadata: boolean,
  ): Pick<PlannedCommit, 'changes' | 'direct' | 'changedFiles' | 'replacementRuleNumbers'> {
    const has = (kind: ChangedFileKind): boolean => touch.changedFiles.some((file) => file.kinds.includes(kind));
    const changes = {
      deletions: has('deleted'),
      paths: has('renamed'),
      content: has('content'),
      metadata,
      parents,
      degenerateParentsTrimmed: trimmed,
    };
    const replacementRuleNumbers = hitNumbers(touch.hits, this.ruleNumbers);
    return {
      changes,
      direct: changes.deletions || changes.paths || changes.content || directMetadata,
      changedFiles: touch.changedFiles,
      ...(replacementRuleNumbers.length > 0 ? { replacementRuleNumbers } : {}),
    };
  }

  /**
   * 1. 処理名: 統合後メタデータの決定
   * 2. 処理概要: 引き継ぎ元（既定は最終コミット）の人物行と、指定メッセージ（既定は各メッセージの連結）を組み合わせ、
   *    最終コミットの個別編集を適用する。
   * 3. 実装理由: Squash の統合後メタデータ規則（docs/domain.md 3.2 の 5）を実装するため。
   * @param group Squash グループ
   * @param rewrites 構成コミットごとのメタデータ書き換え結果
   * @param override 手動確定の指定
   * @returns 統合後のメタデータ
   */
  private squashMetadata(
    group: SquashGroup,
    rewrites: readonly MetadataRewrite[],
    override: StepOverride | undefined,
  ): CommitMetadata {
    const directive = this.input.recipe.squashes.find((squash) => squash.commit === group.final);
    const source = (directive?.metadataFrom === 'A' ? rewrites[0] : rewrites.at(-1)) as MetadataRewrite;
    const message =
      typeof directive?.message === 'string'
        ? Buffer.from(directive.message, 'utf8')
        : joinMessages(rewrites.map((rewrite) => rewrite.metadata.message));
    const merged = { author: source.metadata.author, committer: source.metadata.committer, message };
    return applyMetadataEdit(merged, this.editFor(group.final, override));
  }

  /**
   * 1. 処理名: Squash グループの計画
   * 2. 処理概要: 構成コミットを1つの統合後コミットにまとめる。親は起点の親、ツリーは最終コミットのツリーとし、
   *    差分ゼロなら空コミット設定に従ってドロップする（全構成コミットが元から空なら保持）。
   * 3. 実装理由: 連続コミット統合（docs/domain.md 3.2・3.3）の結果を予測するため。
   * @param group Squash グループ
   * @param override 手動確定の指定
   * @returns 計画結果
   */
  private async planSquash(group: SquashGroup, override?: StepOverride): Promise<StepResult> {
    const members = group.members.map((sha) => this.states.get(sha) as CommitState);
    const first = members[0] as CommitState;
    const final = members.at(-1) as CommitState;
    const mapping = this.mapParentsOf(first.parsed.parents);
    const resolution = await this.resolveTree(final, first.parsed.parents, mapping, override);
    if (resolution.kind !== 'tree') return this.pauseResult(resolution, final, mapping);
    const touches: DirectTouch[] = [];
    for (const member of members) touches.push(await this.directTouch(member));
    const rewrites = members.map((member) => this.rewriteMetadataOf(member, undefined));
    const metadata = this.squashMetadata(group, rewrites, override);
    const merged: DirectTouch = { changedFiles: touches.flatMap((touch) => touch.changedFiles), hits: {} };
    for (const item of [...touches, ...rewrites]) addHits(merged.hits, item.hits);
    this.collector.addCommitHits(merged.hits);
    const base = this.changeSummary(merged, true, true, false, true);
    const drop = shouldDrop({
      keep: this.input.recipe.emptyCommitPolicy === 'keep',
      parentCount: mapping.parents.length,
      newTree: resolution.tree,
      ...this.parentContext(first.parsed.parents, mapping),
      originallyEmpty: members.every((member) => this.originallyEmpty(member)),
    });
    if (drop) {
      for (const member of members) this.recordDropped(member.sha, mapping, base);
      return this.planned(group.members, final.newTree, override);
    }
    for (const rewrite of rewrites) this.collector.addUnresolved(group.final, rewrite.unresolved);
    const newSha = this.predictSha(final.parsed, resolution.tree, mapping, metadata);
    for (const member of members) {
      this.entries.set(member.sha, {
        origSha: member.sha,
        index: this.indexOf.get(member.sha) as number,
        outcome: member === final ? 'squash_result' : 'squashed_into_next',
        mapsTo: group.final,
        newSha,
        newTreeSha: resolution.tree,
        newParents: mapping.parents,
        becameNonMerge: false,
        signatureDropped: member.parsed.signed,
        ...base,
      });
    }
    return this.planned(group.members, final.newTree, override);
  }
}

/**
 * 1. 処理名: リプレイ計画（Dry-Run）
 * 2. 処理概要: レシピを対象コミットへ適用した結果を、オブジェクトを書き込まずに予測する。
 * 3. 実装理由: 影響範囲・警告・検証対象をリプレイ開始前に示し、リプレイでも同じ規則で結果を決めるため。
 * @param input 計画の入力
 * @returns リプレイ計画
 */
export function planReplay(input: PlanInput): Promise<ReplayPlan> {
  return new ReplayPlanner(input).run();
}

/**
 * 1. 処理名: 検証対象かの判定
 * 2. 処理概要: 新しいコミットを生成する計画済みコミットが、検証モードに該当するかを判定する。
 *    有効な検証タスクがなければ対象外とする。
 * 3. 実装理由: 4つの検証対象モード（docs/specs/verification-tasks.md 第2節）の判定を Dry-Run とリプレイで共用するため。
 * @param commit 計画済みコミット
 * @param config 検証設定
 * @returns 検証対象なら true
 */
export function isVerificationTarget(
  commit: Pick<PlannedCommit, 'outcome' | 'direct' | 'origSha'>,
  config: VerificationConfig,
): boolean {
  if (!config.tasks.some((task) => task.enabled)) return false;
  if (commit.outcome === 'dropped_empty' || commit.outcome === 'squashed_into_next') return false;
  switch (config.mode) {
    case 'impacted_and_descendants':
      return commit.outcome !== 'reused';
    case 'directly_modified_only':
      return commit.direct;
    case 'all_commits':
      return true;
    case 'manual_selection':
      return config.manualSelection.includes(commit.origSha);
  }
}

/**
 * 1. 処理名: 検証対象コミットの選択
 * 2. 処理概要: 計画済みコミットのうち検証対象のものをトポロジカル順で返す。
 * 3. 実装理由: Dry-Run で検証が実行される予定のコミット一覧を示すため。
 * @param plan リプレイ計画
 * @param config 検証設定
 * @returns 検証対象の元コミット SHA
 */
export function selectVerificationTargets(plan: ReplayPlan, config: VerificationConfig): Sha[] {
  return plan.commits.filter((commit) => isVerificationTarget(commit, config)).map((commit) => commit.origSha);
}
