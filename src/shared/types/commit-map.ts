import type { IsoDateTime, Sha } from './common';

export const COMMIT_MAP_RECORD_VERSION = 1 as const;

/** コミットの確定種別。 */
export type CommitOutcome =
  /** 元SHAと同一（影響なし・親同一・署名なし）。 */
  | 'reused'
  | 'rewritten'
  /** newSha は直近の有効祖先、有効祖先なしは null。 */
  | 'dropped_empty'
  /** Squash グループの起点側。newSha は統合後コミット。 */
  | 'squashed_into_next'
  /** Squash グループの最終コミット。 */
  | 'squash_result';

export type CommitVerificationResult = 'not_target' | 'no_tasks' | 'passed' | 'skipped_by_user';

/** <workspace>/commit-map.jsonl の1行（docs/architecture.md 3.1）。 */
export interface CommitMapRecord {
  v: typeof COMMIT_MAP_RECORD_VERSION;
  seq: number;
  replayIndex: number;
  origSha: Sha;
  newSha: Sha | null;
  newTreeSha: Sha | null;
  /** ルール変換後のツリー（手動差分の判定・合成の base に使う。docs/domain.md 3.4）。 */
  ruleTreeSha: Sha;
  newParents: Sha[];
  outcome: CommitOutcome;
  changes: {
    deletions: boolean;
    paths: boolean;
    content: boolean;
    metadata: boolean;
    parents: boolean;
    degenerateParentsTrimmed: boolean;
  };
  manuallyModified: boolean;
  conflictResolved: boolean;
  verification: CommitVerificationResult;
  verifyAttempts: number;
  recipeRevision: number;
  at: IsoDateTime;
}
