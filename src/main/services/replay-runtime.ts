import {
  COMMIT_MAP_RECORD_VERSION,
  type CommitMapRecord,
  type CommitVerificationResult,
  type PlannedCommit,
  type RewriteRecipe,
  type Sha,
} from '@shared/types';
import { type ParsedCommit, parseCommit } from '../domain/commit-object';
import { topologicalSort } from '../domain/dag';
import { validateRecipe } from '../domain/recipe-validation';
import { ReplayPlanner, type RestoredCommit } from '../domain/replay-planner';
import type { WorkspaceLayout } from '../domain/workspace-layout';
import { CatFileBatch } from '../infra/cat-file-batch';
import type { GitCli } from '../infra/git-cli';
import { appendJsonl, readJsonl } from '../infra/jsonl-file';
import { readDag, readRefsSnapshot } from '../infra/mirror-repo';
import { ObjectWriter } from '../infra/object-writer';
import { OutputRepo, OutputRepoMerger } from '../infra/output-repo';

/** 新しいコミットを生成する確定種別。 */
const PRODUCING: ReadonlySet<PlannedCommit['outcome']> = new Set(['reused', 'rewritten', 'squash_result']);

/** 確定記録に付ける、計画結果以外の情報。 */
export interface ConfirmDetails {
  ruleTreeSha: Sha;
  manuallyModified: boolean;
  conflictResolved: boolean;
  verification: CommitVerificationResult;
  verifyAttempts: number;
  recipeRevision: number;
}

/**
 * 1. 処理名: 新しいコミットを生成するかの判定
 * 2. 処理概要: 確定種別が再利用・書き換え・統合後コミットのいずれかなら true を返す。
 * 3. 実装理由: ドロップ・統合元のコミットを検証・HEAD 付け替えの対象から外すため。
 * @param commit 計画済みコミット
 * @returns 新しいコミットを生成するなら true
 */
export function producesCommit(commit: Pick<PlannedCommit, 'outcome'>): boolean {
  return PRODUCING.has(commit.outcome);
}

/**
 * 1. 処理名: 確定記録からの復元情報の作成
 * 2. 処理概要: 確定記録を計画器へ復元する形に変える。対応先（mapsTo）は新 SHA を生成した元コミットから求める。
 * 3. 実装理由: commit-map.jsonl には mapsTo を保存しないため、新 SHA → 元コミットの対応から導くため。
 * @param records 確定記録
 * @returns 復元情報
 */
export function restoredCommits(records: readonly CommitMapRecord[]): RestoredCommit[] {
  const producerOf = new Map<Sha, Sha>();
  for (const record of records) {
    if (producesCommit(record) && record.newSha !== null) producerOf.set(record.newSha, record.origSha);
  }
  return records.map((record) => ({
    origSha: record.origSha,
    outcome: record.outcome,
    mapsTo: producesCommit(record) ? record.origSha : (producerOf.get(record.newSha ?? '') ?? null),
    newSha: record.newSha,
    newTreeSha: record.newTreeSha,
    newParents: record.newParents,
  }));
}

/** 実行環境の構成要素。 */
interface RuntimeParts {
  layout: WorkspaceLayout;
  /** リプレイ順（トポロジカル順）の元コミット。 */
  order: Sha[];
  /** ソースミラーのオブジェクト読み出し口。 */
  reader: CatFileBatch;
  writer: ObjectWriter;
  repo: OutputRepo;
  planner: ReplayPlanner;
  /** 確定記録（追記順）。 */
  records: CommitMapRecord[];
}

/**
 * 1. 処理名: リプレイの実行環境
 * 2. 処理概要: リプレイ順・DAG・参照スナップショット・計画器・オブジェクト書き込み器・出力リポジトリをまとめ、
 *    確定記録の読み込み（復元）と追記を行う。
 * 3. 実装理由: 開始・再開・手動介入の各操作で、同じ状態から続きを処理できるようにするため。
 */
export class ReplayRuntime {
  /** リプレイ順（トポロジカル順）の元コミット。 */
  readonly order: readonly Sha[];
  /** 計画器。 */
  readonly planner: ReplayPlanner;
  /** オブジェクト書き込み器。 */
  readonly writer: ObjectWriter;
  /** 出力リポジトリ。 */
  readonly repo: OutputRepo;
  private readonly layout: WorkspaceLayout;
  private readonly reader: CatFileBatch;
  private readonly confirmedRecords: CommitMapRecord[];
  private readonly confirmed = new Set<Sha>();
  private nextSeq: number;

  /**
   * 1. 処理名: 実行環境の生成
   * 2. 処理概要: 構成要素を受け取り、確定済みのコミットを記録する。
   * 3. 実装理由: open で非同期に準備した構成要素をまとめるため。
   * @param parts 構成要素
   */
  private constructor(parts: RuntimeParts) {
    this.order = parts.order;
    this.planner = parts.planner;
    this.writer = parts.writer;
    this.repo = parts.repo;
    this.layout = parts.layout;
    this.reader = parts.reader;
    this.confirmedRecords = parts.records;
    for (const record of parts.records) this.confirmed.add(record.origSha);
    this.nextSeq = (parts.records.at(-1)?.seq ?? 0) + 1;
  }

  /**
   * 1. 処理名: 実行環境の準備
   * 2. 処理概要: ソースミラーから DAG・参照を読み、リプレイ順と Squash グループを求め、確定記録を計画器へ復元する。
   * 3. 実装理由: 開始時・再起動後の再開時のどちらでも、確定済みの結果を前提として続きを計画するため。
   * @param git git CLI
   * @param layout ワークスペースのパス
   * @param recipe リプレイ開始時に固定したレシピ
   * @returns 実行環境
   */
  static async open(git: GitCli, layout: WorkspaceLayout, recipe: RewriteRecipe): Promise<ReplayRuntime> {
    const [dag, refs] = await Promise.all([
      readDag(git, layout.sourceMirror),
      readRefsSnapshot(git, layout.sourceMirror),
    ]);
    const validation = validateRecipe(recipe, { heads: refs.heads, commits: dag, refsByCommit: new Map() });
    const order = topologicalSort(
      dag,
      recipe.selectedBranches.map((branch) => refs.heads[branch] as Sha),
    );
    const reader = CatFileBatch.start(git, layout.sourceMirror);
    const repo = new OutputRepo(git, layout.outputRepo);
    const writer = new ObjectWriter(git, layout.outputRepo, layout.objectTempDir);
    const planner = new ReplayPlanner({
      reader,
      order,
      recipe,
      squashGroups: validation.squash.groups,
      sink: writer,
      merger: new OutputRepoMerger(repo, () => writer.flush()),
      pauseOnCollision: true,
    });
    const { records } = await readJsonl<CommitMapRecord>(layout.commitMap);
    for (const commit of restoredCommits(records)) await planner.restore(commit);
    return new ReplayRuntime({ layout, order, reader, writer, repo, planner, records });
  }

  /**
   * 1. 処理名: 確定記録の参照
   * 2. 処理概要: これまでの確定記録（追記順）を返す。
   * 3. 実装理由: 確定件数をセッションへ反映するため。
   * @returns 確定記録
   */
  get records(): readonly CommitMapRecord[] {
    return this.confirmedRecords;
  }

  /**
   * 1. 処理名: 次に処理するコミットの位置
   * 2. 処理概要: 指定位置以降で、まだ確定していない最初のコミットの位置を返す（なければ null）。
   * 3. 実装理由: Squash の構成コミットは最終コミットでまとめて確定するため、確定記録の件数ではなく
   *    確定済みかどうかで次の位置を決めるため。
   * @param from 探し始める位置
   * @returns 位置（0始まり）
   */
  nextIndex(from: number): number | null {
    for (let index = from; index < this.order.length; index++) {
      if (!this.confirmed.has(this.order[index] as Sha)) return index;
    }
    return null;
  }

  /**
   * 1. 処理名: 元コミットの読み出し
   * 2. 処理概要: ソースミラーから元コミットを読み、解析して返す。
   * 3. 実装理由: 検証用環境変数（元コミットの日時・Author）を求めるため。
   * @param sha 元コミット
   * @returns 解析結果
   */
  async readCommit(sha: Sha): Promise<ParsedCommit> {
    const object = await this.reader.read(sha);
    if (object?.type !== 'commit') throw new Error(`コミットを読み出せません: ${sha}`);
    return parseCommit(object.content);
  }

  /**
   * 1. 処理名: コミットの確定
   * 2. 処理概要: 計画済みコミットを確定記録として commit-map.jsonl へ追記する。
   * 3. 実装理由: 1コミット確定ごとに永続化し、中断・再開時の復元に使うため（docs/architecture.md 3.1）。
   * @param commits 確定するコミット（Squash は構成コミットすべて）
   * @param details 確定記録に付ける情報
   * @param at 確定時刻
   * @returns 追記した確定記録
   */
  async confirm(commits: readonly PlannedCommit[], details: ConfirmDetails, at: string): Promise<CommitMapRecord[]> {
    const appended: CommitMapRecord[] = [];
    for (const commit of commits) {
      const producing = producesCommit(commit);
      const record: CommitMapRecord = {
        v: COMMIT_MAP_RECORD_VERSION,
        seq: this.nextSeq++,
        replayIndex: commit.index + 1,
        origSha: commit.origSha,
        newSha: commit.newSha,
        newTreeSha: commit.newTreeSha,
        ruleTreeSha: details.ruleTreeSha,
        newParents: commit.newParents,
        outcome: commit.outcome,
        changes: commit.changes,
        manuallyModified: details.manuallyModified,
        conflictResolved: details.conflictResolved,
        verification: producing ? details.verification : 'not_target',
        verifyAttempts: producing ? details.verifyAttempts : 0,
        recipeRevision: details.recipeRevision,
        at,
      };
      await appendJsonl(this.layout.commitMap, record);
      this.confirmedRecords.push(record);
      this.confirmed.add(commit.origSha);
      appended.push(record);
    }
    return appended;
  }

  /**
   * 1. 処理名: 実行環境の終了
   * 2. 処理概要: 常駐している git プロセスを終了し、一時ファイルを消す。
   * 3. 実装理由: 停止・中止・最終化の後にプロセスやファイルロックを残さないため。
   */
  async close(): Promise<void> {
    await this.writer.close();
    await this.reader.close();
  }
}
