import type { Sha } from '@shared/types';

/** 元DAG上の祖先判定（a が b の真の祖先なら true）。 */
export type AncestorCheck = (ancestor: Sha, descendant: Sha) => boolean;

/**
 * 1. 処理名: 祖先判定の作成
 * 2. 処理概要: 親リストとトポロジカル順の位置から、元DAG上の祖先判定関数を作る。
 *    探索はトポロジカル順で祖先候補より前の位置へ達した枝を打ち切る。
 * 3. 実装理由: 縮退マージ判定（docs/domain.md 2.2.1）で多数回呼ばれるため、探索範囲を位置で絞って高速にするため。
 * @param parentsOf 元コミット → 親リスト
 * @param indexOf 元コミット → トポロジカル順の位置
 * @returns 祖先判定関数
 */
export function createAncestorCheck(
  parentsOf: ReadonlyMap<Sha, readonly Sha[]>,
  indexOf: ReadonlyMap<Sha, number>,
): AncestorCheck {
  return (ancestor, descendant) => {
    const limit = indexOf.get(ancestor);
    if (limit === undefined || ancestor === descendant) return false;
    const stack = [descendant];
    const seen = new Set<Sha>(stack);
    while (stack.length > 0) {
      const parents = parentsOf.get(stack.pop() as Sha) ?? [];
      if (parents.includes(ancestor)) return true;
      const next = parents.filter((parent) => !seen.has(parent) && (indexOf.get(parent) ?? -1) > limit);
      for (const parent of next) seen.add(parent);
      stack.push(...next);
    }
    return false;
  };
}

/** 親の写像結果。 */
export interface ParentMapping {
  /** 新しい親（対応先の元コミット SHA、順序保持）。 */
  parents: Sha[];
  /** 書き換えで冗長になった親を除いた（マージコミットのみ）。 */
  trimmed: boolean;
  /** マージコミットが親1つ以下になった。 */
  becameNonMerge: boolean;
}

/**
 * 1. 処理名: 親リスト内の冗長判定
 * 2. 処理概要: i 番目の親が、前の親と重複するか、別の親の祖先であるかを判定する。
 * 3. 実装理由: 書き換え後と元DAGの両方に同じ判定を適用し、元から冗長だった親を見分けるため。
 * @param list 親リスト（null は除外済みの親）
 * @param index 判定する位置
 * @param isAncestor 祖先判定
 * @returns 冗長なら true
 */
function isRedundantAt(list: readonly (Sha | null)[], index: number, isAncestor: AncestorCheck): boolean {
  const target = list[index] as Sha;
  return list.some((other, position) => {
    if (other === null || position === index) return false;
    if (other === target) return position < index;
    return isAncestor(target, other);
  });
}

/**
 * 1. 処理名: 親リストの写像
 * 2. 処理概要: 元の親を対応先へ写像し、除外（null）と、書き換えにより冗長になった親（重複・祖先化）を除く。
 *    元DAGで既に冗長だった親は意図的な構造として保持する。
 * 3. 実装理由: 縮退マージの規則（docs/domain.md 2.2.1）を Dry-Run とリプレイで共通に適用するため。
 * @param parents 元の親リスト
 * @param resolve 元コミット → 対応先（ドロップで有効な祖先がなければ null）
 * @param isAncestor 元DAG上の祖先判定
 * @returns 写像結果
 */
export function mapParents(
  parents: readonly Sha[],
  resolve: (sha: Sha) => Sha | null,
  isAncestor: AncestorCheck,
): ParentMapping {
  const mapped = parents.map(resolve);
  const kept = mapped.filter((sha, index): sha is Sha => {
    if (sha === null) return false;
    return !isRedundantAt(mapped, index, isAncestor) || isRedundantAt(parents, index, isAncestor);
  });
  const isMerge = parents.length >= 2;
  return {
    parents: kept,
    trimmed: isMerge && kept.length < parents.length,
    becameNonMerge: isMerge && kept.length <= 1,
  };
}
