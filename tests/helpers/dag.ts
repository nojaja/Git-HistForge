import type { DagCommit } from '../../src/main/domain/dag';

/** [sha, parents, committerTime] の簡易表記から DAG のコミット表を作る（テスト用）。 */
export function buildDag(entries: ReadonlyArray<readonly [string, readonly string[], number]>): Map<string, DagCommit> {
  return new Map(entries.map(([sha, parents, committerTime]) => [sha, { sha, parents, committerTime }]));
}
