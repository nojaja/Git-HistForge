import type {
  ChangedFile,
  ChangedFileKind,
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
import { EMPTY_TREE_SHA, type GitObjectReader, hashGitObject } from './git-object';
import { ShaPrefixIndex } from './hash-reference';
import { type AncestorCheck, createAncestorCheck, mapParents, type ParentMapping } from './parent-mapping';
import { PlanCollector } from './plan-collector';
import { type CompiledReplaceRule, compileReplaceRules, rulesForTarget } from './replace';
import type { SquashGroup } from './squash';
import { diffTreePaths } from './tree-diff';
import { type HitCounts, TreeTransformer, type TreeTransformResult } from './tree-transformer';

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
}

type Affected = Record<ChangedFileKind, Set<string>>;

/** 読み込んだコミットの状態。 */
interface CommitState {
  sha: Sha;
  parsed: ParsedCommit;
  newTree: Sha;
  treeChanged: boolean;
  affected: Affected;
  /** 元パス → パス置換・本文置換のヒット件数。 */
  hitsByPath: Map<string, HitCounts>;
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
 * 1. 処理名: ファイルごとのヒット件数の抽出
 * 2. 処理概要: パス置換・本文置換でヒットしたファイルの元パスとヒット件数を取り出す。
 * 3. 実装理由: 自身の差分に含まれるファイルのヒットだけをルール別に集計するため。
 * @param tree ツリー変換結果
 * @returns 元パス → ヒット件数
 */
function hitsByPath(tree: TreeTransformResult): Map<string, HitCounts> {
  const result = new Map<string, HitCounts>();
  for (const file of tree.files) {
    const hits: HitCounts = {};
    addHits(hits, file.pathHits);
    addHits(hits, file.contentHits);
    if (Object.keys(hits).length > 0) result.set(file.origPath, hits);
  }
  return result;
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
 */
class ReplayPlanner {
  private readonly transformer: TreeTransformer;
  private readonly messageRules: CompiledReplaceRule[];
  private readonly personRules: CompiledReplaceRule[];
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
    const compiled = compileReplaceRules(recipe.replaceRules).compiled;
    this.transformer = new TreeTransformer(input.reader, {
      compiled,
      deleteRules: recipe.deleteRules,
      binaryExtensionDenylist: recipe.binaryExtensionDenylist,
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
    for (const sha of this.input.order) {
      const state = await this.load(sha);
      const group = this.groupOf.get(sha);
      if (!group) await this.planSingle(state);
      else if (group.final === sha) await this.planSquash(group);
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
      treeChanged: tree.changed,
      affected: affectedPaths(tree),
      hitsByPath: hitsByPath(tree),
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
      const kinds = KINDS.filter((kind) => affected[kind].has(path));
      if (kinds.length > 0) changedFiles.push({ path, kinds });
      addHits(hits, state.hitsByPath.get(path) ?? {});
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
   * @param withEdit 個別編集を適用する
   * @returns 書き換え結果
   */
  private rewriteMetadataOf(state: CommitState, withEdit: boolean): MetadataRewrite {
    const { recipe } = this.input;
    return rewriteMetadata(state.parsed, {
      messageRules: this.messageRules,
      personRules: this.personRules,
      lookupHash: recipe.rewriteCommitHashesInMessages ? (token) => this.lookupHash(token) : null,
      edit: withEdit ? recipe.commitEdits[state.sha] : undefined,
    });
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
    return hashGitObject('commit', buildCommitObject(parsed, { tree, parents, metadata }));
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
    base: Pick<PlannedCommit, 'changes' | 'direct' | 'changedFiles'>,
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
   */
  private async planSingle(state: CommitState): Promise<void> {
    const { parsed, sha } = state;
    const mapping = mapParents(parsed.parents, (parent) => this.entry(parent).mapsTo, this.isAncestor);
    const touch = await this.directTouch(state);
    const metadata = this.rewriteMetadataOf(state, true);
    const context = this.parentContext(parsed.parents, mapping);
    const parentsSame = this.parentsUnchanged(parsed.parents, mapping);
    const base = this.changeSummary(touch, metadata.changed, !parentsSame, mapping.trimmed, metadata.directlyChanged);
    this.collector.addCommitHits({ ...touch.hits, ...metadata.hits });
    const drop = shouldDrop({
      keep: this.input.recipe.emptyCommitPolicy === 'keep',
      parentCount: mapping.parents.length,
      newTree: state.newTree,
      ...context,
      originallyEmpty: this.originallyEmpty(state),
    });
    if (drop) {
      this.recordDropped(sha, mapping, base);
      return;
    }
    this.collector.addUnresolved(sha, metadata.unresolved);
    const reused = !state.treeChanged && parentsSame && !metadata.changed && !parsed.signed;
    this.entries.set(sha, {
      origSha: sha,
      index: this.indexOf.get(sha) as number,
      outcome: reused ? 'reused' : 'rewritten',
      mapsTo: sha,
      newSha: reused ? sha : this.predictSha(parsed, state.newTree, mapping, metadata.metadata),
      newTreeSha: state.newTree,
      newParents: mapping.parents,
      becameNonMerge: mapping.becameNonMerge,
      signatureDropped: parsed.signed,
      ...base,
    });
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
  ): Pick<PlannedCommit, 'changes' | 'direct' | 'changedFiles'> {
    const has = (kind: ChangedFileKind): boolean => touch.changedFiles.some((file) => file.kinds.includes(kind));
    const changes = {
      deletions: has('deleted'),
      paths: has('renamed'),
      content: has('content'),
      metadata,
      parents,
      degenerateParentsTrimmed: trimmed,
    };
    return {
      changes,
      direct: changes.deletions || changes.paths || changes.content || directMetadata,
      changedFiles: touch.changedFiles,
    };
  }

  /**
   * 1. 処理名: 統合後メタデータの決定
   * 2. 処理概要: 引き継ぎ元（既定は最終コミット）の人物行と、指定メッセージ（既定は各メッセージの連結）を組み合わせ、
   *    最終コミットの個別編集を適用する。
   * 3. 実装理由: Squash の統合後メタデータ規則（docs/domain.md 3.2 の 5）を実装するため。
   * @param group Squash グループ
   * @param rewrites 構成コミットごとのメタデータ書き換え結果
   * @returns 統合後のメタデータ
   */
  private squashMetadata(group: SquashGroup, rewrites: readonly MetadataRewrite[]): CommitMetadata {
    const directive = this.input.recipe.squashes.find((squash) => squash.commit === group.final);
    const source = (directive?.metadataFrom === 'A' ? rewrites[0] : rewrites.at(-1)) as MetadataRewrite;
    const message =
      typeof directive?.message === 'string'
        ? Buffer.from(directive.message, 'utf8')
        : joinMessages(rewrites.map((rewrite) => rewrite.metadata.message));
    const merged = { author: source.metadata.author, committer: source.metadata.committer, message };
    return applyMetadataEdit(merged, this.input.recipe.commitEdits[group.final]);
  }

  /**
   * 1. 処理名: Squash グループの計画
   * 2. 処理概要: 構成コミットを1つの統合後コミットにまとめる。親は起点の親、ツリーは最終コミットのツリーとし、
   *    差分ゼロなら空コミット設定に従ってドロップする（全構成コミットが元から空なら保持）。
   * 3. 実装理由: 連続コミット統合（docs/domain.md 3.2・3.3）の結果を予測するため。
   * @param group Squash グループ
   */
  private async planSquash(group: SquashGroup): Promise<void> {
    const members = group.members.map((sha) => this.states.get(sha) as CommitState);
    const first = members[0] as CommitState;
    const final = members.at(-1) as CommitState;
    const mapping = mapParents(first.parsed.parents, (parent) => this.entry(parent).mapsTo, this.isAncestor);
    const touches: DirectTouch[] = [];
    for (const member of members) touches.push(await this.directTouch(member));
    const rewrites = members.map((member) => this.rewriteMetadataOf(member, false));
    const metadata = this.squashMetadata(group, rewrites);
    const merged: DirectTouch = { changedFiles: touches.flatMap((touch) => touch.changedFiles), hits: {} };
    for (const item of [...touches, ...rewrites]) addHits(merged.hits, item.hits);
    this.collector.addCommitHits(merged.hits);
    const base = this.changeSummary(merged, true, true, false, true);
    const drop = shouldDrop({
      keep: this.input.recipe.emptyCommitPolicy === 'keep',
      parentCount: mapping.parents.length,
      newTree: final.newTree,
      ...this.parentContext(first.parsed.parents, mapping),
      originallyEmpty: members.every((member) => this.originallyEmpty(member)),
    });
    if (drop) {
      for (const member of members) this.recordDropped(member.sha, mapping, base);
      return;
    }
    for (const rewrite of rewrites) this.collector.addUnresolved(group.final, rewrite.unresolved);
    const newSha = this.predictSha(final.parsed, final.newTree, mapping, metadata);
    for (const member of members) {
      this.entries.set(member.sha, {
        origSha: member.sha,
        index: this.indexOf.get(member.sha) as number,
        outcome: member === final ? 'squash_result' : 'squashed_into_next',
        mapsTo: group.final,
        newSha,
        newTreeSha: final.newTree,
        newParents: mapping.parents,
        becameNonMerge: false,
        signatureDropped: member.parsed.signed,
        ...base,
      });
    }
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
 * 1. 処理名: 検証対象コミットの選択
 * 2. 処理概要: 新しいコミットを生成する計画済みコミットのうち、検証モードに該当するものをトポロジカル順で返す。
 *    有効な検証タスクがなければ対象なしとする。
 * 3. 実装理由: 4つの検証対象モード（docs/specs/verification-tasks.md 第2節）の判定を1か所にまとめるため。
 * @param plan リプレイ計画
 * @param config 検証設定
 * @returns 検証対象の元コミット SHA
 */
export function selectVerificationTargets(plan: ReplayPlan, config: VerificationConfig): Sha[] {
  if (!config.tasks.some((task) => task.enabled)) return [];
  const manual = new Set(config.manualSelection);
  const predicates: Record<VerificationConfig['mode'], (commit: PlannedCommit) => boolean> = {
    impacted_and_descendants: (commit) => commit.outcome !== 'reused',
    directly_modified_only: (commit) => commit.direct,
    all_commits: () => true,
    manual_selection: (commit) => manual.has(commit.origSha),
  };
  const producesCommit = (commit: PlannedCommit): boolean =>
    commit.outcome !== 'dropped_empty' && commit.outcome !== 'squashed_into_next';
  return plan.commits
    .filter((commit) => producesCommit(commit) && predicates[config.mode](commit))
    .map((commit) => commit.origSha);
}
