import type { Sha } from '@shared/types';

/** メッセージ中のハッシュらしき文字列（7〜40桁の16進、単語境界で区切られたもの）。 */
const HASH_TOKEN_PATTERN = /(?<![0-9A-Za-z])[0-9a-f]{7,40}(?![0-9A-Za-z])/g;

/** メッセージ中のハッシュ候補。 */
export interface HashToken {
  token: string;
  /** メッセージ（latin1 として見た文字列）内の位置。 */
  index: number;
}

/** ハッシュ候補の解決結果。 */
export type HashResolution = { kind: 'unique'; sha: Sha } | { kind: 'ambiguous' } | { kind: 'not_found' };

/**
 * 1. 処理名: ハッシュ候補の抽出
 * 2. 処理概要: メッセージのバイト列から、単語境界で区切られた 7〜40 桁の小文字16進文字列を抽出する。
 * 3. 実装理由: メッセージ中の旧コミットハッシュを新 SHA へ書き換える対象を見つけるため（docs/domain.md 2.2.2）。
 *    latin1 で扱うことで、非UTF-8 のメッセージでもバイト位置を保つ。
 * @param message メッセージのバイト列
 * @returns ハッシュ候補一覧
 */
export function findHashTokens(message: Buffer): HashToken[] {
  const text = message.toString('latin1');
  return [...text.matchAll(HASH_TOKEN_PATTERN)].map((match) => ({ token: match[0], index: match.index }));
}

/**
 * 1. 処理名: 短縮ハッシュの索引
 * 2. 処理概要: SHA を昇順に保持し、前方一致する SHA を二分探索で求める。
 * 3. 実装理由: 数万コミットでも短縮ハッシュの一意解決を高速に行うため。
 */
export class ShaPrefixIndex {
  private readonly sorted: Sha[];

  /**
   * 1. 処理名: 索引生成
   * 2. 処理概要: SHA 一覧を昇順に並べて保持する。
   * 3. 実装理由: 前方一致の範囲を二分探索で求めるため。
   * @param shas 対象 DAG のコミット SHA 一覧
   */
  constructor(shas: Iterable<Sha>) {
    this.sorted = [...new Set(shas)].sort();
  }

  /**
   * 1. 処理名: 短縮ハッシュの解決
   * 2. 処理概要: 前方一致する SHA が1つなら unique、複数なら ambiguous、なければ not_found を返す。
   * 3. 実装理由: 一意に解決できるハッシュだけを書き換える規則（docs/domain.md 2.2.2）を守るため。
   * @param prefix 短縮ハッシュ（小文字）
   * @returns 解決結果
   */
  resolve(prefix: string): HashResolution {
    let low = 0;
    let high = this.sorted.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if ((this.sorted[middle] as Sha) < prefix) low = middle + 1;
      else high = middle;
    }
    const first = this.sorted[low];
    if (first === undefined || !first.startsWith(prefix)) return { kind: 'not_found' };
    const second = this.sorted[low + 1];
    return second?.startsWith(prefix) ? { kind: 'ambiguous' } : { kind: 'unique', sha: first };
  }
}
