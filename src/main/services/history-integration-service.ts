import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, realpath, rename, rm } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import type { CommitMapRecord, DryRunResult, RefMapEntry, RewriteRecipe } from '@shared/types';
import type { IntegrationPreview } from '@shared/types/history';
import {
  type HistoryIntegrationRequest,
  type IntegrationSource,
  type SavedHistoryIntegration,
  sameIntegrationRequest,
  usesAddedBase,
} from '@shared/types/integration';
import type { GitObject } from '../domain/git-object';
import type { ReplayPlan } from '../domain/replay-planner';
import { ADDITIONAL_MIRRORS_DIR, additionalSourceMirror, integrationDirectoryId } from '../domain/workspace-layout';
import type { GitCli } from '../infra/git-cli';
import {
  importIntegrationBranch,
  type PreparedIntegration,
  prepareHistoryIntegration,
  publishHistoryIntegration,
  recordIntegrationObjects,
} from '../infra/history-integration';
import { isShallowRepository, readObjectFormat, readRefsSnapshot } from '../infra/mirror-repo';
import { ObjectWriter } from '../infra/object-writer';
import { OutputRepo } from '../infra/output-repo';
import { verifyIntegration } from './integration-verification';
import type { VerificationRunnerDeps } from './verification-runner';
import type { OpenedWorkspace } from './workspace-service';

const PLANS = '.integration-plans';
const HEADS = 'refs/heads/';
const ADDED_TAIL = 'added-tail';
const PRIMARY_INSERT = 'primary-insert';

/**
 * 1. 処理名: B のルール適用結果の集計
 * 2. 処理概要: B の削除件数、置換ヒット数、警告を通常の予測に加える。
 * 3. 実装理由: ルールの結果を両リポジトリで確認できるようにするため。
 * @param result 通常のドライラン結果
 * @param added B の適用結果
 * @returns B の編集後 ID と元 ID の対応
 */
function reportAddedRules(result: DryRunResult, added?: ReplayPlan): Map<string, string> {
  if (!added) return new Map();
  const paths = new Map(result.deletedPaths.map((entry) => [entry.path, entry]));
  for (const entry of added.deletedPaths) {
    const known = paths.get(entry.path);
    paths.set(entry.path, {
      ...entry,
      commits: entry.commits + (known?.commits ?? 0),
      ruleIds: [...new Set([...(known?.ruleIds ?? []), ...entry.ruleIds])],
    });
  }
  result.deletedPaths = [...paths.values()].sort((a, b) => a.path.localeCompare(b.path));
  for (const [id, hit] of Object.entries(added.ruleHits)) {
    const known = result.ruleHits[id];
    result.ruleHits[id] = {
      commits: hit.commits + (known?.commits ?? 0),
      occurrences: hit.occurrences + (known?.occurrences ?? 0),
    };
  }
  result.warnings.push(...added.warnings);
  return new Map(added.commits.flatMap(({ origSha, newSha }) => (newSha ? [[newSha, origSha]] : [])));
}

/** A の予測または確定済み履歴。 */
interface IntegrationPrimary {
  repo: string;
  heads: Record<string, string>;
  mapped: ReadonlyMap<string, string | null>;
}

/**
 * 1. 処理名: 予測コミットの解決
 * 2. 処理概要: 元の行の識別子を A の予測または確定コミットに変換する。
 * 3. 実装理由: Squash や手動変更後も接続位置を対応付けるため。
 * @param primary A の履歴
 * @param sha 元コミットの識別子
 * @returns 編集後のコミットID
 */
function predictedSha(primary: IntegrationPrimary, sha: string): string {
  const mapped = primary.mapped.get(sha);
  if (!mapped) throw new Error('A の指定コミットが予測にありません。予測から選び直してください');
  return mapped;
}

/**
 * 1. 処理名: 履歴の参照解決
 * 2. 処理概要: 保存済みのブランチ先端を取得する。
 * 3. 実装理由: 実行時に入力リポジトリを再取得しないため。
 * @param heads 登録時のブランチ先端
 * @param branch ブランチ名
 * @returns コミットID
 */
function branchTip(heads: Record<string, string>, branch: string): string {
  if (!Object.hasOwn(heads, branch)) throw new Error('選択した編集元にブランチがありません');
  return heads[branch] as string;
}

/**
 * 1. 処理名: ブランチ名の衝突判定
 * 2. 処理概要: 大文字小文字と名前空間の重なりを検出する。
 * 3. 実装理由: Windows で既存ブランチと併存できる名前を案内するため。
 * @param existing 既存ブランチ名
 * @param candidate 出力ブランチ名
 * @returns 名前が重なる場合は true
 */
function branchNamesOverlap(existing: string, candidate: string): boolean {
  const a = existing.toLowerCase();
  const b = candidate.toLowerCase();
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/**
 * 1. 処理名: つなぎ方の検査
 * 2. 処理概要: 末尾追加または途中挿入の境界をブランチの先端と照合する。
 * 3. 実装理由: 末尾と途中を取り違えて出力範囲を失わないようにするため。
 * @param request 履歴統合の設定
 * @param heads 先に残すリポジトリのブランチ先端
 */
function validatePlacement(request: HistoryIntegrationRequest, heads: Record<string, string>): void {
  const { mode, base, continueThrough, branch } = request;
  if (!request.targetBranch && Object.keys(heads).some((name) => branchNamesOverlap(name, branch))) {
    throw new Error('先に残すリポジトリで使用されていない出力ブランチ名を指定してください');
  }
  const tips = Object.values(heads);
  if ((mode === 'primary-tail' || mode === ADDED_TAIL) && !tips.includes(base)) {
    throw new Error('末尾への追加では、先に残すブランチの先端を選んでください');
  }
  if (mode === PRIMARY_INSERT && (!continueThrough || base === continueThrough || !tips.includes(continueThrough))) {
    throw new Error('挿入位置より後にある A のブランチ先端を選んでください');
  }
}

/**
 * 1. 処理名: 既存ブランチの先端照合
 * 2. 処理概要: 指定した接続範囲が統合先の予測先端を含むことを確認する。
 * 3. 実装理由: 選択したブランチの後続を意図せず切り捨てないため。
 * @param request 統合設定
 * @param heads 予測ブランチ先端
 * @param base 接続位置
 * @param range 取り込み範囲
 * @param range.tip 取り込む先端
 * @param range.continueThrough 挿入後に残す A の先端
 */
function validateTargetTip(
  request: HistoryIntegrationRequest,
  heads: Record<string, string>,
  base: string,
  range: { tip: string; continueThrough?: string },
): void {
  if (!request.targetBranch) return;
  const tip = branchTip(heads, request.targetBranch);
  const selected = usesAddedBase(request.mode) ? range.tip : (range.continueThrough ?? base);
  if (selected !== tip) throw new Error('統合先に選んだ A の予測ブランチの先端を指定してください');
}

/**
 * 1. 処理名: 出力先の存在確認
 * 2. 処理概要: ファイルシステムの未作成とアクセス失敗を区別する。
 * 3. 実装理由: アクセスできない既存の出力を新規出力として扱わないため。
 * @param path 出力先
 * @returns 存在すれば true
 */
async function outputExists(path: string): Promise<boolean> {
  try {
    const entry = await lstat(path);
    if (!entry.isDirectory()) throw new Error('統合出力先が通常のディレクトリではありません');
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * 1. 処理名: アプリ作業ディレクトリの実体確認
 * 2. 処理概要: 作成した作業パスがリンクで置き換わっていないことを確認する。
 * 3. 実装理由: 移動や再帰削除の対象をワークスペース内に限定するため。
 * @param path 実体の絶対パス
 * @returns 検証済みパス
 */
async function checkedDirectory(path: string): Promise<string> {
  if ((await realpath(path)) !== path) throw new Error('履歴統合の作業領域がリンクへ変更されています');
  return path;
}

/**
 * 1. 処理名: 作業ディレクトリの削除
 * 2. 処理概要: 今回作成した一時領域を確認して片付ける。
 * 3. 実装理由: 失敗時に登録済み入力や既存出力へ影響させないため。
 * @param path 今回作成した作業ディレクトリ
 */
async function removeTemporary(path: string): Promise<void> {
  if (await outputExists(path)) await rm(await checkedDirectory(path), { recursive: true, force: true });
}

/**
 * 1. 処理名: 履歴統合サービス
 * 2. 処理概要: 計画中の編集元登録、履歴閲覧、統合計画保存、出力を扱う。
 * 3. 実装理由: 読み取り専用ミラーと統合作業の書き込み先を一箇所で管理するため。
 */
export class HistoryIntegrationService {
  /**
   * 1. 処理名: 履歴統合サービスの生成
   * 2. 処理概要: 操作対象のワークスペースと Git CLI を受け取る。
   * 3. 実装理由: 開いている計画の範囲内に操作を限定するため。
   * @param git Git CLI
   * @param workspace 操作対象
   * @param verification 検証の実行環境
   */
  constructor(
    private readonly git: GitCli,
    private readonly workspace: OpenedWorkspace,
    private readonly verification: Pick<VerificationRunnerDeps, 'killer' | 'platform' | 'newId'>,
  ) {}

  /**
   * 1. 処理名: 編集元の追加
   * 2. 処理概要: 独立したローカルミラーを作り、検査してから登録する。
   * 3. 実装理由: 失敗しても既存の編集元やプランに影響させないため。
   * @param path ローカルリポジトリのパス
   * @returns 追加した編集元
   */
  async addSource(path: string): Promise<IntegrationSource> {
    this.expectPlanning();
    if (!isAbsolute(path)) throw new Error('ローカルリポジトリの絶対パスを指定してください');
    const sourcePath = await realpath(path);
    const root = await this.workspaceDirectory(ADDITIONAL_MIRRORS_DIR);
    const id = randomUUID();
    const target = join(root, id);
    const temporary = await mkdtemp(join(root, 'import-'));
    try {
      await this.git.run(['clone', '--mirror', '--no-hardlinks', '--dissociate', '--', sourcePath, temporary], {
        cwd: root,
      });
      const source = await this.inspectMirror(temporary, id, basename(sourcePath));
      await rename(await checkedDirectory(temporary), target);
      await this.registerSource(source, target);
      return source;
    } finally {
      await removeTemporary(temporary);
    }
  }

  /**
   * 1. 処理名: ミラーの検査
   * 2. 処理概要: 完全な SHA-1 履歴のブランチを取得する。
   * 3. 実装理由: ターゲットと同じツリーIDを保持する前提を検査するため。
   * @param mirror 作成済みミラー
   * @param id 登録する編集元ID
   * @param name 表示名
   * @returns 登録用情報
   */
  private async inspectMirror(mirror: string, id: string, name: string): Promise<IntegrationSource> {
    const [format, shallow, refs] = await Promise.all([
      readObjectFormat(this.git, mirror),
      isShallowRepository(this.git, mirror),
      readRefsSnapshot(this.git, mirror),
    ]);
    if (format !== 'sha1' || shallow) throw new Error('完全な SHA-1 履歴のリポジトリを指定してください');
    if (Object.keys(refs.heads).length === 0) throw new Error('編集元にブランチがありません');
    return { id, name, heads: refs.heads };
  }

  /**
   * 1. 処理名: ミラーの登録
   * 2. 処理概要: ミラー情報を保存し、保存失敗時は今回のミラーを除去する。
   * 3. 実装理由: セッションから参照できない追加ミラーを残さないため。
   * @param source 登録する編集元
   * @param target 今回の追加先
   */
  private async registerSource(source: IntegrationSource, target: string): Promise<void> {
    try {
      await this.workspace.store.update((session) => ({
        ...session,
        additionalSources: [...(session.additionalSources ?? []), source],
      }));
    } catch (error) {
      await removeTemporary(target);
      throw error;
    }
  }

  /**
   * 1. 処理名: 追加編集元の削除
   * 2. 処理概要: ミラーを退避してから登録と依存する統合設定を削除する。
   * 3. 実装理由: 保存失敗時に元の編集元を復元し、入力リポジトリを保護するため。
   * @param id 追加編集元 ID
   */
  async removeSource(id: string): Promise<void> {
    this.expectPlanning();
    this.source(id);
    const root = await this.workspaceDirectory(ADDITIONAL_MIRRORS_DIR);
    const mirror = join(root, integrationDirectoryId(id));
    const temporary = await mkdtemp(join(root, 'removed-'));
    const backup = join(temporary, 'mirror');
    try {
      if (await outputExists(mirror)) await rename(await checkedDirectory(mirror), backup);
      try {
        await this.workspace.store.update((session) => {
          const next = {
            ...session,
            additionalSources: session.additionalSources?.filter((item) => item.id !== id) ?? [],
          };
          if (next.historyIntegration?.request.sourceId === id) delete next.historyIntegration;
          return next;
        });
      } catch (error) {
        if (await outputExists(backup)) await rename(await checkedDirectory(backup), mirror);
        throw error;
      }
    } finally {
      if (
        !this.workspace.store.current.additionalSources?.some((item) => item.id === id) ||
        !(await outputExists(backup))
      ) {
        await removeTemporary(temporary);
      }
    }
  }

  /**
   * 1. 処理名: 統合設定の登録
   * 2. 処理概要: A の予測行に対応する参照元と、B の選択範囲を保存する。
   * 3. 実装理由: 通常のドライランとリプレイの両方で同じ選択を解決するため。
   * @param request 統合設定
   */
  async configure(request: HistoryIntegrationRequest): Promise<void> {
    this.expectPlanning();
    const { source } = this.source(request.sourceId);
    const proposed = { ...request, branch: request.targetBranch ?? request.branch, usePrediction: true };
    this.validateDestination(proposed);
    if (usesAddedBase(request.mode)) validatePlacement(proposed, source.heads);
    const tip = request.end ?? '';
    await this.workspace.store.update((session) => ({
      ...session,
      historyIntegration: { id: randomUUID(), request: proposed, tip, published: false },
    }));
  }

  /**
   * 1. 処理名: 統合先ブランチの検査
   * 2. 処理概要: 指定済みの A のブランチか、名前が衝突しない新規ブランチに限定する。
   * 3. 実装理由: 誤って別の出力ブランチを付け替えないため。
   * @param request 統合設定
   */
  private validateDestination(request: HistoryIntegrationRequest): void {
    const { source } = this.workspace.store.current;
    if (request.targetBranch) {
      if (!Object.hasOwn(source.refsSnapshot.heads, request.targetBranch) || request.targetBranch !== request.branch) {
        throw new Error('統合先は A のブランチを指定してください');
      }
    } else if (Object.keys(source.refsSnapshot.heads).some((name) => branchNamesOverlap(name, request.branch))) {
      throw new Error('新規ブランチには編集元 A に存在しない名前を指定してください');
    }
  }

  /**
   * 1. 処理名: 通常予測への統合結果の追加
   * 2. 処理概要: 予測された A のオブジェクトを一時領域に実体化し、統合する。
   * 3. 実装理由: Squash 等で作られる A のコミットを接続点にできるようにするため。
   * @param result 通常の予測結果
   * @param objects 予測オブジェクト
   * @param recipe 解析中の編集レシピ
   * @param signal 停止要求
   */
  async addPrediction(
    result: DryRunResult,
    objects: Map<string, GitObject>,
    recipe: RewriteRecipe,
    signal?: AbortSignal,
  ): Promise<void> {
    const plan = this.workspace.store.current.historyIntegration;
    if (!plan || result.blocked) return;
    const stage = await this.createStage();
    try {
      const primary = await this.materializePrediction(stage, objects, result, signal);
      const preview = await this.preparePredicted(stage, plan, primary, recipe, signal);
      const base = preview.base ?? '';
      const reversed = usesAddedBase(plan.request.mode);
      const retained = reversed ? await this.retainedHistory(stage, base, signal) : [];
      await recordIntegrationObjects(this.git, join(stage, 'prepared'), objects, signal);
      const originals = reportAddedRules(result, preview.addedPlan);
      result.integration = {
        sourceId: plan.request.sourceId,
        commits: reversed
          ? preview.commits
          : preview.commits.map((commit) => ({ ...commit, from: originals.get(commit.from) ?? commit.from })),
        retained: retained.map((commit) => ({ ...commit, from: originals.get(commit.from) ?? commit.from })),
        base,
        branches: preview.branches ?? {},
      };
      if (preview.addedPlan) result.integrationCommits = preview.addedPlan.commits;
    } catch (error) {
      signal?.throwIfAborted();
      result.integrationError = error instanceof Error ? error.message : String(error);
      result.blocked = true;
    } finally {
      await removeTemporary(stage);
    }
  }

  /**
   * 1. 処理名: B の原履歴を表示用に取得
   * 2. 処理概要: B の接続位置から到達できるコミットと親を読む。
   * 3. 実装理由: B の前半も通常の予測グラフで確認できるようにするため。
   * @param stage 一時領域
   * @param base B の接続位置
   * @param signal 停止要求
   * @returns B の保持されるコミット
   */
  private async retainedHistory(
    stage: string,
    base: string,
    signal?: AbortSignal,
  ): Promise<IntegrationPreview['commits']> {
    const text = await this.git.runText(['log', '--topo-order', '--format=%H%x09%P%x09%at%x09%an%x09%s', base, '--'], {
      cwd: join(stage, 'prepared'),
      ...(signal ? { signal } : {}),
    });
    return text
      .trimEnd()
      .split('\n')
      .map((line) => {
        const [sha = '', parents = '', time = '', authorName = '', ...subject] = line.split('\t');
        return {
          from: sha,
          to: sha,
          parents: parents.split(' ').filter(Boolean),
          authorName,
          authorTime: Number(time),
          subject: subject.join('\t'),
        };
      });
  }

  /**
   * 1. 処理名: 実リプレイに統合を適用
   * 2. 処理概要: 確定した A へ B を接続して出力の隠し参照を作る。
   * 3. 実装理由: 手動修正後のコミットも含めて通常の最終化で一括公開するため。
   * @param records A の確定記録
   * @param signal 停止要求
   * @returns 最終化する統合ブランチ
   */
  async replay(records: readonly CommitMapRecord[], signal: AbortSignal): Promise<RefMapEntry[]> {
    const { layout, store } = this.workspace;
    const plan = store.current.historyIntegration;
    if (!plan) return [];
    const repo = layout.outputRepo;
    const mapped = new Map(records.map(({ origSha, newSha }) => [origSha, newSha]));
    const original = store.current.source.refsSnapshot.heads;
    const heads = Object.fromEntries(
      store.current.recipe.selectedBranches.flatMap((name) => {
        const sha = mapped.get(original[name] ?? '');
        return sha ? [[name, sha]] : [];
      }),
    );
    await this.pinPrimary(repo, heads);
    const stage = await this.createStage();
    try {
      const prepared = join(stage, 'prepared');
      const preview = await this.preparePredicted(stage, plan, { repo, heads, mapped }, store.current.recipe, signal);
      await verifyIntegration({
        git: this.git,
        deps: { ...this.verification, layout, logger: this.workspace.logger },
        prepared,
        workRepoDir: join(stage, 'verification'),
        branch: plan.request.branch,
        preview,
        retainedAdded: usesAddedBase(plan.request.mode),
        config: store.current.verification,
        signal,
      });
      const refs: RefMapEntry[] = [];
      for (const [name, to] of Object.entries(preview.branches ?? {})) {
        await importIntegrationBranch(this.git, prepared, repo, name, signal);
        refs.push({ ref: `${HEADS}${name}`, from: plan.request.base, to });
      }
      return refs;
    } finally {
      await removeTemporary(stage);
    }
  }

  /**
   * 1. 処理名: 予測コミットの実体化
   * 2. 処理概要: A の予測オブジェクトを読み取り先と分離した一時リポジトリへ書く。
   * 3. 実装理由: 既存の Git ベースの統合処理を予測にも使うため。
   * @param stage 一時領域
   * @param objects 予測オブジェクト
   * @param result 通常の予測結果
   * @param signal 停止要求
   * @returns A の予測リポジトリ
   */
  private async materializePrediction(
    stage: string,
    objects: ReadonlyMap<string, GitObject>,
    result: DryRunResult,
    signal?: AbortSignal,
  ): Promise<IntegrationPrimary> {
    const repo = join(stage, 'prediction');
    await mkdir(repo);
    await this.git.run(['init', '--bare', '--object-format=sha1', '-q'], { cwd: repo });
    await this.git.run(
      [
        'fetch',
        '--no-tags',
        '--no-write-fetch-head',
        '--',
        this.workspace.layout.sourceMirror,
        '+refs/heads/*:refs/heads/*',
      ],
      { cwd: repo, ...(signal ? { signal } : {}) },
    );
    const writer = new ObjectWriter(this.git, repo, join(stage, 'object-tmp'));
    try {
      for (const [sha, object] of objects) writer.add(object.type, sha, object.content);
      await writer.flush();
    } finally {
      await writer.close();
    }
    const heads = Object.fromEntries(
      result.refMap.flatMap(({ ref, to }) => (ref.startsWith(HEADS) && to ? [[ref.slice(HEADS.length), to]] : [])),
    );
    await this.pinPrimary(repo, heads);
    return { repo, heads, mapped: new Map(result.commits.map(({ origSha, newSha }) => [origSha, newSha])) };
  }

  /**
   * 1. 処理名: A の予測先端の保持
   * 2. 処理概要: 確定したコミットを作業用参照から到達可能にする。
   * 3. 実装理由: 別リポジトリから取得するときのオブジェクトの起点を明示するため。
   * @param repo A のオブジェクトを持つリポジトリ
   * @param heads A の予測先端
   * @returns 作業用参照の更新完了
   */
  private pinPrimary(repo: string, heads: Record<string, string>): Promise<void> {
    return new OutputRepo(this.git, repo).updateRefs(
      new Map(Object.entries(heads).map(([name, sha]) => [`refs/histforge/integration-a/${name}`, sha])),
    );
  }

  /**
   * 1. 処理名: A の編集後の履歴を接続
   * 2. 処理概要: 予測行の識別子を現在のコミットIDに解決して統合する。
   * 3. 実装理由: 予測と確定で同じ位置に接続するため。
   * @param stage 一時領域
   * @param plan 統合設定
   * @param primary A の予測または確定結果
   * @param recipe 両方の編集元に適用する編集レシピ
   * @param signal 停止要求
   * @returns 生成履歴
   */
  private async preparePredicted(
    stage: string,
    plan: SavedHistoryIntegration,
    primary: IntegrationPrimary,
    recipe: RewriteRecipe,
    signal?: AbortSignal,
  ): Promise<PreparedIntegration> {
    const { request } = plan;
    this.validateDestination(request);
    const added = this.source(request.sourceId);
    const reversed = usesAddedBase(request.mode);
    const base = reversed ? request.base : predictedSha(primary, request.base);
    const range = this.predictedRange(plan, primary);
    validateTargetTip(request, primary.heads, base, range);
    validatePlacement(
      { ...request, base, continueThrough: range.continueThrough ?? '' },
      reversed ? added.source.heads : primary.heads,
    );
    const prepared = join(stage, 'prepared');
    await mkdir(prepared);
    const applyRules =
      recipe.replaceRules.some(({ enabled }) => enabled) || recipe.deleteRules.some(({ enabled }) => enabled);
    return prepareHistoryIntegration(this.git, {
      primary: reversed ? added.cwd : primary.repo,
      source: reversed ? primary.repo : added.cwd,
      stage: prepared,
      base,
      branch: request.branch,
      ...range,
      ...(applyRules ? { addedRules: { recipe, retained: reversed } } : {}),
      ...(signal ? { signal } : {}),
    });
  }

  /**
   * 1. 処理名: 統合範囲の確定
   * 2. 処理概要: 方向に合わせて A のコミット ID を編集後の値へ変換する。
   * 3. 実装理由: 通常の実行結果と予測結果で範囲の意味を一致させるため。
   * @param plan 統合設定
   * @param primary A の履歴
   * @returns 取り込む履歴の境界
   */
  private predictedRange(plan: SavedHistoryIntegration, primary: IntegrationPrimary) {
    const { request, tip } = plan;
    if (request.mode === ADDED_TAIL) {
      if (request.targetBranch) {
        const target = branchTip(primary.heads, request.targetBranch);
        if (request.start) return { start: predictedSha(primary, request.start), tip: target };
        return { start: '', tip: target, fullBranches: { [request.branch]: target } };
      }
      const fullBranches = this.fullBranches(request.branch, primary.heads);
      return { start: '', tip: fullBranches[request.branch] as string, fullBranches };
    }
    if (usesAddedBase(request.mode))
      return { start: predictedSha(primary, request.start), tip: predictedSha(primary, tip) };
    if (request.mode === PRIMARY_INSERT) {
      return { start: request.start, tip, continueThrough: predictedSha(primary, request.continueThrough ?? '') };
    }
    return { start: request.start, tip };
  }

  /**
   * 1. 処理名: 全選択ブランチの出力名
   * 2. 処理概要: A の既定ブランチに主出力名を割り当て、残りにブランチ名を付ける。
   * 3. 実装理由: B に A 全体をつないでも A の各先端に到達できるようにするため。
   * @param name 主出力名
   * @param heads A の選択先端
   * @returns 出力名と A の先端
   */
  private fullBranches(name: string, heads: Record<string, string>): Record<string, string> {
    const entries = Object.entries(heads);
    const main = entries.find(([branch]) => branch === this.workspace.store.current.source.defaultBranch) ?? entries[0];
    if (!main) throw new Error('A の予測で取り込めるブランチがありません');
    const existing = this.workspace.store.current.source.refsSnapshot.heads;
    const branches = Object.fromEntries(
      entries.map(([branch, sha]) => [branch === main[0] ? name : `${name}-${branch}`, sha]),
    );
    if (
      Object.keys(branches).some((branch) => Object.keys(existing).some((head) => branchNamesOverlap(head, branch)))
    ) {
      throw new Error('統合ブランチ名が A のブランチ名と重複します');
    }
    return branches;
  }

  /**
   * 1. 処理名: 統合のドライランと保存
   * 2. 処理概要: 指定範囲で履歴を組み立て、成功時にだけ設定を保存する。
   * 3. 実装理由: 出力前に分岐点と生成コミットを確認できるようにするため。
   * @param request 統合設定
   * @returns 予測結果
   */
  async savePlan(request: HistoryIntegrationRequest): Promise<IntegrationPreview> {
    this.expectPlanning();
    const primary = this.workspace.store.current.source.refsSnapshot.heads;
    const { source } = this.source(request.sourceId);
    const reversed = usesAddedBase(request.mode);
    validatePlacement(request, reversed ? source.heads : primary);
    const tip = request.end ?? branchTip(reversed ? primary : source.heads, request.sourceBranch);
    const previous = this.workspace.store.current.historyIntegration;
    const plan: SavedHistoryIntegration =
      previous?.tip === tip && sameIntegrationRequest(previous.request, request)
        ? previous
        : { id: randomUUID(), request, tip, published: false };
    const stage = await this.createStage();
    try {
      const preview = await this.prepare(stage, plan);
      await this.workspace.store.update((session) => ({ ...session, historyIntegration: plan }));
      return preview;
    } finally {
      await removeTemporary(stage);
    }
  }

  /**
   * 1. 処理名: 保存済み統合の出力
   * 2. 処理概要: 確定済みの入力範囲から出力を構築して公開する。
   * 3. 実装理由: 途中で失敗したディレクトリを完成済みとして公開しないため。
   * @param signal 出力の中止
   * @returns 出力リポジトリの絶対パス
   */
  async publish(signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    this.expectPlanning();
    const plan = this.workspace.store.current.historyIntegration;
    if (plan === undefined) throw new Error('先に履歴統合のドライランを実行してください');
    if (plan.request.usePrediction) throw new Error('通常のリプレイから統合を実行してください');
    const root = join(await this.workspaceDirectory(PLANS), integrationDirectoryId(plan.id));
    await mkdir(root, { recursive: true });
    await checkedDirectory(root);
    const outputPath = join(root, 'output');
    if (plan.published && (await outputExists(outputPath))) return outputPath;
    const stage = await this.createStage();
    try {
      await this.publishToStage(stage, outputPath, plan, signal);
      await this.workspace.store.update((session) => ({
        ...session,
        historyIntegration: { ...plan, published: true },
      }));
      return outputPath;
    } finally {
      await removeTemporary(stage);
    }
  }

  /**
   * 1. 処理名: 出力の生成と公開
   * 2. 処理概要: 作業領域で出力を作成し、成功後に確定パスへ移す。
   * 3. 実装理由: 実行の再試行で既存出力を上書きしないため。
   * @param stage 今回の一時領域
   * @param outputPath 確定出力先
   * @param plan 保存された計画
   * @param signal 出力の中止
   */
  private async publishToStage(
    stage: string,
    outputPath: string,
    plan: SavedHistoryIntegration,
    signal: AbortSignal,
  ): Promise<void> {
    const prepared = join(stage, 'prepared');
    await mkdir(prepared);
    const preview = await this.prepare(prepared, plan, signal);
    signal.throwIfAborted();
    const tip = preview.commits.at(-1)?.to;
    if (await outputExists(outputPath)) {
      const actual = await this.git.runText(['rev-parse', '--verify', `refs/heads/${plan.request.branch}`], {
        cwd: outputPath,
      });
      if (actual.trim() !== tip) throw new Error('前回の出力が統合計画と一致しません');
      return;
    }
    await verifyIntegration({
      git: this.git,
      deps: { ...this.verification, layout: this.workspace.layout, logger: this.workspace.logger },
      prepared,
      workRepoDir: join(stage, 'verification'),
      branch: plan.request.branch,
      preview,
      config: this.workspace.store.current.verification,
      signal,
    });
    const temporary = join(stage, 'output');
    await publishHistoryIntegration(this.git, prepared, temporary, plan.request.branch, signal);
    signal.throwIfAborted();
    await rename(await checkedDirectory(temporary), outputPath);
  }

  /**
   * 1. 処理名: 統合の作業ディレクトリ作成
   * 2. 処理概要: ワークスペース内に処理専用の空ディレクトリを確保する。
   * 3. 実装理由: 既存のミラーや過去の出力と衝突しないため。
   * @returns 一時作業先
   */
  private async createStage(): Promise<string> {
    const root = await this.workspaceDirectory(PLANS);
    return mkdtemp(join(root, 'stage-'));
  }

  /**
   * 1. 処理名: 作業用親ディレクトリの確認
   * 2. 処理概要: ワークスペースの実体直下に専用の領域を確保する。
   * 3. 実装理由: リンク経由でワークスペース外に作業ファイルを作らないため。
   * @param name ワークスペース内の予約名
   * @returns 作業領域
   */
  private async workspaceDirectory(name: typeof ADDITIONAL_MIRRORS_DIR | typeof PLANS): Promise<string> {
    const root = await realpath(this.workspace.layout.root);
    const path = join(root, name);
    if (basename(this.workspace.layout.outputRepo).toLowerCase() === name) {
      throw new Error('既存の出力リポジトリ名が履歴統合の作業ディレクトリ名と重複しています');
    }
    await mkdir(path, { recursive: true });
    return checkedDirectory(path);
  }

  /**
   * 1. 処理名: 保存情報での統合準備
   * 2. 処理概要: 編集元のミラーと固定済み先端から履歴を構築する。
   * 3. 実装理由: ドライランと実出力の入力を一致させるため。
   * @param stage 作業先
   * @param plan 保存済みの指定
   * @param signal 処理の中止
   * @returns 生成履歴のプレビュー
   */
  private prepare(stage: string, plan: SavedHistoryIntegration, signal?: AbortSignal): Promise<IntegrationPreview> {
    const { sourceId, base, start, branch, mode, continueThrough } = plan.request;
    const primary = this.workspace.layout.sourceMirror;
    const added = this.source(sourceId).cwd;
    const reversed = usesAddedBase(mode);
    return prepareHistoryIntegration(this.git, {
      primary: reversed ? added : primary,
      source: reversed ? primary : added,
      stage,
      base,
      start,
      tip: plan.tip,
      branch,
      ...(mode === PRIMARY_INSERT && continueThrough ? { continueThrough } : {}),
      ...(signal ? { signal } : {}),
    });
  }

  /**
   * 1. 処理名: 編集元ミラーの特定
   * 2. 処理概要: 登録情報から読み取り先の絶対パスを得る。
   * 3. 実装理由: UI から任意のパスを履歴参照先にできないようにするため。
   * @param id 編集元ID
   * @returns ミラーと保存済み参照
   */
  private source(id: string): { source: IntegrationSource; cwd: string } {
    const { layout, store } = this.workspace;
    const source = store.current.additionalSources?.find((entry) => entry.id === id);
    if (source === undefined) throw new Error('追加した編集元が見つかりません');
    return { source, cwd: additionalSourceMirror(layout, id) };
  }

  /**
   * 1. 処理名: 計画状態の検査
   * 2. 処理概要: 変更操作を計画中だけに制限する。
   * 3. 実装理由: 通常のリプレイの途中で編集元や計画が変わらないようにするため。
   */
  private expectPlanning(): void {
    if (this.workspace.store.current.state !== 'PLANNING') throw new Error('計画中のみ履歴統合を変更できます');
  }
}
