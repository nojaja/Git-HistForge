import type { CommitMapRecord, CommitOutcome } from './commit-map';
import type { Sha } from './common';
import type { IntegrationHistory } from './integration';
import type { RefMapEntry } from './session';

/** 解決できなかった旧コミットハッシュ参照の理由（docs/domain.md 2.2.2）。 */
export type UnresolvedHashReason =
  /** 対象DAG内に前方一致する元コミットがない。 */
  | 'not_found'
  /** 短縮形が複数の元コミットに一致する。 */
  | 'ambiguous'
  /** 参照先がドロップされた。 */
  | 'dropped'
  /** 参照先が自身・子孫・別ブランチの未処理コミット。 */
  | 'not_processed';

/** Dry-Run の警告・エラー種別（docs/specs/rewrite-rules-and-plan.md 第3節）。 */
export type PlanWarningCode =
  | 'DROPPED_COMMITS'
  | 'MERGE_BECOMES_NON_MERGE'
  | 'SIGNATURE_DROPPED'
  | 'PATH_COLLISION'
  | 'UNRESOLVED_HASH'
  | 'SUBMODULE_DETECTED'
  | 'LFS_DETECTED'
  | 'NON_UTF8_REGEX'
  | 'WINDOWS_INCOMPATIBLE_PATH'
  | 'CASE_COLLISION'
  /** Squash により参照が統合後コミットへ移動する。 */
  | 'REFS_WILL_MOVE'
  /** tree / blob を指すタグ（出力しない）。 */
  | 'TAG_NOT_COMMIT'
  /** 選択外ブランチからのみ到達可能なコミットを指すタグ（出力しない）。 */
  | 'TAG_OUTSIDE_SELECTION'
  /** refs/heads/*・refs/tags/* 以外の参照（出力しない）。 */
  | 'REF_EXCLUDED'
  /** 祖先がすべてドロップされ出力されない参照。 */
  | 'REF_DROPPED'
  /** パス置換の結果が不正なパスになる（リプレイ開始不可）。 */
  | 'INVALID_RENAMED_PATH'
  /** UTF-8 として解釈できないファイル名（初版非対応、リプレイ開始不可）。 */
  | 'NON_UTF8_PATH';

/**
 * 1. 処理名: Dry-Run の警告
 * 2. 処理概要: 警告種別・重大度と、種別に応じた対象（コミット・パス・旧ハッシュ等）の定義。
 * 3. 実装理由: Plan 画面と MCP で同じ形式の警告を表示し、エラー（重大度 error）があればリプレイ開始を禁止するため。
 */
export interface PlanWarning {
  code: PlanWarningCode;
  severity: 'warning' | 'error';
  commit?: Sha;
  commits?: Sha[];
  path?: string;
  paths?: string[];
  /** PATH_COLLISION: 衝突元の元パス。 */
  sources?: string[];
  /** UNRESOLVED_HASH: メッセージ中の文字列。 */
  token?: string;
  reason?: UnresolvedHashReason;
  /** WINDOWS_INCOMPATIBLE_PATH: 問題の種別。 */
  problem?: string;
  /** 参照に関する警告の対象参照（完全名）。 */
  refs?: string[];
  /** REFS_WILL_MOVE: 参照の移動先コミット。 */
  movesTo?: Sha;
}

/** 変更ファイルの変更種別。 */
export type ChangedFileKind = 'deleted' | 'renamed' | 'content';

/** コミット自身の差分のうち、ルールの影響を受けたファイル。 */
export interface ChangedFile {
  /** 元のパス。 */
  path: string;
  kinds: ChangedFileKind[];
  /** ファイル削除ルールの対象になった元 blob。サブモジュールは null。 */
  deletedBlob?: Sha | null;
  /** 文字列置換ルール適用前後のファイル。 */
  replacement?: FileReplacement;
}

/** 文字列置換ルール適用前後のパスとオブジェクト。 */
export interface FileReplacement {
  oldPath: string;
  path: string;
  oldBlob: Sha;
  newBlob: Sha;
  pathRuleNumbers: number[];
  contentRuleNumbers: number[];
}

/** 計画済みコミット（Dry-Run の予測、docs/architecture.md 3.1 の commit-map に対応）。 */
export interface PlannedCommit {
  origSha: Sha;
  /** トポロジカル順の位置（0始まり）。 */
  index: number;
  outcome: CommitOutcome;
  /** 対応先の元コミット（書き換え・再利用は自身、ドロップは直近の有効祖先、統合は統合後コミット）。 */
  mapsTo: Sha | null;
  /** 予測した新 SHA（手動介入がない場合の値）。 */
  newSha: Sha | null;
  newTreeSha: Sha | null;
  /** 新しい親（対応先の元コミット SHA）。 */
  newParents: Sha[];
  changes: CommitMapRecord['changes'];
  /** ルール・個別編集・Squash の影響が自身の差分またはメタデータへ直接入った。 */
  direct: boolean;
  becameNonMerge: boolean;
  signatureDropped: boolean;
  changedFiles: ChangedFile[];
  /** ヒットした文字列置換ルールの定義番号（1始まり）。 */
  replacementRuleNumbers?: number[];
}

/** 削除対象パスの集計。 */
export interface DeletedPathSummary {
  path: string;
  ruleIds: string[];
  /** パスを含んでいたコミット数（延べ）。 */
  commits: number;
}

/** 置換ルールごとのヒット集計。 */
export interface RuleHitSummary {
  /** 自身の差分・メタデータでヒットしたコミット数。 */
  commits: number;
  occurrences: number;
}

/** Dry-Run の件数集計。 */
export interface DryRunTotals {
  commits: number;
  /** 直接変更コミット数。 */
  direct: number;
  /** 子孫へ波及して書き換わるコミット数。 */
  propagated: number;
  reused: number;
  dropped: number;
  /** 統合されて消えるコミット数（統合後コミットは含まない）。 */
  squashed: number;
}

/** ドライランの処理段階と、解析中の元コミット件数。 */
export type DryRunProgress =
  { phase: 'preparing' } | { phase: 'analyzing'; processed: number; total: number } | { phase: 'summarizing' };

/** Dry-Run 結果（docs/specs/rewrite-rules-and-plan.md 第3節）。 */
export interface DryRunResult {
  integration?: IntegrationHistory;
  /** 統合で取り込む追加編集元のコミットに編集レシピを適用した計画（追加編集元の元コミットで引く）。 */
  integrationCommits?: PlannedCommit[];
  integrationError?: string;
  recipeRevision: number;
  totals: DryRunTotals;
  commits: PlannedCommit[];
  deletedPaths: DeletedPathSummary[];
  ruleHits: Record<string, RuleHitSummary>;
  warnings: PlanWarning[];
  /** 参照の移動予測（to は予測した新コミット SHA、出力されない参照は null）。 */
  refMap: RefMapEntry[];
  /** 検証対象の元コミット（トポロジカル順）。 */
  verificationTargets: Sha[];
  /** 重大度 error の警告があり、リプレイを開始できない。 */
  blocked: boolean;
}

/** 履歴内のパス検索の要求（docs/specs/gui-views.md 2.2 ファイル削除タブ）。 */
export interface PathSearchRequest {
  /** 部分一致の文字列、または glob（`*` `?` `[` `{` を含む場合。削除ルールと同じ照合）。空ならすべて。 */
  query: string;
  /** 選択済みのファイルを大小区別して完全一致で探す。 */
  mode?: 'exact';
  /** 返す件数の上限。 */
  limit: number;
}

/** 履歴内のパス検索の結果。 */
export interface PathSearchResult {
  /** 一致したパス（昇順、上限まで）。 */
  paths: string[];
  /** 一致した総数。 */
  total: number;
  /** 上限を超えたため省いたパスがある。 */
  truncated: boolean;
}
