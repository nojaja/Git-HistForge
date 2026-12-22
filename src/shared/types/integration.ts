/** 先に残す履歴と接続位置。 */
export type HistoryIntegrationMode = 'primary-insert' | 'primary-tail' | 'added-cutoff' | 'added-tail';

/** 履歴統合の指定。 */
export interface HistoryIntegrationRequest {
  /** A の選択は通常予測の行に対応する元コミットIDで保存する。 */
  usePrediction?: boolean;
  mode?: HistoryIntegrationMode;
  sourceId: string;
  base: string;
  start: string;
  /** 履歴から選択した移行終了コミット。旧計画は sourceBranch を使う。 */
  end?: string;
  /** A の途中に挿入した後、A の後続を引き継ぐ最後のコミット。 */
  continueThrough?: string;
  sourceBranch: string;
  branch: string;
  /** 指定時はこの選択済みの A ブランチを出力で更新する。 */
  targetBranch?: string;
}

/** 登録済み編集元の読み取り用情報。 */
export interface IntegrationSource {
  id: string;
  name: string;
  heads: Record<string, string>;
}

/** 既存コミットと生成コミットの対応。 */
export interface IntegratedCommit {
  from: string;
  to: string;
  parents: string[];
  subject: string;
  authorName?: string;
  authorTime?: number | null;
}

/** 通常の予測グラフに重ねる統合結果。 */
export interface IntegrationHistory {
  sourceId: string;
  commits: IntegratedCommit[];
  retained?: IntegratedCommit[];
  branches: Record<string, string>;
  base: string;
}

/** 計画画面で参照する保存済みの統合計画。 */
export interface SavedHistoryIntegration {
  id: string;
  request: HistoryIntegrationRequest;
  tip: string;
  published: boolean;
}

/**
 * 1. 処理名: 先に残す履歴の判定
 * 2. 処理概要: B の履歴から始めるつなぎ方か判定する。
 * 3. 実装理由: 選択操作と実行処理で A と B の役割をそろえるため。
 * @param mode つなぎ方
 * @returns B を土台にする場合は true
 */
export function usesAddedBase(mode: HistoryIntegrationMode | undefined): boolean {
  return mode === 'added-tail' || mode === 'added-cutoff';
}

/**
 * 1. 処理名: 統合設定の比較
 * 2. 処理概要: 統合範囲と出力名が同じ設定か判定する。
 * 3. 実装理由: 再プレビューで確定済み出力を再作成せず、変更時は前の計画を出力しないため。
 * @param first 一方の設定
 * @param second 比較先
 * @returns 設定が同じなら true
 */
export function sameIntegrationRequest(first: HistoryIntegrationRequest, second: HistoryIntegrationRequest): boolean {
  return (
    first.sourceId === second.sourceId &&
    first.usePrediction === second.usePrediction &&
    first.mode === second.mode &&
    first.base === second.base &&
    first.start === second.start &&
    first.end === second.end &&
    first.continueThrough === second.continueThrough &&
    first.sourceBranch === second.sourceBranch &&
    first.branch === second.branch &&
    first.targetBranch === second.targetBranch
  );
}

/** 「Pull」で更新する編集元。primary は主編集元、それ以外は追加編集元の ID。 */
export type SourcePullTarget = { kind: 'primary' } | { kind: 'additional'; id: string };

/** 編集元の更新結果。 */
export interface SourcePullResult {
  /** ブランチかタグが変わった場合は true。 */
  changed: boolean;
  added: string[];
  updated: string[];
  removed: string[];
  tagsChanged: number;
  /** 参照元から消えたため選択を外したブランチ（主編集元のみ）。 */
  deselected: string[];
}
