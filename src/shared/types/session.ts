import type { IsoDateTime, Sha } from './common';
import type { RewriteRecipe } from './recipe';
import type { VerificationConfig } from './verification';

export const SESSION_SCHEMA_VERSION = 1 as const;

/** セッション状態（docs/domain.md 第4節）。 */
export type SessionState =
  | 'INITIALIZING'
  | 'PLANNING'
  | 'REPLAYING'
  | 'VERIFYING'
  | 'PAUSED_CONFLICT'
  | 'PAUSED_VERIFY_FAILED'
  | 'PAUSED_USER'
  | 'FINALIZING'
  | 'COMPLETED'
  | 'ABORTED'
  | 'FAILED';

export interface TagSnapshot {
  name: string;
  kind: 'lightweight' | 'annotated';
  /** 注釈付きタグのタグオブジェクト。軽量タグは null。 */
  tagObjectSha: Sha | null;
  /** 剥がした後の最終ターゲット。 */
  targetSha: Sha;
  targetType: 'commit' | 'tree' | 'blob';
}

export interface SourceInfo {
  /** 入力URI。userinfo（認証情報）を含むURIは受け付けない。 */
  uri: string;
  uriKind: 'https' | 'ssh' | 'local';
  objectFormat: 'sha1' | 'sha256';
  defaultBranch: string | null;
  importedAt: IsoDateTime;
  gitVersion: string;
  /** 取り込み時点の参照スナップショット。 */
  refsSnapshot: {
    heads: Record<string, Sha>;
    tags: TagSnapshot[];
  };
}

export interface CurrentCommitContext {
  origSha: Sha;
  /** 1始まり（HISTFORGE_REPLAY_INDEX）。 */
  replayIndex: number;
  phase: 'building' | 'committed' | 'verifying';
  /** 検証前に仮生成したコミット。 */
  newSha: Sha | null;
  /** 手動介入中の HEAD 不整合検知用。 */
  expectedHead: Sha | null;
  /** 確定保留中の Squash グループ（元SHA）。 */
  squashGroup: Sha[] | null;
  verifyAttempt: number;
}

export type PauseInfo =
  | {
      reason: 'conflict';
      kind: 'merge_conflict' | 'path_collision';
      files: string[];
      at: IsoDateTime;
    }
  | {
      reason: 'verify_failed';
      taskId: string;
      taskName: string;
      exitCode: number | null;
      timedOut: boolean;
      killedByUser: boolean;
      at: IsoDateTime;
    }
  | {
      reason: 'user';
      recoveredFromCrash: boolean;
      at: IsoDateTime;
    };

export interface ReplayProgress {
  /** リプレイ開始時に固定したレシピ版数。 */
  recipeRevision: number;
  totalCommits: number;
  confirmedCount: number;
  startedAt: IsoDateTime;
  finishedAt: IsoDateTime | null;
  current: CurrentCommitContext | null;
  pause: PauseInfo | null;
}

export interface RefMapEntry {
  ref: string;
  from: Sha;
  /** 出力されなかった（祖先がすべてドロップされた）参照は null。 */
  to: Sha | null;
}

export interface CompletionSummary {
  commitsBefore: number;
  commitsAfter: number;
  dropped: number;
  squashed: number;
  manuallyModified: number;
  mergesBecameNonMerge: number;
  tagsRetargeted: number;
  verifyRuns: number;
  verifySkipped: number;
  /** 書き換わり、かつ書き換わった親を持たない元コミット。 */
  firstChangedCommits: Sha[];
  refMap: RefMapEntry[];
  /** 最初に変更されたコミット等が出力リポジトリに存在しないことを確認済み。 */
  purgeVerified: boolean;
  remoteVerifiedEmpty: boolean;
}

export interface SessionError {
  code: string;
  message: string;
  stderr?: string;
  at: IsoDateTime;
}

/** <workspace>/session.json（docs/architecture.md 3.1）。 */
export interface SessionFile {
  schemaVersion: typeof SESSION_SCHEMA_VERSION;
  appVersion: string;
  sessionId: string;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
  state: SessionState;
  stateChangedAt: IsoDateTime;
  source: SourceInfo;
  workspace: { repoDirName: string };
  recipe: RewriteRecipe;
  verification: VerificationConfig;
  replay: ReplayProgress | null;
  result: CompletionSummary | null;
  lastError: SessionError | null;
}
