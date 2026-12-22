import { setImmediate as yieldToEvents } from 'node:timers/promises';
import type {
  DryRunProgress,
  DryRunResult,
  DryRunTotals,
  PathSearchRequest,
  PathSearchResult,
  PlannedCommit,
  PlanWarning,
  RefMapEntry,
  RewriteRecipe,
  Sha,
} from '@shared/types';
import { type DagCommit, topologicalSort } from '../domain/dag';
import type { GitObject, ObjectSink } from '../domain/git-object';
import { parseNameOnlyOutput, searchPaths } from '../domain/path-search';
import { type RecipeError, type RecipeValidation, validateRecipe } from '../domain/recipe-validation';
import { planReplay, type ReplayPlan, selectVerificationTargets } from '../domain/replay-planner';
import { isRecipeEditable } from '../domain/session-state';
import type { SquashRefWarning } from '../domain/squash';
import { CatFileBatch } from '../infra/cat-file-batch';
import type { GitCli } from '../infra/git-cli';
import { type RefsSnapshot, readDag, readRefsSnapshot } from '../infra/mirror-repo';
import type { OpenedWorkspace } from './workspace-service';

/** 計画操作のエラー種別。 */
export type PlanErrorCode = 'NOT_EDITABLE' | 'REVISION_CONFLICT' | 'INVALID_RECIPE';

/**
 * 1. 処理名: 計画操作エラー
 * 2. 処理概要: レシピ保存・Dry-Run の拒否理由（状態・版数競合・検証エラー）を表す例外。
 * 3. 実装理由: GUI / MCP が拒否理由と検証エラーの一覧を表示できるようにするため。
 */
export class PlanError extends Error {
  /**
   * 1. 処理名: 計画操作エラー生成
   * 2. 処理概要: 種別・メッセージ・検証エラー一覧からエラーを生成する。
   * 3. 実装理由: 検証エラーの詳細を呼び出し側へ渡すため。
   * @param code エラー種別
   * @param message メッセージ
   * @param errors レシピの検証エラー
   */
  constructor(
    readonly code: PlanErrorCode,
    message: string,
    readonly errors: RecipeError[] = [],
  ) {
    super(message);
    this.name = 'PlanError';
  }
}

/** PlanService の依存。 */
export interface PlanServiceDeps {
  git: GitCli;
  workspace: OpenedWorkspace;
  predictIntegration?: (
    result: DryRunResult,
    objects: Map<Sha, GitObject>,
    recipe: RewriteRecipe,
    signal?: AbortSignal,
  ) => Promise<void>;
}

/** ミラーから読んだリポジトリの情報。 */
export interface RepositoryInfo {
  dag: Map<Sha, DagCommit>;
  refs: RefsSnapshot;
  refsByCommit: Map<Sha, string[]>;
}

/** ドライランの停止と進捗通知。 */
export interface DryRunOptions {
  signal?: AbortSignal;
  onProgress?: (progress: DryRunProgress) => void;
}

const HEADS = 'refs/heads/';
const TAGS = 'refs/tags/';

/**
 * 1. 処理名: コミット → 参照の索引
 * 2. 処理概要: ブランチ先端とコミットを指すタグを、コミットごとの参照名一覧にまとめる。
 * 3. 実装理由: Squash で参照が移動する警告に使うため。
 * @param refs 参照スナップショット
 * @returns コミット → 参照名一覧
 */
function indexRefsByCommit(refs: RefsSnapshot): Map<Sha, string[]> {
  const index = new Map<Sha, string[]>();
  const add = (sha: Sha, ref: string): void => {
    index.set(sha, [...(index.get(sha) ?? []), ref]);
  };
  for (const [branch, sha] of Object.entries(refs.heads)) add(sha, `${HEADS}${branch}`);
  for (const tag of refs.tags) if (tag.targetType === 'commit') add(tag.targetSha, `${TAGS}${tag.name}`);
  return index;
}

/**
 * 1. 処理名: 参照警告の作成
 * 2. 処理概要: 参照の一覧が空でなければ警告を1件作る。
 * 3. 実装理由: 参照に関する警告を種別ごとに1件へまとめるため。
 * @param code 警告種別
 * @param refs 参照名一覧
 * @returns 警告（0件または1件）
 */
function refWarning(code: PlanWarning['code'], refs: readonly string[]): PlanWarning[] {
  return refs.length === 0 ? [] : [{ code, severity: 'warning', refs: [...refs] }];
}

/**
 * 1. 処理名: Squash の参照移動警告の変換
 * 2. 処理概要: Squash 検証の参照移動警告を Dry-Run の警告形式へ変換する。
 * 3. 実装理由: Plan 画面で他の警告と同じ一覧に表示するため。
 * @param warning Squash の参照移動警告
 * @returns Dry-Run の警告
 */
function squashWarning(warning: SquashRefWarning): PlanWarning {
  return {
    code: 'REFS_WILL_MOVE',
    severity: 'warning',
    commit: warning.commit,
    refs: warning.refs,
    movesTo: warning.movesTo,
  };
}

/**
 * 1. 処理名: 件数の集計
 * 2. 処理概要: 計画済みコミットを結果の種別と直接変更の有無で数える。
 * 3. 実装理由: Dry-Run の「直接変更コミット数 / 子孫波及コミット数」等を表示するため。
 * @param commits 計画済みコミット
 * @returns 件数
 */
function countTotals(commits: readonly PlannedCommit[]): DryRunTotals {
  const count = (predicate: (commit: PlannedCommit) => boolean): number => commits.filter(predicate).length;
  const produces = (commit: PlannedCommit): boolean =>
    commit.outcome === 'rewritten' || commit.outcome === 'squash_result';
  return {
    commits: commits.length,
    direct: count((commit) => produces(commit) && commit.direct),
    propagated: count((commit) => produces(commit) && !commit.direct),
    reused: count((commit) => commit.outcome === 'reused'),
    dropped: count((commit) => commit.outcome === 'dropped_empty'),
    squashed: count((commit) => commit.outcome === 'squashed_into_next'),
  };
}

/**
 * 1. 処理名: コミット解析の進捗通知
 * 2. 処理概要: 最初と最後のコミット、および100msごとに処理件数を通知する。
 * 3. 実装理由: 高速に連続する処理でも IPC を詰まらせず、途中停止を受け付けるため。
 * @param total 対象コミット数
 * @param options ドライランの進捗通知と停止要求
 * @returns コミットごとの処理
 */
function reportCommitProgress(total: number, options: DryRunOptions): (processed: number) => Promise<void> {
  const { signal, onProgress } = options;
  let lastReport = performance.now();
  return async (processed) => {
    signal?.throwIfAborted();
    const now = performance.now();
    if (processed === 1 || processed === total || now - lastReport >= 100) {
      lastReport = now;
      onProgress?.({ phase: 'analyzing', processed, total });
      await yieldToEvents();
      signal?.throwIfAborted();
    }
  };
}

/**
 * 1. 処理名: 計画サービス
 * 2. 処理概要: ソースミラーの DAG・参照を読み、編集レシピの検証・保存と Dry-Run（影響範囲・警告・参照移動の予測）を行う。
 * 3. 実装理由: リプレイ開始前に結果を予測し、不正なレシピでの開始を防ぐため（docs/specs/rewrite-rules-and-plan.md）。
 */
export class PlanService {
  private readonly predictedObjects = new WeakMap<DryRunResult, Map<Sha, GitObject>>();
  private readonly repositories = new Map<string, Promise<RepositoryInfo>>();
  private historyPaths: Promise<string[]> | null = null;

  /**
   * 1. 処理名: 計画サービスの生成
   * 2. 処理概要: git と対象ワークスペースを保持する。
   * 3. 実装理由: ワークスペースごとにミラーの情報を読み込んで再利用するため。
   * @param deps 依存
   */
  constructor(private readonly deps: PlanServiceDeps) {}

  /**
   * 1. 処理名: リポジトリ情報の取得
   * 2. 処理概要: ミラーの DAG と参照を読み、以降は同じ結果を返す。
   * 3. 実装理由: ミラーは取り込み後に変化しないため、検証・Dry-Run のたびに読み直さないようにするため。
   * @param mirror 読み取り先のミラー
   * @returns リポジトリ情報
   */
  private loadRepository(mirror = this.deps.workspace.layout.sourceMirror): Promise<RepositoryInfo> {
    const cached = this.repositories.get(mirror);
    if (cached) return cached;
    const pending = (async () => {
      const [dag, refs] = await Promise.all([readDag(this.deps.git, mirror), readRefsSnapshot(this.deps.git, mirror)]);
      return { dag, refs, refsByCommit: indexRefsByCommit(refs) };
    })();
    this.repositories.set(mirror, pending);
    void pending.catch(() => this.repositories.delete(mirror));
    return pending;
  }

  /**
   * 1. 処理名: ドライラン用のリポジトリ情報取得
   * 2. 処理概要: 共有する履歴の読み込みを待つ。停止された場合はドライランの待機だけを解除する。
   * 3. 実装理由: 履歴グラフやレシピ検証と共有する読み込みを停止しないため。
   * @param signal 停止要求
   * @returns リポジトリ情報
   */
  private async waitForRepository(signal?: AbortSignal): Promise<RepositoryInfo> {
    signal?.throwIfAborted();
    if (!signal) return this.loadRepository();
    let onAbort: (() => void) | undefined;
    const interrupted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      return await Promise.race([this.loadRepository(), interrupted]);
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  /**
   * 1. 処理名: ミラーのリポジトリ情報
   * 2. 処理概要: ソースミラーの DAG・参照スナップショット・コミット別の参照名を返す（初回のみ読み込む）。
   * 3. 実装理由: 履歴グラフの表示に、計画と同じ DAG・参照を使うため。
   * @param mirror 読み取り先。省略時は主編集元
   * @returns リポジトリ情報
   */
  repositoryInfo(mirror?: string): Promise<RepositoryInfo> {
    return this.loadRepository(mirror);
  }

  /**
   * 1. 処理名: 履歴内のパスの検索
   * 2. 処理概要: ソースミラーの全参照の履歴に一度でも現れたファイルのパスから、検索語に一致するものを返す。
   *    パスの一覧は初回のみ読み込む（読み込みに失敗したら次回読み直す）。
   * 3. 実装理由: 履歴内の全ファイルから削除対象を探せるようにするため（docs/specs/gui-views.md 2.2）。
   * @param request 検索語と上限件数
   * @returns 検索結果
   */
  async searchPaths(request: PathSearchRequest): Promise<PathSearchResult> {
    this.historyPaths ??= this.readHistoryPaths();
    const pending = this.historyPaths;
    pending.catch(() => {
      if (this.historyPaths === pending) this.historyPaths = null;
    });
    return searchPaths(await pending, request);
  }

  /**
   * 1. 処理名: 履歴内のパスの読み込み
   * 2. 処理概要: 全参照の履歴で追加されたファイルのパス（マージで持ち込まれたものを含む、改名は検出しない）を読む。
   * 3. 実装理由: 一度でも存在したパスはいずれかのコミットで追加されているため、追加の記録だけで全パスを得られるため。
   * @returns パスの一覧（昇順）
   */
  private async readHistoryPaths(): Promise<string[]> {
    const output = await this.deps.git.runText(
      ['log', '--all', '--no-renames', '-m', '--diff-filter=A', '--format=', '--name-only', '-z'],
      { cwd: this.deps.workspace.layout.sourceMirror },
    );
    return parseNameOnlyOutput(output);
  }

  /**
   * 1. 処理名: リプレイ順の算出
   * 2. 処理概要: レシピの選択ブランチ（未知のブランチは除く）から、リプレイ計画と同じトポロジカル順を返す。
   * 3. 実装理由: 履歴グラフの行順をリプレイ計画の逆順にそろえるため（docs/domain.md 6.1）。
   * @param recipe 編集レシピ
   * @returns 元コミットのトポロジカル順（親が先）
   */
  async order(recipe: RewriteRecipe): Promise<Sha[]> {
    const repository = await this.loadRepository();
    const tips = recipe.selectedBranches.flatMap((branch) => {
      const tip = repository.refs.heads[branch];
      return tip === undefined ? [] : [tip];
    });
    return topologicalSort(repository.dag, tips);
  }

  /**
   * 1. 処理名: レシピの検証
   * 2. 処理概要: ミラーのブランチ・DAG に対してレシピを検証する。
   * 3. 実装理由: Plan 画面の入力中の検証表示と、保存・Dry-Run 前の検査に使うため。
   * @param recipe 編集レシピ（省略時は保存済みのレシピ）
   * @returns 検証結果
   */
  async validate(recipe: RewriteRecipe = this.deps.workspace.store.current.recipe): Promise<RecipeValidation> {
    const repository = await this.loadRepository();
    return validateRecipe(recipe, {
      heads: repository.refs.heads,
      commits: repository.dag,
      refsByCommit: repository.refsByCommit,
    });
  }

  /**
   * 1. 処理名: レシピの保存
   * 2. 処理概要: PLANNING 状態・版数の一致・検証エラーなしを確認し、版数を1つ進めて保存する。
   * 3. 実装理由: GUI と MCP からの同時編集で変更が失われないよう版数で競合を検出し、不正なレシピを保存しないため。
   * @param recipe 保存するレシピ（版数は無視する）
   * @param baseRevision 編集の基にした版数
   * @returns 保存したレシピ
   */
  async saveRecipe(recipe: RewriteRecipe, baseRevision: number): Promise<RewriteRecipe> {
    const { store } = this.deps.workspace;
    if (!isRecipeEditable(store.current.state)) {
      throw new PlanError('NOT_EDITABLE', `状態 ${store.current.state} ではレシピを編集できません`);
    }
    if (store.current.recipe.revision !== baseRevision) {
      throw new PlanError(
        'REVISION_CONFLICT',
        'レシピが他の操作で更新されています。最新のレシピを読み込み直してください',
      );
    }
    const validation = await this.validate(recipe);
    if (validation.errors.length > 0) {
      throw new PlanError('INVALID_RECIPE', 'レシピにエラーがあります', validation.errors);
    }
    const saved = { ...recipe, revision: baseRevision + 1 };
    await store.update((session) => ({ ...session, recipe: saved }));
    return saved;
  }

  /**
   * 1. 処理名: Dry-Run
   * 2. 処理概要: レシピを検証し、対象コミットをトポロジカル順に計画して、件数・警告・参照移動・検証対象を返す。
   *    ミラーは読み取るだけで、出力リポジトリ・ワークスペースのファイルは変更しない。
   * 3. 実装理由: リプレイ前に影響範囲と警告を確認できるようにするため（docs/specs/rewrite-rules-and-plan.md 第3節）。
   * @param recipe 編集レシピ（省略時は保存済みのレシピ）
   * @param options 停止要求と進捗通知
   * @returns Dry-Run 結果
   */
  async dryRun(
    recipe: RewriteRecipe = this.deps.workspace.store.current.recipe,
    options?: DryRunOptions,
  ): Promise<DryRunResult> {
    const signal = options?.signal;
    options?.onProgress?.({ phase: 'preparing' });
    const repository = await this.waitForRepository(signal);
    signal?.throwIfAborted();
    const validation = await this.validate(recipe);
    if (validation.errors.length > 0) {
      throw new PlanError('INVALID_RECIPE', 'レシピにエラーがあります', validation.errors);
    }
    const tips = recipe.selectedBranches.map((branch) => repository.refs.heads[branch] as Sha);
    const order = topologicalSort(repository.dag, tips);
    const objects = new Map<Sha, GitObject>();
    options?.onProgress?.({ phase: 'analyzing', processed: 0, total: order.length });
    const plan = await this.runPlan(
      order,
      recipe,
      validation,
      {
        add: (type, sha, content) => objects.set(sha, { type, content }),
      },
      options,
    );
    options?.onProgress?.({ phase: 'summarizing' });
    if (options) await yieldToEvents();
    signal?.throwIfAborted();
    const refs = this.predictRefs(recipe, repository.refs, validation.included, plan);
    const warnings = [...plan.warnings, ...validation.squash.warnings.map(squashWarning), ...refs.warnings];
    const result: DryRunResult = {
      recipeRevision: recipe.revision,
      totals: countTotals(plan.commits),
      commits: plan.commits,
      deletedPaths: plan.deletedPaths,
      ruleHits: plan.ruleHits,
      warnings,
      refMap: refs.refMap,
      verificationTargets: selectVerificationTargets(plan, this.deps.workspace.store.current.verification),
      blocked: warnings.some((warning) => warning.severity === 'error'),
    };
    this.predictedObjects.set(result, objects);
    await this.deps.predictIntegration?.(result, objects, recipe, signal);
    return result;
  }

  /**
   * 予測で生成したオブジェクトをメモリから取得する。元からあるものは呼び出し側でミラーを読む。
   * @param result 対応する Dry-Run の結果
   * @param sha オブジェクト ID
   * @returns 予測オブジェクト
   */
  predictedObject(result: DryRunResult, sha: Sha): GitObject | undefined {
    return this.predictedObjects.get(result)?.get(sha);
  }

  /**
   * 1. 処理名: 計画の実行
   * 2. 処理概要: ミラーに常駐 cat-file を起動して計画を行い、終了後にプロセスを閉じる。
   * 3. 実装理由: 大量のオブジェクト読み出しを1プロセスで行い、失敗時もプロセスを残さないため。
   * @param order 対象コミット（トポロジカル順）
   * @param recipe 編集レシピ
   * @param validation レシピの検証結果
   * @param sink 予測オブジェクトの保存先
   * @param options 停止要求と進捗通知
   * @returns リプレイ計画
   */
  private async runPlan(
    order: Sha[],
    recipe: RewriteRecipe,
    validation: RecipeValidation,
    sink: ObjectSink,
    options?: DryRunOptions,
  ): Promise<ReplayPlan> {
    const signal = options?.signal;
    signal?.throwIfAborted();
    const reader = CatFileBatch.start(this.deps.git, this.deps.workspace.layout.sourceMirror, signal);
    const onStep = options && reportCommitProgress(order.length, options);
    try {
      try {
        return await planReplay({ reader, order, recipe, squashGroups: validation.squash.groups, sink, onStep });
      } finally {
        await reader.close();
      }
    } catch (error) {
      signal?.throwIfAborted();
      throw error;
    }
  }

  /**
   * 1. 処理名: 参照の移動予測
   * 2. 処理概要: 選択ブランチと対象コミットを指すタグの移動先を予測し、付け替え対象外・出力されない参照を警告する。
   * 3. 実装理由: 付け替え規則（docs/domain.md 2.4）の結果を Dry-Run で示すため。
   * @param recipe 編集レシピ
   * @param refs 参照スナップショット
   * @param included 対象コミット
   * @param plan リプレイ計画
   * @returns 参照の移動予測と警告
   */
  private predictRefs(
    recipe: RewriteRecipe,
    refs: RefsSnapshot,
    included: ReadonlySet<Sha>,
    plan: ReplayPlan,
  ): { refMap: RefMapEntry[]; warnings: PlanWarning[] } {
    const entry = (ref: string, from: Sha): RefMapEntry => ({ ref, from, to: plan.byOrig.get(from)?.newSha ?? null });
    const commitTags = refs.tags.filter((tag) => tag.targetType === 'commit');
    const refMap = [
      ...recipe.selectedBranches.map((branch) => entry(`${HEADS}${branch}`, refs.heads[branch] as Sha)),
      ...commitTags
        .filter((tag) => included.has(tag.targetSha))
        .map((tag) => entry(`${TAGS}${tag.name}`, tag.targetSha)),
    ];
    const warnings = [
      ...refWarning(
        'TAG_NOT_COMMIT',
        refs.tags.filter((tag) => tag.targetType !== 'commit').map((tag) => `${TAGS}${tag.name}`),
      ),
      ...refWarning(
        'TAG_OUTSIDE_SELECTION',
        commitTags.filter((tag) => !included.has(tag.targetSha)).map((tag) => `${TAGS}${tag.name}`),
      ),
      ...refWarning('REF_EXCLUDED', refs.otherRefs),
      ...refWarning(
        'REF_DROPPED',
        refMap.filter((item) => item.to === null).map((item) => item.ref),
      ),
    ];
    return { refMap, warnings };
  }
}
