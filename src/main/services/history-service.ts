import type {
  CommitDetail,
  CommitDiff,
  CommitMapRecord,
  CommitRef,
  Correspondence,
  DiffSide,
  DryRunResult,
  FileChangeEntry,
  FileContent,
  FileDiff,
  FileDiffRequest,
  FileText,
  HistoryRow,
  HistoryRowsRequest,
  HistorySearchRequest,
  HistorySide,
  HistorySource,
  HistoryViewInfo,
  OpenHistoryRequest,
  PersonInfo,
  PlannedCommit,
  RepositorySide,
  RewriteRecipe,
  Sha,
} from '@shared/types';
import { REPLACEMENT_BADGE_LABEL } from '@shared/types';
import { createTwoFilesPatch } from 'diff';
import { type ParsedCommit, parseCommit } from '../domain/commit-object';
import { containsNulByte } from '../domain/content-class';
import { topologicalSort } from '../domain/dag';
import { EMPTY_TREE_SHA, type GitObjectReader, hashGitObject } from '../domain/git-object';
import {
  buildCompareModel,
  type CompareModel,
  type ComparePair,
  type CompareRow,
  cellsFromPlan,
  cellsFromRecords,
  type EditedCell,
  withIntegration,
} from '../domain/history-compare';
import { diffPredictedTrees, markFileReplacements, removedFilesOf, replacementsOf } from '../domain/predicted-diff';
import { applyReplaceRules, compileReplaceRules, rulesForTarget } from '../domain/replace';
import {
  compareTreeLists,
  createCommitMatcher,
  parseNumstat,
  parseRawDiff,
  parseTreeList,
  withLineCounts,
} from '../domain/tree-changes';
import { walkTreeDiff } from '../domain/tree-diff';
import { additionalSourceMirror } from '../domain/workspace-layout';
import { CatFileBatch } from '../infra/cat-file-batch';
import type { GitCli } from '../infra/git-cli';
import { readJsonl } from '../infra/jsonl-file';
import type { PlanService } from './plan-service';
import type { OpenedWorkspace } from './workspace-service';

/** 本文差分を表示する上限（docs/specs/gui-views.md 第3節）。 */
export const MAX_DIFF_BYTES = 1024 * 1024;
const UTF8_FILE_DECODER = new TextDecoder('utf8', { fatal: true, ignoreBOM: true });

/**
 * ファイルの表示文字列を作る。UTF-8 以外はバイト値を保つ Latin-1 で読む。
 * @param bytes blob のバイト列
 * @returns 表示文字列と文字コード
 */
function decodeFileText(bytes: Buffer | null): FileText | null {
  if (!bytes) return null;
  try {
    return { text: UTF8_FILE_DECODER.decode(bytes), encoding: 'utf8' };
  } catch {
    return { text: bytes.toString('latin1'), encoding: 'latin1' };
  }
}

/** 保持する履歴ビューの数（古いものから捨てる）。 */
const MAX_VIEWS = 8;

/** SHA 指定の差分で本文差分を返すファイル数の上限。 */
export const MAX_DIFF_FILES = 50;

/** 差分の片側（読むリポジトリ・blob・パス）。 */
interface BlobSource {
  repo: string;
  blob: Sha | null;
  path: string;
  reader?: GitObjectReader;
}

/**
 * 1. 処理名: 見つからないエラー
 * 2. 処理概要: コード NOT_FOUND を持つエラーを作る。
 * 3. 実装理由: 存在しないビュー・コミットの指定を、呼び出し側が種別で判別できるようにするため。
 * @param message メッセージ
 * @returns エラー
 */
function notFound(message: string): Error {
  return Object.assign(new Error(message), { code: 'NOT_FOUND' });
}

/** 1回の要求で返す行数の上限。 */
const MAX_ROWS_PER_REQUEST = 500;

/** HistoryService の依存。 */
export interface HistoryServiceDeps {
  git: GitCli;
  workspace: OpenedWorkspace;
  plan: PlanService;
  /** Dry-Run（同じレシピの結果は再利用してよい）。 */
  predict: (recipe: RewriteRecipe) => Promise<DryRunResult>;
  /** 最初に発行するビュー ID（既定: 1）。作り直す前のサービスが発行した ID と重ねないために指定する。 */
  firstViewId?: number;
}

/** 開いた履歴ビュー。 */
interface HistoryView {
  info: HistoryViewInfo;
  pair: ComparePair;
  /** 元コミット → 計画済みコミット（予測のみ）。 */
  plan: DryRunResult | null;
  planned: ReadonlyMap<Sha, PlannedCommit>;
  /** 統合で追加する行の元 → 編集レシピの計画（予測のみ）。 */
  integrationPlanned?: ReadonlyMap<Sha, IntegrationPlanned>;
  /** 元コミット → 確定記録（リプレイ・完了のみ）。 */
  records: Map<Sha, CommitMapRecord>;
  recipe: RewriteRecipe;
  /** 追加編集元の読み取り先。 */
  sourceMirror?: string;
}

/** 統合で追加する行の計画と、その元コミットがある編集元。 */
interface IntegrationPlanned {
  commit: PlannedCommit;
  /** 追加編集元のコミットなら true（A の予測コミットを付け替えた行は false）。 */
  added: boolean;
}

/**
 * 1. 処理名: 統合行の計画の対応表
 * 2. 処理概要: 追加編集元の元コミットと、A の予測コミットを、それぞれの編集レシピの計画に対応付ける。
 * 3. 実装理由: 統合で取り込む履歴にも、通常の予測と同じ置換・削除の表示をするため。
 * @param plan Dry-Run の結果
 * @returns 統合行の元 → 計画
 */
function integrationPlannedOf(plan: DryRunResult): Map<Sha, IntegrationPlanned> {
  const planned = new Map<Sha, IntegrationPlanned>();
  for (const commit of plan.commits) {
    if (commit.newSha) planned.set(commit.newSha, { commit, added: false });
  }
  // 追加編集元が A と同じコミットを持つ場合は、統合で取り込む側の計画を優先する
  for (const commit of plan.integrationCommits ?? []) planned.set(commit.origSha, { commit, added: true });
  return planned;
}

/** 一覧表示用のコミット情報。 */
interface CommitSummary {
  parsed: ParsedCommit;
  message: string;
}

/**
 * 1. 処理名: 生の日時表記の UNIX 秒
 * 2. 処理概要: `1700000000 +0900` 形式の先頭の数値を返す。
 * 3. 実装理由: 一覧の日時列を画面の地域設定で表示するため。
 * @param date 生の日時表記
 * @returns UNIX 秒
 */
function unixTime(date: string): number {
  return Number.parseInt(date, 10);
}

/**
 * 1. 処理名: 人物情報への変換
 * 2. 処理概要: 解析した人物行を表示用の形にする。
 * 3. 実装理由: 生の日時表記を保ったまま画面へ渡すため。
 * @param person 人物行
 * @param person.name 氏名
 * @param person.email メール
 * @param person.date 生の日時表記
 * @returns 人物情報
 */
function personInfo(person: { name: string; email: string; date: string }): PersonInfo {
  return { name: person.name, email: person.email, date: person.date };
}

/**
 * 1. 処理名: 人物の表示文字列
 * 2. 処理概要: 氏名・メール・日時を1行にまとめる。
 * 3. 実装理由: 対応比較でメタデータの差分を比べて表示するため。
 * @param person 人物情報
 * @returns 表示文字列
 */
function personText(person: PersonInfo): string {
  return `${person.name} <${person.email}> ${person.date}`;
}

/**
 * 1. 処理名: 履歴表示サービス
 * 2. 処理概要: 履歴グラフ・履歴比較の行データ（レイアウト・参照・差分バッジ・対応行）、検索、コミット詳細・変更ファイル・
 *    読み取り専用差分を返す。編集元はソースミラー、編集後は出力リポジトリと commit-map から読み出す。
 * 3. 実装理由: Renderer でレイアウト計算や git 操作をせず、表示範囲の行だけを受け取れるようにするため（docs/architecture.md 第8節）。
 */
export class HistoryService {
  private readonly views = new Map<number, HistoryView>();
  private nextViewId: number;
  private readonly readers = new Map<string, CatFileBatch>();
  private readonly summaries = new Map<string, Promise<CommitSummary>>();

  /**
   * 1. 処理名: 履歴表示サービスの生成
   * 2. 処理概要: 依存を保持する。
   * 3. 実装理由: ワークスペースごとにオブジェクトの読み出しを再利用するため。
   * @param deps 依存
   */
  constructor(private readonly deps: HistoryServiceDeps) {
    this.nextViewId = deps.firstViewId ?? 1;
  }

  /**
   * 1. 処理名: 次に発行するビュー ID
   * 2. 処理概要: まだ発行していない最小のビュー ID を返す。
   * 3. 実装理由: サービスを作り直した後も、画面が持つ古い ID を別のビューとして解決しないため。
   * @returns 次のビュー ID
   */
  get pendingViewId(): number {
    return this.nextViewId;
  }

  /**
   * 1. 処理名: 履歴ビューを開く
   * 2. 処理概要: 元コミットの並びと編集後の内容（予測・確定記録）から表示データを計算し、ビュー ID と行数を返す。
   * 3. 実装理由: 全行のレイアウトを Main でまとめて計算し、Renderer は範囲指定で行を取得するため。
   * @param request 開く要求
   * @returns ビューの情報
   */
  async open(request: OpenHistoryRequest): Promise<HistoryViewInfo> {
    const { plan: planService, workspace } = this.deps;
    if (request.source === 'plan' && request.sourceId !== undefined) return this.openAdditionalSource(request.sourceId);
    const recipe = request.recipe ?? workspace.store.current.recipe;
    const repository = await planService.repositoryInfo();
    const order = await planService.order(recipe);
    const { cells, plan, records, predictionError } = await this.editedCells(request.source, recipe);
    const model: CompareModel = buildCompareModel({
      original: order.map((sha) => ({ sha, parents: repository.dag.get(sha)?.parents ?? [] })),
      cells,
      refsByCommit: repository.refsByCommit,
    });
    const integration = plan?.integration;
    const scope = request.integrationScope ?? 'integrated';
    const integrated = scope === 'before' ? undefined : this.integratedPair(model, cells, plan, scope === 'output');
    const showIntegration = integrated !== undefined;
    const mode = showIntegration ? 'independent' : request.mode;
    const pair = integrated?.pair ?? model[mode];
    const baseIndex =
      integration && showIntegration ? pair.right.rows.findIndex(({ sha }) => sha === integration.base) : -1;
    const integrationPlanned = integrated?.planned;
    const info: HistoryViewInfo = {
      viewId: this.nextViewId++,
      source: request.source,
      mode,
      left: { rowCount: pair.left.rows.length, laneCount: pair.left.layout.laneCount },
      right: {
        rowCount: pair.right.rows.length,
        laneCount: pair.right.layout.laneCount,
        commitCount: showIntegration ? pair.right.rows.length : model.independent.right.rows.length,
      },
      predictionError,
      ...(integration ? { integrationScope: scope } : {}),
      ...(baseIndex >= 0 ? { integrationBaseIndex: baseIndex } : {}),
    };
    const planned = new Map(plan?.commits.map((commit) => [commit.origSha, commit]));
    this.remember({
      info,
      pair,
      plan,
      planned,
      records,
      recipe,
      ...(integrationPlanned ? { integrationPlanned } : {}),
    });
    return info;
  }

  /**
   * 1. 処理名: 統合込みの表示データ
   * 2. 処理概要: 統合の予測がある場合に、統合で追加する行を編集レシピの計画と合わせて通常の予測へ重ねる。
   * 3. 実装理由: 統合で取り込む履歴にも、文字列置換・ファイル削除の表示を通常の予測と同じ規則で付けるため。
   * @param model 通常の表示データ
   * @param cells 編集後の内容
   * @param plan Dry-Run の結果
   * @param allOutput すべての出力ブランチとタグを表示するか
   * @returns 統合込みの左右と行の計画（統合の予測がなければ undefined）
   */
  private integratedPair(
    model: CompareModel,
    cells: ReadonlyMap<Sha, EditedCell>,
    plan: DryRunResult | null,
    allOutput: boolean,
  ): { pair: ComparePair; planned: ReadonlyMap<Sha, IntegrationPlanned> } | undefined {
    if (!plan?.integration) return undefined;
    const planned = integrationPlannedOf(plan);
    const pair = withIntegration(
      model.independent,
      cells,
      plan.integration,
      plan.refMap,
      allOutput,
      ({ from }) => planned.get(from)?.commit,
    );
    return { pair, planned };
  }

  /**
   * 1. 処理名: 追加編集元の履歴を開く
   * 2. 処理概要: 登録済みミラーの全ブランチを単独表示用に構築する。
   * 3. 実装理由: 主編集元と同じグラフ・検索・詳細取得を使うため。
   * @param sourceId 追加編集元ID
   * @returns ビューの情報
   */
  private async openAdditionalSource(sourceId: string): Promise<HistoryViewInfo> {
    const { workspace, plan } = this.deps;
    const session = workspace.store.current;
    const registered = session.additionalSources?.find((source) => source.id === sourceId);
    if (!registered) throw notFound('追加した編集元が見つかりません');
    const sourceMirror = additionalSourceMirror(workspace.layout, sourceId);
    const repository = await plan.repositoryInfo(sourceMirror);
    const order = topologicalSort(repository.dag, Object.values(registered.heads));
    const pair = buildCompareModel({
      original: order.map((sha) => ({ sha, parents: repository.dag.get(sha)?.parents ?? [] })),
      refsByCommit: repository.refsByCommit,
      cells: new Map(),
    }).independent;
    const info: HistoryViewInfo = {
      viewId: this.nextViewId++,
      source: 'plan',
      sourceId,
      mode: 'independent',
      left: { rowCount: pair.left.rows.length, laneCount: pair.left.layout.laneCount },
      right: { rowCount: 0, laneCount: 0 },
      predictionError: null,
    };
    this.remember({
      info,
      pair,
      sourceMirror,
      plan: null,
      planned: new Map(),
      records: new Map(),
      recipe: session.recipe,
    });
    return info;
  }

  /**
   * 1. 処理名: ビューの登録
   * 2. 処理概要: 新しいビューを保存し、上限を超えた場合は古いビューを解放する。
   * 3. 実装理由: 表示方式によらず保持数を一定にするため。
   * @param view 登録するビュー
   */
  private remember(view: HistoryView): void {
    const { info } = view;
    this.views.set(info.viewId, view);
    if (this.views.size > MAX_VIEWS) {
      const stale = [...this.views.values()].find((entry) => entry.info.predictionError && entry.info !== info);
      const id = stale?.info.viewId ?? this.views.keys().next().value;
      if (id !== undefined) this.views.delete(id);
    }
  }

  /**
   * 1. 処理名: 行の取得
   * 2. 処理概要: 指定した側の範囲の行に、件名・Author・日時を付けて返す。
   * 3. 実装理由: 仮想スクロールで表示範囲＋余裕分だけを転送するため。
   * @param request 範囲の要求
   * @returns 行
   */
  async rows(request: HistoryRowsRequest): Promise<HistoryRow[]> {
    const view = this.view(request.viewId);
    const side = view.pair[request.side];
    const start = Math.max(0, request.start);
    const end = Math.min(side.rows.length, start + Math.min(request.count, MAX_ROWS_PER_REQUEST));
    const indices = Array.from({ length: Math.max(0, end - start) }, (_, offset) => start + offset);
    return Promise.all(indices.map((index) => this.toRow(view, request.side, index)));
  }

  /**
   * 1. 処理名: 検索
   * 2. 処理概要: 指定した側の全行を、メッセージ・Author・SHA・参照名・文字列置換バッジで照合する。
   * 3. 実装理由: 表示範囲外の行も含めて検索し、前後移動できるようにするため（docs/specs/gui-views.md 2.5.1）。
   * @param request 検索条件
   * @returns 該当する行番号（昇順）
   */
  async search(request: HistorySearchRequest): Promise<number[]> {
    const view = this.view(request.viewId);
    const matcher = createCommitMatcher(request.query, request);
    const rows = view.pair[request.side].rows;
    const matched = await Promise.all(
      rows.map(async (row) => {
        const summary = await this.summaryOf(view, request.side, row);
        const texts = [...row.refs];
        if (row.integrated) texts.push(row.integrated.from, row.integrated.subject, row.integrated.authorName ?? '');
        if (summary) texts.push(summary.message, summary.parsed.author.name, summary.parsed.author.email);
        if (row.badges.includes('replacement')) texts.push(REPLACEMENT_BADGE_LABEL);
        if (row.badges.includes('deletions') || (!row.integrated && this.hasRecipeDeletion(view, row.origSha)))
          texts.push('ファイル削除');
        return matcher({ sha: row.sha, texts });
      }),
    );
    return matched.flatMap((hit, index) => (hit ? [index] : []));
  }

  /**
   * 1. 処理名: コミット詳細
   * 2. 処理概要: 指定した行のコミットのメタデータ・メッセージ・参照と、第1親との変更ファイルを返す。空欄行は null。
   * 3. 実装理由: 詳細パネルの表示に使うため（docs/specs/gui-views.md 2.5.3）。
   * @param viewId ビュー ID
   * @param side 左右
   * @param index 行番号
   * @returns コミット詳細または null
   */
  async commitDetail(viewId: number, side: HistorySide, index: number): Promise<CommitDetail | null> {
    const view = this.view(viewId);
    const row = view.pair[side].rows[index];
    if (!row?.sha) return null;
    const summary = await this.viewSummary(view, side, row.sha);
    const parent = summary.parsed.parents[0] ?? EMPTY_TREE_SHA;
    const integrated = row.integrated ? view.integrationPlanned?.get(row.integrated.from) : undefined;
    const planned = this.plannedFor(view, row);
    const [files, sourceFiles] = await Promise.all([
      this.diffRows(view, side, parent, row.sha),
      side !== 'right' || (row.integrated && !integrated)
        ? undefined
        : this.sourceChanges(
            integrated?.added ? (this.predictionMirror(view) ?? this.repoOf(view, 'left')) : this.repoOf(view, 'left'),
            integrated?.commit.origSha ?? row.origSha,
            planned,
          ),
    ]);
    return {
      sha: row.sha,
      ...(this.isPredicted(view, side) && !row.integrated ? { origSha: row.origSha } : {}),
      parents: summary.parsed.parents,
      author: personInfo(summary.parsed.author),
      committer: personInfo(summary.parsed.committer),
      message: summary.message,
      refs: row.refs,
      files,
      ...(sourceFiles ? { sourceFiles } : {}),
      ...this.annotatePlannedFiles(planned, side, files),
    };
  }

  /**
   * 編集元の第1親との差分を取得し、適用されたルールを対応付ける。
   * @param repo 編集元のミラー（統合で取り込む行は追加編集元）
   * @param sha 編集元コミット
   * @param planned 編集レシピの計画
   * @returns 変更ファイル
   */
  private async sourceChanges(repo: string, sha: Sha, planned: PlannedCommit | undefined): Promise<FileChangeEntry[]> {
    const { parsed } = await this.summary(repo, sha);
    const files = await this.diffCommits(repo, parsed.parents[0] ?? EMPTY_TREE_SHA, sha);
    this.annotatePlannedFiles(planned, 'left', files);
    return files;
  }

  /**
   * 行に対応する編集レシピの計画を返す。統合で追加する行は、取り込み元の計画を使う。
   * @param view 履歴ビュー
   * @param row 行
   * @returns 計画（なければ undefined）
   */
  private plannedFor(view: HistoryView, row: CompareRow): PlannedCommit | undefined {
    if (row.integrated) return view.integrationPlanned?.get(row.integrated.from)?.commit;
    return view.planned.get(row.origSha);
  }

  /**
   * 選択した断面の全ファイルを、表示側のツリーから取得する。
   * @param viewId ビュー ID
   * @param side 左右
   * @param index 選択行
   * @returns 断面に存在するファイル
   */
  async treeFiles(viewId: number, side: HistorySide, index: number): Promise<FileChangeEntry[]> {
    const view = this.view(viewId);
    const row = view.pair[side].rows[index];
    if (!row?.sha) return [];
    const repo = this.repoOf(view, side);
    const predicted = this.isPredicted(view, side);
    const { parsed } = await this.viewSummary(view, side, row.sha);
    const reader = predicted ? this.predictionReader(view) : this.reader(repo);
    const files: FileChangeEntry[] = [];
    await walkTreeDiff(reader, null, parsed.tree, (path, _before, after) => {
      if (!after) return;
      files.push({
        path,
        status: '',
        oldPath: null,
        oldBlob: after.sha,
        newBlob: after.sha,
        added: null,
        deleted: null,
      });
    });
    this.annotatePlannedFiles(this.plannedFor(view, row), side, files);
    return files;
  }

  /**
   * 1. 処理名: 2コミット比較
   * 2. 処理概要: 同じ側の2行のコミット間の変更ファイルを返す。
   * 3. 実装理由: 1つ目を選択した状態で Ctrl+クリックした2つ目との差分を表示するため（docs/specs/gui-views.md 2.5.3）。
   * @param viewId ビュー ID
   * @param side 左右
   * @param from 比較元の行番号
   * @param to 比較先の行番号
   * @returns 変更ファイル（空欄行は空）
   */
  async compareRows(viewId: number, side: HistorySide, from: number, to: number): Promise<FileChangeEntry[]> {
    const view = this.view(viewId);
    const rows = view.pair[side].rows;
    const before = rows[from]?.sha;
    const after = rows[to];
    if (!before || !after?.sha) return [];
    const files = await this.diffRows(view, side, before, after.sha);
    this.annotatePlannedFiles(this.plannedFor(view, after), side, files);
    return files;
  }

  /**
   * 1. 処理名: 対応比較
   * 2. 処理概要: 左側の行の元コミットと、その新コミットのメタデータ差分・書き換えで変化したファイルを返す。
   *    予測では計画済みコミットの変更ファイルだけを返す。
   * 3. 実装理由: 書き換えの結果を、旧オブジェクトを出力リポジトリへ持ち込まずに確認するため（docs/architecture.md 第8節）。
   * @param viewId ビュー ID
   * @param index 左側の行番号
   * @returns 対応比較（未処理・ドロップ等で新コミットがなければ newSha: null）
   */
  async correspondence(viewId: number, index: number): Promise<Correspondence | null> {
    const view = this.view(viewId);
    const origSha = view.pair.left.rows[index]?.sha;
    if (!origSha) return null;
    if (view.plan) return this.predictedCorrespondence(view.planned.get(origSha), origSha);
    const newSha = view.records.get(origSha)?.newSha ?? null;
    const record = view.records.get(origSha);
    if (!newSha || record?.outcome === 'dropped_empty' || record?.outcome === 'squashed_into_next')
      return { origSha, newSha: null, predicted: false, metadata: [], files: [] };
    const { layout } = this.deps.workspace;
    const [before, after] = await Promise.all([
      this.summary(layout.sourceMirror, origSha),
      this.summary(layout.outputRepo, newSha),
    ]);
    const [beforeTree, afterTree] = await Promise.all([
      this.listTree(layout.sourceMirror, origSha),
      this.listTree(layout.outputRepo, newSha),
    ]);
    return {
      origSha,
      newSha,
      predicted: false,
      metadata: this.metadataDiff(before, after),
      files: compareTreeLists(beforeTree, afterTree),
    };
  }

  /**
   * 1. 処理名: 読み取り専用差分
   * 2. 処理概要: 両側の blob を読み、テキストなら unified diff、バイナリ・巨大ファイルならサイズと blob ID を返す。
   * 3. 実装理由: 編集・マージ機能を持たない差分表示を、リポジトリをまたぐ比較にも同じ方法で提供するため。
   * @param request 差分の要求
   * @returns 差分
   */
  fileDiff(request: FileDiffRequest): Promise<FileDiff> {
    const view = this.view(request.viewId);
    return this.blobDiff(this.blobSource(view, request.before), this.blobSource(view, request.after));
  }

  /**
   * 差分ビューに元と変更後の全文を返す。バイナリと巨大ファイルにはサイズと ID を返す。
   * @param request 差分の要求
   * @returns ファイル内容
   */
  fileContent(request: FileDiffRequest): Promise<FileContent> {
    const view = this.view(request.viewId);
    if (request.rule) return this.replacementContent(view, request, request.rule);
    return this.compareBlobs(
      this.blobSource(view, request.before),
      this.blobSource(view, request.after),
      (before, after) => ({
        kind: 'text',
        before: decodeFileText(before),
        after: decodeFileText(after),
      }),
    );
  }

  /**
   * 置換ルールを登録順に適用し、選んだルールだけの変化を表示する。
   * @param view 履歴ビュー
   * @param request 置換全体の開始・終了地点
   * @param step 選択したルール
   * @returns 選択ルールの直前・直後
   */
  private async replacementContent(
    view: HistoryView,
    request: FileDiffRequest,
    step: NonNullable<FileDiffRequest['rule']>,
  ): Promise<FileContent> {
    const source = this.blobSource(view, request.before);
    const first = await this.readBlob(source);
    if (!first) throw notFound('置換元のファイルがありません。');
    const definitions = view.recipe.replaceRules;
    const ruleId = definitions[step.number - 1]?.id;
    const { compiled } = compileReplaceRules(definitions);
    const rules = rulesForTarget(compiled, step.target, request.after.path);
    const index = rules.findIndex((rule) => rule.id === ruleId);
    const rule = rules[index];
    if (!rule) throw notFound('置換ルールが見つかりません。');
    const forPath = step.target === 'filePath';
    const start = forPath ? Buffer.from(request.before.path, 'utf8') : first;
    const before = applyReplaceRules(start, rules.slice(0, index)).bytes;
    const after = applyReplaceRules(before, [rule]).bytes;
    if (forPath) {
      const result = await this.fileContent({ viewId: request.viewId, before: request.before, after: request.before });
      return { ...result, paths: { before: before.toString('utf8'), after: after.toString('utf8') } };
    }
    if (Math.max(before.length, after.length) > MAX_DIFF_BYTES) {
      return {
        kind: 'too_large',
        oldSize: before.length,
        newSize: after.length,
        oldBlob: hashGitObject('blob', before),
        newBlob: hashGitObject('blob', after),
      };
    }
    return { kind: 'text', before: decodeFileText(before), after: decodeFileText(after) };
  }

  /**
   * 1. 処理名: SHA 指定のコミット詳細
   * 2. 処理概要: ソースミラーまたは出力リポジトリのコミットのメタデータ・メッセージ・参照と、第1親との変更ファイルを返す。
   * 3. 実装理由: MCP の commit_get が表示中の行ではなく SHA でコミットを指定するため（docs/specs/mcp-interface.md 4.6）。
   * @param ref コミットの指定
   * @returns コミット詳細
   */
  async commitBySha(ref: CommitRef): Promise<CommitDetail> {
    const repo = this.repositoryOf(ref.side);
    const summary = await this.existingCommit(repo, ref.sha);
    const parent = summary.parsed.parents[0] ?? EMPTY_TREE_SHA;
    const [refs, files] = await Promise.all([this.refsOf(ref), this.diffCommits(repo, parent, ref.sha)]);
    return {
      sha: ref.sha,
      parents: summary.parsed.parents,
      author: personInfo(summary.parsed.author),
      committer: personInfo(summary.parsed.committer),
      message: summary.message,
      refs,
      files,
    };
  }

  /**
   * 1. 処理名: SHA 指定の差分
   * 2. 処理概要: 2つのコミットの変更ファイルと本文差分を返す。同じリポジトリなら diff-tree、リポジトリをまたぐ場合は
   *    ツリーの一覧を突き合わせる。path を指定するとそのファイル（改名元を含む）だけを返す。
   * 3. 実装理由: MCP の diff_get で、旧オブジェクトを出力リポジトリへ持ち込まずに編集の前後を比べるため。
   * @param from 比較元
   * @param to 比較先
   * @param path 対象のパス（省略時はすべて）
   * @returns 差分（本文差分は MAX_DIFF_FILES 件まで）
   */
  async diffBySha(from: CommitRef, to: CommitRef, path: string | null): Promise<CommitDiff> {
    const fromRepo = this.repositoryOf(from.side);
    const toRepo = this.repositoryOf(to.side);
    await Promise.all([this.existingCommit(fromRepo, from.sha), this.existingCommit(toRepo, to.sha)]);
    const entries =
      from.side === to.side
        ? await this.diffCommits(fromRepo, from.sha, to.sha)
        : compareTreeLists(await this.listTree(fromRepo, from.sha), await this.listTree(toRepo, to.sha));
    const selected = path === null ? entries : entries.filter((entry) => entry.path === path || entry.oldPath === path);
    const files = await Promise.all(
      selected.slice(0, MAX_DIFF_FILES).map(async (entry) => ({
        ...entry,
        diff: await this.blobDiff(
          { repo: fromRepo, blob: entry.oldBlob, path: entry.oldPath ?? entry.path },
          { repo: toRepo, blob: entry.newBlob, path: entry.path },
        ),
      })),
    );
    return { files, total: selected.length, truncated: selected.length > MAX_DIFF_FILES };
  }

  /**
   * 1. 処理名: 差分の片側のリポジトリ
   * 2. 処理概要: 差分の片側を読むリポジトリの絶対パスを返す。
   * 3. 実装理由: 外部ツールで差分を開く際に、blob を読むリポジトリを決めるため。
   * @param viewId ビュー ID
   * @param side 差分の片側
   * @returns リポジトリの絶対パス
   */
  repositoryFor(viewId: number, side: DiffSide): string {
    return this.repoOf(this.view(viewId), side.side);
  }

  /**
   * 1. 処理名: 追加編集元の履歴を閉じる
   * 2. 処理概要: 該当するビューとキャッシュを破棄し、常駐 Git を終了する。
   * 3. 実装理由: Windows でも作業用ミラーの削除前にファイルロックを解放するため。
   * @param id 追加編集元 ID
   * @returns 常駐 Git の終了
   */
  async closeAdditionalSource(id: string): Promise<void> {
    const mirror = additionalSourceMirror(this.deps.workspace.layout, id);
    for (const [viewId, view] of this.views) {
      if (view.sourceMirror === mirror || view.plan?.integration?.sourceId === id) this.views.delete(viewId);
    }
    for (const key of this.summaries.keys()) {
      if (key.startsWith(`${mirror}\0`) || key.endsWith(`\0${mirror}`)) this.summaries.delete(key);
    }
    const reader = this.readers.get(mirror);
    this.readers.delete(mirror);
    await reader?.close();
  }

  /**
   * 1. 処理名: 終了処理
   * 2. 処理概要: 常駐の cat-file プロセスを終了し、キャッシュを捨てる。
   * 3. 実装理由: ワークスペースを閉じる際にプロセスを残さないため。
   */
  async close(): Promise<void> {
    const readers = [...this.readers.values()];
    this.readers.clear();
    this.summaries.clear();
    this.views.clear();
    await Promise.all(readers.map((reader) => reader.close()));
  }

  /**
   * 1. 処理名: 編集後の内容の取得
   * 2. 処理概要: 予測は Dry-Run から、リプレイ・完了は commit-map から編集後の内容を作る。予測できなければ全行を未処理とする。
   * 3. 実装理由: 画面ごとに異なる右側の内容（docs/specs/gui-views.md 2.5.2）を同じ形にそろえるため。
   * @param source 右側の内容
   * @param recipe 編集レシピ
   * @returns 編集後の内容と、その元データ
   */
  private async editedCells(
    source: HistorySource,
    recipe: RewriteRecipe,
  ): Promise<{
    cells: Map<Sha, EditedCell>;
    plan: DryRunResult | null;
    records: Map<Sha, CommitMapRecord>;
    predictionError: string | null;
  }> {
    if (source === 'plan') {
      try {
        const plan = await this.deps.predict(recipe);
        const cells = cellsFromPlan(plan.commits, Object.keys(recipe.commitEdits));
        return { cells, plan, records: new Map(), predictionError: null };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { cells: new Map(), plan: null, records: new Map(), predictionError: message };
      }
    }
    const { records } = await readJsonl<CommitMapRecord>(this.deps.workspace.layout.commitMap);
    const repository = await this.deps.plan.repositoryInfo();
    const parents = new Map([...repository.dag].map(([sha, commit]) => [sha, commit.parents]));
    return {
      cells: cellsFromRecords(records, parents),
      plan: null,
      records: new Map(records.map((record) => [record.origSha, record])),
      predictionError: null,
    };
  }

  /**
   * 1. 処理名: 履歴ビューの取得
   * 2. 処理概要: ビュー ID に対応するビューを返す。なければエラーとする。
   * 3. 実装理由: 古いビュー ID での要求を明確に失敗させるため。
   * @param viewId ビュー ID
   * @returns ビュー
   */
  private view(viewId: number): HistoryView {
    const view = this.views.get(viewId);
    if (!view) throw notFound('履歴ビューが見つかりません。開き直してください');
    return view;
  }

  /**
   * 1. 処理名: 予測側の判定
   * 2. 処理概要: 指定した側が予測（新オブジェクトが存在しない）かを判定する。
   * 3. 実装理由: 予測の右側では、詳細・差分を出力リポジトリから読まないようにするため。
   * @param view ビュー
   * @param side 左右
   * @returns 予測なら true
   */
  private isPredicted(view: HistoryView, side: HistorySide): boolean {
    return side === 'right' && view.info.source === 'plan';
  }

  /**
   * 1. 処理名: 側ごとのリポジトリ
   * 2. 処理概要: 左（と予測の右）はソースミラー、リプレイ・完了の右は出力リポジトリを返す。
   * 3. 実装理由: 旧オブジェクトの除去後も元側をミラーから読めるようにするため。
   * @param view ビュー
   * @param side 左右
   * @returns リポジトリの絶対パス
   */
  private repoOf(view: HistoryView, side: HistorySide): string {
    const { layout } = this.deps.workspace;
    return side === 'left' || this.isPredicted(view, side)
      ? (view.sourceMirror ?? layout.sourceMirror)
      : layout.outputRepo;
  }

  /**
   * 1. 処理名: 行の組み立て
   * 2. 処理概要: 表示データの行に、件名・Author・日時とレイアウトを付ける。
   * 3. 実装理由: 範囲内の行だけコミットを読み出すため。
   * @param view ビュー
   * @param side 左右
   * @param index 行番号
   * @returns 行
   */
  private async toRow(view: HistoryView, side: HistorySide, index: number): Promise<HistoryRow> {
    const sideData = view.pair[side];
    const row = sideData.rows[index] as CompareRow;
    const summary = await this.summaryOf(view, side, row);
    return {
      index,
      sha: row.sha,
      origSha: row.origSha,
      placeholder: row.placeholder,
      subject: row.integrated?.subject ?? summary?.message.split('\n', 1)[0] ?? '',
      authorName: row.integrated?.authorName ?? summary?.parsed.author.name ?? '',
      authorTime: summary ? unixTime(summary.parsed.author.date) : (row.integrated?.authorTime ?? null),
      ...(row.integrated ? { integration: true } : {}),
      refs: row.refs,
      layout: sideData.layout.rows[index] ?? { lane: null, color: null, isMerge: false, hasRefs: false, segments: [] },
      badges: side === 'left' && this.hasRecipeDeletion(view, row.origSha) ? ['deletions', ...row.badges] : row.badges,
      ...(row.replacementRuleNumbers ? { replacementRuleNumbers: row.replacementRuleNumbers } : {}),
      counterpart: row.counterpart,
    };
  }

  /**
   * 選択した履歴の計画または確定記録にファイル削除があるか確認する。
   * @param view ビュー
   * @param sha 元コミット
   * @returns ファイル削除の影響がある場合 true
   */
  private hasRecipeDeletion(view: HistoryView, sha: Sha): boolean {
    return view.planned.get(sha)?.changes.deletions ?? view.records.get(sha)?.changes.deletions ?? false;
  }

  /**
   * 1. 処理名: 行のコミット情報
   * 2. 処理概要: 行のコミットを読み出す。空欄行は null とする。
   * 3. 実装理由: グラフとコミット詳細で同じ予測メタデータを使うため。
   * @param view ビュー
   * @param side 左右
   * @param row 行
   * @returns コミット情報または null
   */
  private summaryOf(view: HistoryView, side: HistorySide, row: CompareRow): Promise<CommitSummary | null> {
    if (row.integrated) return Promise.resolve(null);
    if (row.sha === null) return Promise.resolve(null);
    return this.viewSummary(view, side, row.sha);
  }

  /**
   * 予測で生成したコミットを優先し、既存コミットはリポジトリから読む。
   * @param view ビュー
   * @param side 左右
   * @param sha コミット ID
   * @returns コミット概要
   */
  private viewSummary(view: HistoryView, side: HistorySide, sha: Sha): Promise<CommitSummary> {
    const predicted = this.isPredicted(view, side);
    const object = predicted && view.plan && this.deps.plan.predictedObject(view.plan, sha);
    if (!object) return this.summary(this.repoOf(view, side), sha, predicted ? this.predictionMirror(view) : undefined);
    const parsed = parseCommit(object.content);
    return Promise.resolve({ parsed, message: parsed.message.toString('utf8') });
  }

  /**
   * 1. 処理名: コミット情報の読み出し
   * 2. 処理概要: 常駐 cat-file でコミットを読み、解析結果をキャッシュする。
   * 3. 実装理由: スクロールのたびに同じコミットを読み直さないため。
   * @param repo リポジトリ
   * @param sha コミット
   * @param additional 追加編集元の読み取り先
   * @returns コミット情報
   */
  private summary(repo: string, sha: Sha, additional?: string): Promise<CommitSummary> {
    const key = additional ? `${repo}\0${sha}\0${additional}` : `${repo}\0${sha}`;
    let cached = this.summaries.get(key);
    if (!cached) {
      const fallback = additional ? this.reader(additional) : undefined;
      cached = this.reader(repo)
        .read(sha)
        .then((object) => object ?? fallback?.read(sha))
        .then((object) => {
          if (object?.type !== 'commit') throw new Error(`コミットを読めません: ${sha}`);
          const parsed = parseCommit(object.content);
          return { parsed, message: parsed.message.toString('utf8') };
        });
      // 読めなかった結果は残さない（出力リポジトリには後から作られるコミットがあるため）
      cached.catch(() => this.summaries.delete(key));
      this.summaries.set(key, cached);
    }
    return cached;
  }

  /**
   * 1. 処理名: 統合予測の追加編集元
   * 2. 処理概要: 予測を作った時点の追加編集元ミラーを参照する。
   * 3. 実装理由: 統合後の親やファイル内容を対応する読み取り専用のミラーから取得するため。
   * @param view ビュー
   * @returns 追加編集元ミラーのパス
   */
  private predictionMirror(view: HistoryView): string | undefined {
    const id = view.plan?.integration?.sourceId;
    return id && view.info.integrationScope !== 'before'
      ? additionalSourceMirror(this.deps.workspace.layout, id)
      : undefined;
  }

  /**
   * 1. 処理名: 常駐 cat-file の取得
   * 2. 処理概要: リポジトリごとに1つの cat-file プロセスを起動して再利用する。
   * 3. 実装理由: 大量のコミットの読み出しでプロセス起動回数を抑えるため。
   * @param repo リポジトリ
   * @returns cat-file
   */
  private reader(repo: string): CatFileBatch {
    let reader = this.readers.get(repo);
    if (!reader) {
      reader = CatFileBatch.start(this.deps.git, repo);
      this.readers.set(repo, reader);
    }
    return reader;
  }

  /**
   * 予測のオブジェクトをミラーのオブジェクトと合わせて読む。
   * @param view ビュー
   * @returns 読み出し口
   */
  private predictionReader(view: HistoryView): GitObjectReader {
    const mirror = this.reader(this.deps.workspace.layout.sourceMirror);
    const path = this.predictionMirror(view);
    const additional = path ? this.reader(path) : undefined;
    return {
      read: async (sha) =>
        (view.plan && this.deps.plan.predictedObject(view.plan, sha)) ||
        (await mirror.read(sha)) ||
        additional?.read(sha) ||
        null,
    };
  }

  /**
   * 選択した側のコミット間の変更を返す。
   * @param view ビュー
   * @param side 左右
   * @param before 比較元のコミットまたは空ツリー
   * @param after 比較先のコミット
   * @returns 変更ファイル
   */
  private async diffRows(view: HistoryView, side: HistorySide, before: Sha, after: Sha): Promise<FileChangeEntry[]> {
    if (!this.isPredicted(view, side)) return this.diffCommits(this.repoOf(view, side), before, after);
    const treeOf = async (sha: Sha): Promise<Sha> =>
      sha === EMPTY_TREE_SHA ? sha : (await this.viewSummary(view, side, sha)).parsed.tree;
    const [oldTree, newTree] = await Promise.all([treeOf(before), treeOf(after)]);
    return diffPredictedTrees(this.predictionReader(view), oldTree, newTree);
  }

  /**
   * 表示側に合わせて差分の読み出し元を決める。
   * @param view ビュー
   * @param side 差分の片側
   * @returns 読み出し元
   */
  private blobSource(view: HistoryView, side: DiffSide): BlobSource {
    return {
      repo: this.repoOf(view, side.side),
      path: side.path,
      blob: side.blob,
      // 統合で取り込む行の編集元の blob は追加編集元にあるため、左側も予測の読み出し口で読む
      ...(this.isPredicted(view, side.side) || (view.plan && this.predictionMirror(view))
        ? { reader: this.predictionReader(view) }
        : {}),
    };
  }

  /**
   * 1. 処理名: コミット間の変更ファイル
   * 2. 処理概要: diff-tree の raw と numstat を突き合わせ、改名を含む変更ファイルと行数を返す。
   * 3. 実装理由: 変更ファイル一覧（A / M / D / R と増減行数）を表示するため。
   * @param repo リポジトリ
   * @param from 比較元（コミットまたはツリー）
   * @param to 比較先コミット
   * @returns 変更ファイル
   */
  private async diffCommits(repo: string, from: string, to: Sha): Promise<FileChangeEntry[]> {
    const base = ['diff-tree', '-r', '-z', '-M', '--no-commit-id'];
    const [raw, numstat] = await Promise.all([
      this.deps.git.runText([...base, '--raw', from, to], { cwd: repo }),
      this.deps.git.runText([...base, '--numstat', from, to], { cwd: repo }),
    ]);
    return withLineCounts(parseRawDiff(raw), parseNumstat(numstat));
  }

  /**
   * 1. 処理名: ツリーの一覧
   * 2. 処理概要: コミットのツリーを再帰的に一覧にする。
   * 3. 実装理由: リポジトリをまたぐ比較で元ツリーと新ツリーを突き合わせるため。
   * @param repo リポジトリ
   * @param sha コミット
   * @returns パス → エントリ
   */
  private async listTree(repo: string, sha: Sha): Promise<ReturnType<typeof parseTreeList>> {
    return parseTreeList(await this.deps.git.runText(['ls-tree', '-r', '-z', sha], { cwd: repo }));
  }

  /**
   * 1. 処理名: メタデータの差分
   * 2. 処理概要: Author・Committer・メッセージのうち、変化したものを返す。
   * 3. 実装理由: 対応比較でメタデータの変化を示すため。
   * @param before 元コミット
   * @param after 新コミット
   * @returns 変化したメタデータ
   */
  private metadataDiff(before: CommitSummary, after: CommitSummary): Correspondence['metadata'] {
    const pairs: Correspondence['metadata'] = [
      {
        field: 'author',
        before: personText(personInfo(before.parsed.author)),
        after: personText(personInfo(after.parsed.author)),
      },
      {
        field: 'committer',
        before: personText(personInfo(before.parsed.committer)),
        after: personText(personInfo(after.parsed.committer)),
      },
      { field: 'message', before: before.message, after: after.message },
    ];
    return pairs.filter((pair) => pair.before !== pair.after);
  }

  /**
   * 1. 処理名: 予測の対応比較
   * 2. 処理概要: 計画済みコミットのルールの影響を受けたファイルを、変更種別に応じた状態で返す。
   * 3. 実装理由: 予測では新オブジェクトがないため、影響を受けたファイルの一覧だけを示すため。
   * @param commit 計画済みコミット
   * @param origSha 元コミット
   * @returns 対応比較
   */
  private predictedCorrespondence(commit: PlannedCommit | undefined, origSha: Sha): Correspondence {
    const removed = removedFilesOf(commit?.changedFiles ?? []);
    const files = (commit?.changedFiles ?? []).map(
      (file): FileChangeEntry =>
        removed.get(file.path) ?? {
          status: file.kinds.includes('deleted') ? 'D' : file.kinds.includes('renamed') ? 'R' : 'M',
          path: file.path,
          oldPath: null,
          oldBlob: null,
          newBlob: null,
          added: null,
          deleted: null,
        },
    );
    const replacements = replacementsOf(commit?.changedFiles ?? []);
    return {
      origSha,
      newSha: commit?.newSha ?? null,
      predicted: true,
      metadata: [],
      files,
      ...(replacements.length > 0 ? { replacements } : {}),
    };
  }

  /**
   * レシピが影響したファイルを照合し、予測の差分に現れない削除と置換も返す。
   * @param planned 編集レシピの計画
   * @param side 左右
   * @param files コミット間の変更ファイル（該当行を更新する）
   * @returns 別途表示するファイル
   */
  private annotatePlannedFiles(
    planned: PlannedCommit | undefined,
    side: HistorySide,
    files: FileChangeEntry[],
  ): Pick<CommitDetail, 'otherReplacements' | 'removedFiles'> {
    if (!planned) return {};
    const otherReplacements = markFileReplacements(files, replacementsOf(planned.changedFiles), side === 'left');
    const removed = removedFilesOf(planned.changedFiles);
    if (side === 'left') {
      for (const entry of files) {
        if (removed.delete(entry.path)) entry.recipeDeletion = true;
      }
    }
    return {
      ...(otherReplacements.length > 0 ? { otherReplacements } : {}),
      ...(removed.size > 0 ? { removedFiles: [...removed.values()] } : {}),
    };
  }

  /**
   * 1. 処理名: blob の読み出し
   * 2. 処理概要: 差分の片側の blob を読む（存在しない側は null）。
   * 3. 実装理由: 差分表示の本文を得るため。
   * @param source 読むリポジトリと blob
   * @returns 内容または null
   */
  private async readBlob(source: BlobSource): Promise<Buffer | null> {
    if (source.blob === null) return null;
    const object = await (source.reader ?? this.reader(source.repo)).read(source.blob);
    if (object?.type !== 'blob') throw new Error(`blob を読めません: ${source.blob}`);
    return object.content;
  }

  /**
   * 1. 処理名: blob の差分
   * 2. 処理概要: 両側の blob を読み、テキストなら unified diff、バイナリ・巨大ファイルならサイズと blob ID を返す。
   * 3. 実装理由: 画面の差分表示と MCP の diff_get で、同じ方法で差分を作るため。
   * @param beforeSource 変更前
   * @param afterSource 変更後
   * @returns 差分
   */
  private blobDiff(beforeSource: BlobSource, afterSource: BlobSource): Promise<FileDiff> {
    return this.compareBlobs(beforeSource, afterSource, (before, after) => ({
      kind: 'text',
      patch: createTwoFilesPatch(
        `a/${beforeSource.path}`,
        `b/${afterSource.path}`,
        before?.toString('utf8') ?? '',
        after?.toString('utf8') ?? '',
      ),
    }));
  }

  /**
   * 差分の両側を読み、サイズとバイナリ判定を GUI と MCP で共有する。
   * @param beforeSource 変更前
   * @param afterSource 変更後
   * @param toText テキストの場合の変換
   * @returns 呼び出し元が必要とする本文、またはファイルの概要
   */
  private async compareBlobs<T>(
    beforeSource: BlobSource,
    afterSource: BlobSource,
    toText: (before: Buffer | null, after: Buffer | null) => T,
  ): Promise<T | Exclude<FileDiff, { kind: 'text' }>> {
    const [before, after] = await Promise.all([this.readBlob(beforeSource), this.readBlob(afterSource)]);
    const sizes = { oldSize: before?.length ?? null, newSize: after?.length ?? null };
    const blobs = { oldBlob: beforeSource.blob, newBlob: afterSource.blob };
    if ((before?.length ?? 0) > MAX_DIFF_BYTES || (after?.length ?? 0) > MAX_DIFF_BYTES)
      return { kind: 'too_large', ...sizes, ...blobs };
    if ((before && containsNulByte(before)) || (after && containsNulByte(after)))
      return { kind: 'binary', ...sizes, ...blobs };
    return toText(before, after);
  }

  /**
   * 1. 処理名: リポジトリの絶対パス
   * 2. 処理概要: source はソースミラー、output は出力リポジトリの絶対パスを返す。
   * 3. 実装理由: SHA 指定の操作で読むリポジトリを決めるため。
   * @param side リポジトリ
   * @returns 絶対パス
   */
  private repositoryOf(side: RepositorySide): string {
    const { layout } = this.deps.workspace;
    return side === 'source' ? layout.sourceMirror : layout.outputRepo;
  }

  /**
   * 1. 処理名: 存在するコミットの読み出し
   * 2. 処理概要: コミットを読み出す。読めなければ NOT_FOUND とする。
   * 3. 実装理由: 存在しない SHA の指定を、内部エラーではなく「見つからない」として返すため。
   * @param repo リポジトリ
   * @param sha コミット
   * @returns コミット情報
   */
  private async existingCommit(repo: string, sha: Sha): Promise<CommitSummary> {
    try {
      return await this.summary(repo, sha);
    } catch {
      throw notFound(`コミットが見つかりません: ${sha}`);
    }
  }

  /**
   * 1. 処理名: コミットを指す参照
   * 2. 処理概要: ソースミラーは取り込み時の参照スナップショット、出力リポジトリは現在の参照から、コミットを指すものを返す。
   * 3. 実装理由: コミット詳細に所属するブランチ・タグを示すため。
   * @param ref コミットの指定
   * @returns 参照名
   */
  private async refsOf(ref: CommitRef): Promise<string[]> {
    if (ref.side === 'source') return (await this.deps.plan.repositoryInfo()).refsByCommit.get(ref.sha) ?? [];
    const text = await this.deps.git.runText(['for-each-ref', '--points-at', ref.sha, '--format=%(refname)'], {
      cwd: this.repositoryOf('output'),
    });
    return text.split('\n').filter((line) => line !== '');
  }
}
