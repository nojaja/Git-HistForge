import type { IsoDateTime, Sha } from './common';
import type { IntegrationSource, SavedHistoryIntegration } from './integration';
import type { CommitMetadataOverride, RewriteRecipe } from './recipe';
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
  | 'READY_TO_FINALIZE'
  | 'FINALIZING'
  | 'COMPLETED'
  | 'ABORTED'
  | 'FAILED';

/**
 * 1. 処理名: タグスナップショット情報
 * 2. 処理概要: 取り込み時点の軽量・注釈付きタグのターゲット情報を保持する型定義。
 * 3. 実装理由: リプレイ後のタグ付け替え時に元の参照先と種別を正確に復元・再マップするため。
 */
export interface TagSnapshot {
  name: string;
  kind: 'lightweight' | 'annotated';
  /** 注釈付きタグのタグオブジェクト。軽量タグは null。 */
  tagObjectSha: Sha | null;
  /** 剥がした後の最終ターゲット。 */
  targetSha: Sha;
  targetType: 'commit' | 'tree' | 'blob';
}

/**
 * 1. 処理名: 入力リポジトリ情報
 * 2. 処理概要: 取り込み元リポジトリの URI・形式・デフォルトブランチ・初期参照スナップショット定義。
 * 3. 実装理由: 再開時や最終検証時に入力元の不変条件を保持・参照するため。
 */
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

/**
 * 1. 処理名: 手動確定の内容
 * 2. 処理概要: 作業ツリーから確定したツリーと、やり直し時のメタデータ編集・コンフリクト解消の有無。
 * 3. 実装理由: 手動確定したコミットの検証中に中断・再起動しても、同じ内容で計画し直せるようにするため。
 */
export interface ManualCommitOverride {
  tree: Sha;
  edit: CommitMetadataOverride | null;
  conflictResolved: boolean;
}

/**
 * 1. 処理名: 現在処理中コミットコンテキスト
 * 2. 処理概要: リプレイ・検証・手動介入中の単一コミットの進行状態を保持する型定義。
 * 3. 実装理由: アプリ中断やクラッシュ後の再開時に処理途中のコミットから安全に復帰するため。
 */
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
  /** 手動で確定した内容（なしは null）。 */
  manual: ManualCommitOverride | null;
}

export type PauseInfo =
  | {
      reason: 'conflict';
      kind: 'merge_conflict' | 'path_collision';
      files: string[];
      /** パス衝突の衝突先と元パス（merge_conflict では空）。 */
      collisions: { path: string; sources: string[] }[];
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

/**
 * 1. 処理名: リプレイ進行状態
 * 2. 処理概要: セッション全体のリプレイ進捗・一時停止情報・確定コミット数を保持する型定義。
 * 3. 実装理由: 進捗表示と中断・再開時の状態復元を一元管理するため。
 */
export interface ReplayProgress {
  integrationRefs?: RefMapEntry[];
  /** リプレイ開始時に固定したレシピ版数。 */
  recipeRevision: number;
  totalCommits: number;
  confirmedCount: number;
  startedAt: IsoDateTime;
  finishedAt: IsoDateTime | null;
  current: CurrentCommitContext | null;
  pause: PauseInfo | null;
}

/**
 * 1. 処理名: 参照マッピングエントリ
 * 2. 処理概要: 書き換え前後のブランチ・タグ参照先 SHA の対応関係を保持する型定義。
 * 3. 実装理由: 完了画面で参照の移動結果およびドロップ有無をユーザーへ明示するため。
 */
export interface RefMapEntry {
  ref: string;
  from: Sha;
  /** 出力されなかった（祖先がすべてドロップされた）参照は null。 */
  to: Sha | null;
}

/**
 * 1. 処理名: 完了サマリー情報
 * 2. 処理概要: リプレイ完了時の統計値・参照マップ・旧オブジェクト除去検証結果を保持する型定義。
 * 3. 実装理由: 完了画面での成果報告と非破壊・浄化確認の証跡を残すため。
 */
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

/** `FAILED` へ遷移した段階。最終化の再実行可否の判定に使う。 */
export type FailureStage = 'initializing' | 'finalizing';

/**
 * 1. 処理名: セッションエラー情報
 * 2. 処理概要: セッション処理中に発生したエラーのコード・メッセージ・標準エラー出力・発生時刻の定義。
 * 3. 実装理由: 障害原因を永続化し再開時や UI 上でユーザーへ正確に提示するため。
 */
export interface SessionError {
  code: string;
  message: string;
  stderr?: string;
  /** `FAILED` へ遷移した段階（docs/domain.md 4.1）。 */
  stage?: FailureStage;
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
  additionalSources?: IntegrationSource[];
  historyIntegration?: SavedHistoryIntegration;
  workspace: { repoDirName: string };
  recipe: RewriteRecipe;
  verification: VerificationConfig;
  replay: ReplayProgress | null;
  result: CompletionSummary | null;
  lastError: SessionError | null;
}
