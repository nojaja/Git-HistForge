import type { CommitMapRecord, CompletionSummary, RefMapEntry, Sha } from '@shared/types';

/** 新しいコミットを生成する確定種別。 */
const PRODUCING: ReadonlySet<CommitMapRecord['outcome']> = new Set(['reused', 'rewritten', 'squash_result']);

/**
 * 1. 処理名: 完了サマリの追加情報
 * 2. 処理概要: commit-map.jsonl からは求められない、最終化で得た結果。
 * 3. 実装理由: 最終化の結果と確定記録の集計を合わせて完了サマリを作るため。
 */
export interface CompletionExtras {
  refMap: RefMapEntry[];
  tagsRetargeted: number;
  firstChangedCommits: Sha[];
  purgeVerified: boolean;
  remoteVerifiedEmpty: boolean;
}

/**
 * 1. 処理名: 最初に変更されたコミットの抽出
 * 2. 処理概要: 元SHAのまま再利用されなかったコミットのうち、元の親がすべて再利用されたもの（または親なし）を返す。
 * 3. 実装理由: 旧オブジェクト除去の検証対象（docs/domain.md 3.5）を求めるため。
 * @param records 確定記録（リプレイ順）
 * @param parentsOf 元コミットの親を返す関数
 * @returns 最初に変更された元コミット
 */
export function findFirstChangedCommits(
  records: readonly CommitMapRecord[],
  parentsOf: (sha: Sha) => readonly Sha[],
): Sha[] {
  const outcomeOf = new Map(records.map((record) => [record.origSha, record.outcome]));
  return records
    .filter((record) => record.outcome !== 'reused')
    .filter((record) => parentsOf(record.origSha).every((parent) => outcomeOf.get(parent) === 'reused'))
    .map((record) => record.origSha);
}

/**
 * 1. 処理名: 完了サマリの作成
 * 2. 処理概要: 確定記録を集計し、最終化の結果と合わせて完了サマリを作る。
 * 3. 実装理由: 完了画面での成果報告と、旧オブジェクト除去・リモート未設定の証跡を残すため。
 * @param records 確定記録（リプレイ順）
 * @param extras 最終化で得た結果
 * @returns 完了サマリ
 */
export function summarizeCompletion(records: readonly CommitMapRecord[], extras: CompletionExtras): CompletionSummary {
  const count = (predicate: (record: CommitMapRecord) => boolean): number => records.filter(predicate).length;
  return {
    commitsBefore: records.length,
    commitsAfter: count((record) => PRODUCING.has(record.outcome)),
    dropped: count((record) => record.outcome === 'dropped_empty'),
    squashed: count((record) => record.outcome === 'squashed_into_next'),
    manuallyModified: count((record) => record.manuallyModified),
    mergesBecameNonMerge: count(
      (record) =>
        PRODUCING.has(record.outcome) && record.changes.degenerateParentsTrimmed && record.newParents.length < 2,
    ),
    tagsRetargeted: extras.tagsRetargeted,
    verifyRuns: records.reduce((sum, record) => sum + record.verifyAttempts, 0),
    verifySkipped: count((record) => record.verification === 'skipped_by_user'),
    firstChangedCommits: extras.firstChangedCommits,
    refMap: extras.refMap,
    purgeVerified: extras.purgeVerified,
    remoteVerifiedEmpty: extras.remoteVerifiedEmpty,
  };
}
