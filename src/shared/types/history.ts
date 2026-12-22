import type { GitRawDate, Sha } from './common';
import type { IntegratedCommit } from './integration';
import type { FileReplacement } from './plan';
import type { RewriteRecipe } from './recipe';

/** 行の上半分（上端 → 中央）または下半分（中央 → 下端）を通る線分。from / to はレーン番号。 */
export interface GraphSegment {
  half: 'top' | 'bottom';
  from: number;
  to: number;
  color: number;
}

/**
 * 1. 処理名: グラフレイアウト行
 * 2. 処理概要: 1行分の描画データ（コミット点のレーン・色・種別と、行内で完結する線分）。
 * 3. 実装理由: 仮想スクロールで表示範囲の行だけを描画できるよう、行単位で完結させるため（docs/domain.md 6.2）。
 */
export interface GraphLayoutRow {
  /** コミット点のレーン（空欄行は null）。 */
  lane: number | null;
  color: number | null;
  isMerge: boolean;
  hasRefs: boolean;
  segments: GraphSegment[];
}

/** 履歴比較の右側（編集後）に表示する内容（docs/specs/gui-views.md 2.5.2）。 */
export type HistorySource = 'plan' | 'replay' | 'output';

/** 履歴比較の左右。 */
export type HistorySide = 'left' | 'right';

/** 予測グラフの表示と検索で使う文字列置換バッジ名。 */
export const REPLACEMENT_BADGE_LABEL = '文字列置換';

/** 編集後の行の差分バッジ（docs/specs/gui-views.md 2.5.2）。 */
export type ChangeBadge =
  | 'deletions'
  | 'paths'
  | 'content'
  | 'metadata'
  | 'parents'
  | 'squash'
  | 'dropped'
  | 'non_merge'
  | 'manual'
  | 'edited'
  | 'replacement';

/** 編集後側の空欄行の理由。 */
export type RowPlaceholder = 'squashed' | 'dropped' | 'pending';

/** 履歴グラフの1行。 */
export interface HistoryRow {
  /** 統合で追加される行。 */
  integration?: boolean;
  index: number;
  /** 表示するコミット（空欄行は null）。予測グラフでは予測した新 SHA。 */
  sha: Sha | null;
  /** この行の元コミット（行揃えの基準）。独立表示の編集後側では対応する元コミットの先頭。 */
  origSha: Sha | null;
  placeholder: RowPlaceholder | null;
  subject: string;
  authorName: string;
  /** Author 日時（UNIX 秒）。空欄行は null。 */
  authorTime: number | null;
  /** 参照ラベル（`refs/heads/` / `refs/tags/` を含む完全名）。 */
  refs: string[];
  layout: GraphLayoutRow;
  badges: ChangeBadge[];
  /** 予測時にヒットした文字列置換ルールの定義番号。 */
  replacementRuleNumbers?: number[];
  /** 反対側の対応行（なければ null）。 */
  counterpart: number | null;
}

/** 接続点と生成履歴のプレビュー。 */
export interface IntegrationPreview {
  commits: IntegratedCommit[];
  branches?: Record<string, string>;
  base?: string;
  changes: Array<{ status: string; path: string }>;
  graph: { rows: HistoryRow[]; laneCount: number };
}

/** 履歴統合を設定した計画での予測グラフの表示範囲。 */
export type IntegrationHistoryScope = 'integrated' | 'output' | 'before';

/** 履歴ビューを開く要求。 */
export interface OpenHistoryRequest {
  source: HistorySource;
  /** 計画で閲覧する追加編集元。 */
  sourceId?: string;
  mode: 'aligned' | 'independent';
  /** 予測グラフに使う編集中のレシピ（source: 'plan' のみ。省略時は保存済みのレシピ）。 */
  recipe?: RewriteRecipe;
  integrationScope?: IntegrationHistoryScope;
}

/** 開いた履歴ビューの情報。 */
export interface HistoryViewInfo {
  viewId: number;
  source: HistorySource;
  /** このビューで実際に参照する追加編集元。 */
  sourceId?: string;
  mode: 'aligned' | 'independent';
  left: { rowCount: number; laneCount: number };
  right: { rowCount: number; laneCount: number; commitCount?: number };
  /** 統合設定を反映したドライランがある場合の表示範囲。 */
  integrationScope?: IntegrationHistoryScope;
  /** 統合後の予測上で先に残した履歴の接続位置。 */
  integrationBaseIndex?: number;
  /** 予測グラフを作れなかった理由（レシピにエラーがある等）。 */
  predictionError: string | null;
}

/** 履歴ビューの行範囲の要求。 */
export interface HistoryRowsRequest {
  viewId: number;
  side: HistorySide;
  start: number;
  count: number;
}

/** 履歴の検索条件（docs/specs/gui-views.md 2.5.1）。 */
export interface HistorySearchRequest {
  viewId: number;
  side: HistorySide;
  query: string;
  regex: boolean;
  caseSensitive: boolean;
}

/** 人物と日時。 */
export interface PersonInfo {
  name: string;
  email: string;
  date: GitRawDate;
}

/** 変更ファイル（親との差分、docs/specs/gui-views.md 2.5.3）。 */
export interface FileChangeEntry {
  /** A / M / D / R / T 等。 */
  status: string;
  path: string;
  /** 改名元（R のみ）。 */
  oldPath: string | null;
  oldBlob: Sha | null;
  newBlob: Sha | null;
  /** 追加・削除行数（バイナリは null）。 */
  added: number | null;
  deleted: number | null;
  /** 予測のこのファイルに適用した文字列置換。 */
  replacement?: FileReplacement;
  /** ファイル削除ルールの対象。 */
  recipeDeletion?: boolean;
}

/** コミット詳細。 */
export interface CommitDetail {
  sha: Sha;
  /** 予測コミットへの個別編集を保存する元コミット。 */
  origSha?: Sha;
  parents: Sha[];
  author: PersonInfo;
  committer: PersonInfo;
  message: string;
  refs: string[];
  /** 第1親（ルートは空ツリー）との差分。 */
  files: FileChangeEntry[];
  /** 編集後の行に対応する、編集元コミットの第1親との差分。 */
  sourceFiles?: FileChangeEntry[];
  /** 親との差分一覧に対応する行がないファイルの文字列置換。 */
  otherReplacements?: FileReplacement[];
  /** 予測の親との差分に現れない削除対象。 */
  removedFiles?: FileChangeEntry[];
}

/** 元コミットと新コミットの対応比較（docs/specs/gui-views.md 2.5.3）。 */
export interface Correspondence {
  origSha: Sha;
  /** 新コミット（予測・未処理・ドロップは null）。 */
  newSha: Sha | null;
  /** 予測（Dry-Run）に基づく。新オブジェクトがないため、メタデータ差分・本文差分は表示できない。 */
  predicted: boolean;
  metadata: Array<{ field: 'author' | 'committer' | 'message'; before: string; after: string }>;
  /** 書き換えによって変化したファイル（元ツリーと新ツリーの差分）。 */
  files: FileChangeEntry[];
  /** 予測で文字列置換がヒットしたファイル。 */
  replacements?: FileReplacement[];
}

/** 差分の片側（リポジトリ内の blob）。 */
export interface DiffSide {
  side: HistorySide;
  blob: Sha | null;
  path: string;
}

/** 読み取り専用差分の要求。 */
export interface FileDiffRequest {
  viewId: number;
  before: DiffSide;
  after: DiffSide;
  /** 置換前の blob から指定ルールの適用直前・直後を再現する。 */
  rule?: ReplacementRuleStep;
}

/** ファイルに適用された置換ルールの種類と定義番号。 */
export interface ReplacementRuleStep {
  target: 'fileContent' | 'filePath';
  number: number;
}

/** 読み取り専用差分（docs/specs/gui-views.md 2.5.3）。 */
export type FileDiff =
  | { kind: 'text'; patch: string }
  | {
      kind: 'binary' | 'too_large';
      oldSize: number | null;
      newSize: number | null;
      oldBlob: Sha | null;
      newBlob: Sha | null;
    };

/** 差分ビューに表示する本文と、検索時に使用する文字コード。 */
export interface FileText {
  text: string;
  encoding: 'utf8' | 'latin1';
}

/** 読み取り専用差分ビューに渡す全文、または本文のないファイルの概要。 */
export type FileContent = (
  | { kind: 'text'; before: FileText | null; after: FileText | null }
  | Exclude<FileDiff, { kind: 'text' }>
) & { paths?: { before: string; after: string } };

/** コミットを読むリポジトリ（source: ソースミラー、output: 出力リポジトリ）。 */
export type RepositorySide = 'source' | 'output';

/** リポジトリと SHA で指定したコミット（MCP の commit_get / diff_get）。 */
export interface CommitRef {
  side: RepositorySide;
  sha: Sha;
}

/** 変更ファイルとその本文差分。 */
export interface FileChangeDiff extends FileChangeEntry {
  diff: FileDiff;
}

/** 2つのコミットの差分（ファイル数が上限を超えた分は省く）。 */
export interface CommitDiff {
  files: FileChangeDiff[];
  /** 変更ファイルの総数。 */
  total: number;
  /** 上限を超えたため省いたファイルがある。 */
  truncated: boolean;
}
