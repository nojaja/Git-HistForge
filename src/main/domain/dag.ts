import type { Sha } from '@shared/types';
import { MinHeap } from './min-heap';

/**
 * 1. 処理名: DAG のコミット
 * 2. 処理概要: トポロジカルソートに必要なコミットの情報（SHA・親・Committer 日時）。
 * 3. 実装理由: コミットオブジェクトの全情報を持たずに DAG 解析を行えるようにするため。
 */
export interface DagCommit {
  sha: Sha;
  /** 親 SHA（順序どおり）。 */
  parents: readonly Sha[];
  /** Committer 日時（UNIX 秒）。 */
  committerTime: number;
}

/** DAG の解析エラー種別。 */
export type DagErrorCode = 'UNKNOWN_TIP' | 'CYCLE';

/**
 * 1. 処理名: DAG 解析エラー
 * 2. 処理概要: 存在しない先端の指定や循環など、DAG を解析できないことを表す例外。
 * 3. 実装理由: 呼び出し側でエラー種別に応じた通知を行えるようにするため。
 */
export class DagError extends Error {
  /**
   * 1. 処理名: DAG 解析エラー生成
   * 2. 処理概要: エラー種別とメッセージからエラーを生成する。
   * 3. 実装理由: エラー種別を構造的に参照できるようにするため。
   * @param code エラー種別
   * @param message メッセージ
   */
  constructor(
    readonly code: DagErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'DagError';
  }
}

/**
 * 1. 処理名: 到達可能コミットの収集
 * 2. 処理概要: 指定した先端から親をたどって到達できるコミットの集合を返す。表にない親（外部親）はたどらない。
 * 3. 実装理由: 選択したブランチだけをリプレイ・表示の対象にするため（docs/domain.md 2.1）。再帰しないので深い履歴でも安全。
 * @param commits コミット表
 * @param tips 先端の SHA 一覧
 * @returns 到達可能なコミットの SHA 集合
 */
export function collectReachable(commits: ReadonlyMap<Sha, DagCommit>, tips: readonly Sha[]): Set<Sha> {
  const reachable = new Set<Sha>();
  const stack: Sha[] = [];
  for (const tip of tips) {
    if (!commits.has(tip)) throw new DagError('UNKNOWN_TIP', `先端コミット ${tip} が見つかりません`);
    stack.push(tip);
  }
  for (let sha = stack.pop(); sha !== undefined; sha = stack.pop()) {
    const commit = commits.get(sha);
    if (!commit || reachable.has(sha)) continue;
    reachable.add(sha);
    stack.push(...commit.parents);
  }
  return reachable;
}

/**
 * 1. 処理名: 子コミット索引の構築
 * 2. 処理概要: 対象集合内の各コミットについて、対象集合内の子コミット一覧（SHA 昇順）を作る。
 * 3. 実装理由: Squash の分岐判定や表示で、親から子をたどる必要があるため。
 * @param commits コミット表
 * @param included 対象コミットの集合
 * @returns 親 SHA → 子 SHA 一覧
 */
export function buildChildrenIndex(commits: ReadonlyMap<Sha, DagCommit>, included: ReadonlySet<Sha>): Map<Sha, Sha[]> {
  const children = new Map<Sha, Sha[]>();
  for (const sha of [...included].sort()) {
    for (const parent of new Set(commits.get(sha)?.parents ?? [])) {
      if (!included.has(parent)) continue;
      const list = children.get(parent) ?? [];
      list.push(sha);
      children.set(parent, list);
    }
  }
  return children;
}

/**
 * 1. 処理名: 処理順の比較
 * 2. 処理概要: Committer 日時昇順、同時刻なら SHA 昇順で比較する。
 * 3. 実装理由: トポロジカル順が一意でない場合の決定論的な並び順（docs/domain.md 2.1）を定義するため。
 * @param a コミット a
 * @param b コミット b
 * @returns a が先なら負、後なら正
 */
function compareCommits(a: DagCommit, b: DagCommit): number {
  if (a.committerTime !== b.committerTime) return a.committerTime - b.committerTime;
  if (a.sha === b.sha) return 0;
  return a.sha < b.sha ? -1 : 1;
}

/**
 * 1. 処理名: 対象内の未処理親数の集計
 * 2. 処理概要: 各対象コミットについて、対象集合内にある親（重複除去）の数を数える。
 * 3. 実装理由: Kahn 法で「すべての親が処理済み」になったコミットを判定するため。
 * @param commits コミット表
 * @param included 対象コミットの集合
 * @returns SHA → 未処理の親の数
 */
function countPendingParents(commits: ReadonlyMap<Sha, DagCommit>, included: ReadonlySet<Sha>): Map<Sha, number> {
  const pending = new Map<Sha, number>();
  for (const sha of included) {
    const parents = new Set(commits.get(sha)?.parents ?? []);
    pending.set(sha, [...parents].filter((parent) => included.has(parent)).length);
  }
  return pending;
}

/**
 * 1. 処理名: トポロジカルソート
 * 2. 処理概要: 先端から到達可能なコミットを、すべての親が子より先になる順（親 → 子）に並べる。
 *    順序が一意でない場合は Committer 日時昇順 → SHA 昇順とする。
 * 3. 実装理由: リプレイ計画と履歴グラフの行順（docs/domain.md 2.1・6.1）を同じ決定論的な順序で作るため。
 * @param commits コミット表
 * @param tips 対象ブランチの先端 SHA 一覧
 * @returns 親 → 子の順に並べた SHA 一覧
 */
export function topologicalSort(commits: ReadonlyMap<Sha, DagCommit>, tips: readonly Sha[]): Sha[] {
  const included = collectReachable(commits, tips);
  const pending = countPendingParents(commits, included);
  const children = buildChildrenIndex(commits, included);
  const ready = new MinHeap<DagCommit>(compareCommits);
  for (const [sha, count] of pending) {
    if (count === 0) ready.push(commits.get(sha) as DagCommit);
  }
  const order: Sha[] = [];
  for (let commit = ready.pop(); commit !== undefined; commit = ready.pop()) {
    order.push(commit.sha);
    for (const child of children.get(commit.sha) ?? []) {
      const remaining = (pending.get(child) ?? 0) - 1;
      pending.set(child, remaining);
      if (remaining === 0) ready.push(commits.get(child) as DagCommit);
    }
  }
  if (order.length !== included.size) throw new DagError('CYCLE', 'コミットの親子関係が循環しています');
  return order;
}
