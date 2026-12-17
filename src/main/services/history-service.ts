import type {
  CommitDetail,
  CommitDiff,
  CommitMapRecord,
  CommitRef,
  Correspondence,
  DiffSide,
  DryRunResult,
  FileChangeEntry,
  FileDiff,
  FileDiffRequest,
  HistoryRow,
  HistoryRowsRequest,
  HistorySearchRequest,
  HistorySide,
  HistorySource,
  HistoryViewInfo,
  OpenHistoryRequest,
  PersonInfo,
  RepositorySide,
  RewriteRecipe,
  Sha,
} from '@shared/types';
import { createTwoFilesPatch } from 'diff';
import { type ParsedCommit, parseCommit } from '../domain/commit-object';
import { containsNulByte } from '../domain/content-class';
import { EMPTY_TREE_SHA } from '../domain/git-object';
import {
  buildCompareModel,
  type CompareModel,
  type ComparePair,
  type CompareRow,
  cellsFromPlan,
  cellsFromRecords,
  type EditedCell,
} from '../domain/history-compare';
import {
  compareTreeLists,
  createCommitMatcher,
  parseNumstat,
  parseRawDiff,
  parseTreeList,
  withLineCounts,
} from '../domain/tree-changes';
import { CatFileBatch } from '../infra/cat-file-batch';
import type { GitCli } from '../infra/git-cli';
import { readJsonl } from '../infra/jsonl-file';
import type { PlanService } from './plan-service';
import type { OpenedWorkspace } from './workspace-service';

/** 本文差分を表示する上限（docs/specs/gui-views.md 第3節）。 */
export const MAX_DIFF_BYTES = 1024 * 1024;

/** 保持する履歴ビューの数（古いものから捨てる）。 */
const MAX_VIEWS = 8;

/** SHA 指定の差分で本文差分を返すファイル数の上限。 */
export const MAX_DIFF_FILES = 50;

/** 差分の片側（読むリポジトリ・blob・パス）。 */
interface BlobSource {
  repo: string;
  blob: Sha | null;
  path: string;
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
}

/** 開いた履歴ビュー。 */
interface HistoryView {
  info: HistoryViewInfo;
  pair: ComparePair;
  /** 元コミット → 計画済みコミット（予測のみ）。 */
  plan: DryRunResult | null;
  /** 元コミット → 確定記録（リプレイ・完了のみ）。 */
  records: Map<Sha, CommitMapRecord>;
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
  private nextViewId = 1;
  private readonly readers = new Map<string, CatFileBatch>();
  private readonly summaries = new Map<string, Promise<CommitSummary>>();

  /**
   * 1. 処理名: 履歴表示サービスの生成
   * 2. 処理概要: 依存を保持する。
   * 3. 実装理由: ワークスペースごとにオブジェクトの読み出しを再利用するため。
   * @param deps 依存
   */
  constructor(private readonly deps: HistoryServiceDeps) {}

  /**
   * 1. 処理名: 履歴ビューを開く
   * 2. 処理概要: 元コミットの並びと編集後の内容（予測・確定記録）から表示データを計算し、ビュー ID と行数を返す。
   * 3. 実装理由: 全行のレイアウトを Main でまとめて計算し、Renderer は範囲指定で行を取得するため。
   * @param request 開く要求
   * @returns ビューの情報
   */
  async open(request: OpenHistoryRequest): Promise<HistoryViewInfo> {
    const { plan: planService, workspace } = this.deps;
    const recipe = request.recipe ?? workspace.store.current.recipe;
    const repository = await planService.repositoryInfo();
    const order = await planService.order(recipe);
    const { cells, plan, records, predictionError } = await this.editedCells(request.source, recipe);
    const model: CompareModel = buildCompareModel({
      original: order.map((sha) => ({ sha, parents: repository.dag.get(sha)?.parents ?? [] })),
      cells,
      refsByCommit: repository.refsByCommit,
    });
    const pair = model[request.mode];
    const info: HistoryViewInfo = {
      viewId: this.nextViewId++,
      source: request.source,
      mode: request.mode,
      left: { rowCount: pair.left.rows.length, laneCount: pair.left.layout.laneCount },
      right: { rowCount: pair.right.rows.length, laneCount: pair.right.layout.laneCount },
      predictionError,
    };
    this.views.set(info.viewId, { info, pair, plan, records });
    for (const id of [...this.views.keys()].slice(0, Math.max(0, this.views.size - MAX_VIEWS))) this.views.delete(id);
    return info;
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
   * 2. 処理概要: 指定した側の全行を、メッセージ・Author・SHA・参照名で照合し、該当する行番号を返す。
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
        const texts = summary
          ? [summary.message, summary.parsed.author.name, summary.parsed.author.email, ...row.refs]
          : row.refs;
        return matcher({ sha: row.sha, texts });
      }),
    );
    return matched.flatMap((hit, index) => (hit ? [index] : []));
  }

  /**
   * 1. 処理名: コミット詳細
   * 2. 処理概要: 指定した行のコミットのメタデータ・メッセージ・参照と、第1親との変更ファイルを返す。予測・空欄行は null。
   * 3. 実装理由: 詳細パネルの表示に使うため（docs/specs/gui-views.md 2.5.3）。
   * @param viewId ビュー ID
   * @param side 左右
   * @param index 行番号
   * @returns コミット詳細または null
   */
  async commitDetail(viewId: number, side: HistorySide, index: number): Promise<CommitDetail | null> {
    const view = this.view(viewId);
    const row = view.pair[side].rows[index];
    if (!row?.sha || this.isPredicted(view, side)) return null;
    const repo = this.repoOf(view, side);
    const summary = await this.summary(repo, row.sha);
    const parent = summary.parsed.parents[0] ?? EMPTY_TREE_SHA;
    return {
      sha: row.sha,
      parents: summary.parsed.parents,
      author: personInfo(summary.parsed.author),
      committer: personInfo(summary.parsed.committer),
      message: summary.message,
      refs: row.refs,
      files: await this.diffCommits(repo, parent, row.sha),
    };
  }

  /**
   * 1. 処理名: 2コミット比較
   * 2. 処理概要: 同じ側の2行のコミット間の変更ファイルを返す。
   * 3. 実装理由: 1つ目を選択した状態で Ctrl+クリックした2つ目との差分を表示するため（docs/specs/gui-views.md 2.5.3）。
   * @param viewId ビュー ID
   * @param side 左右
   * @param from 比較元の行番号
   * @param to 比較先の行番号
   * @returns 変更ファイル（予測・空欄行は空）
   */
  async compareRows(viewId: number, side: HistorySide, from: number, to: number): Promise<FileChangeEntry[]> {
    const view = this.view(viewId);
    const rows = view.pair[side].rows;
    const before = rows[from]?.sha;
    const after = rows[to]?.sha;
    if (!before || !after || this.isPredicted(view, side)) return [];
    return this.diffCommits(this.repoOf(view, side), before, after);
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
    if (view.plan) return this.predictedCorrespondence(view.plan, origSha);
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
    return this.blobDiff(
      { repo: this.repoOf(view, request.before.side), blob: request.before.blob, path: request.before.path },
      { repo: this.repoOf(view, request.after.side), blob: request.after.blob, path: request.after.path },
    );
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
        return { cells: cellsFromPlan(plan.commits), plan, records: new Map(), predictionError: null };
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
    return side === 'left' || this.isPredicted(view, side) ? layout.sourceMirror : layout.outputRepo;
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
      subject: summary?.message.split('\n', 1)[0] ?? '',
      authorName: summary?.parsed.author.name ?? '',
      authorTime: summary ? unixTime(summary.parsed.author.date) : null,
      refs: row.refs,
      layout: sideData.layout.rows[index] ?? { lane: null, color: null, isMerge: false, hasRefs: false, segments: [] },
      badges: row.badges,
      counterpart: row.counterpart,
    };
  }

  /**
   * 1. 処理名: 行のコミット情報
   * 2. 処理概要: 行のコミットを読み出す。予測の右側は対応する元コミットの情報を使い、空欄行は null とする。
   * 3. 実装理由: 予測では新オブジェクトがないため、元のメタデータで代わりに表示するため。
   * @param view ビュー
   * @param side 左右
   * @param row 行
   * @returns コミット情報または null
   */
  private summaryOf(view: HistoryView, side: HistorySide, row: CompareRow): Promise<CommitSummary | null> {
    if (row.sha === null) return Promise.resolve(null);
    const sha = this.isPredicted(view, side) ? row.origSha : row.sha;
    return this.summary(this.repoOf(view, side), sha);
  }

  /**
   * 1. 処理名: コミット情報の読み出し
   * 2. 処理概要: 常駐 cat-file でコミットを読み、解析結果をキャッシュする。
   * 3. 実装理由: スクロールのたびに同じコミットを読み直さないため。
   * @param repo リポジトリ
   * @param sha コミット
   * @returns コミット情報
   */
  private summary(repo: string, sha: Sha): Promise<CommitSummary> {
    const key = `${repo}\0${sha}`;
    let cached = this.summaries.get(key);
    if (!cached) {
      cached = this.reader(repo)
        .read(sha)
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
   * @param plan Dry-Run 結果
   * @param origSha 元コミット
   * @returns 対応比較
   */
  private predictedCorrespondence(plan: DryRunResult, origSha: Sha): Correspondence {
    const commit = plan.commits.find((item) => item.origSha === origSha);
    const files = (commit?.changedFiles ?? []).map(
      (file): FileChangeEntry => ({
        status: file.kinds.includes('deleted') ? 'D' : file.kinds.includes('renamed') ? 'R' : 'M',
        path: file.path,
        oldPath: null,
        oldBlob: null,
        newBlob: null,
        added: null,
        deleted: null,
      }),
    );
    return { origSha, newSha: commit?.newSha ?? null, predicted: true, metadata: [], files };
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
    const object = await this.reader(source.repo).read(source.blob);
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
  private async blobDiff(beforeSource: BlobSource, afterSource: BlobSource): Promise<FileDiff> {
    const [before, after] = await Promise.all([this.readBlob(beforeSource), this.readBlob(afterSource)]);
    const sizes = { oldSize: before?.length ?? null, newSize: after?.length ?? null };
    const blobs = { oldBlob: beforeSource.blob, newBlob: afterSource.blob };
    if ((before?.length ?? 0) > MAX_DIFF_BYTES || (after?.length ?? 0) > MAX_DIFF_BYTES)
      return { kind: 'too_large', ...sizes, ...blobs };
    if ((before && containsNulByte(before)) || (after && containsNulByte(after)))
      return { kind: 'binary', ...sizes, ...blobs };
    const patch = createTwoFilesPatch(
      `a/${beforeSource.path}`,
      `b/${afterSource.path}`,
      before?.toString('utf8') ?? '',
      after?.toString('utf8') ?? '',
    );
    return { kind: 'text', patch };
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
