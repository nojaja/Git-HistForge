import { describe, expect, it } from 'vitest';
import { MinHeap } from '../../../../src/main/domain/min-heap';
import { type AncestorCheck, createAncestorCheck, mapParents } from '../../../../src/main/domain/parent-mapping';

/**
 * ヒープへ値を入れ、取り出した順に返す。
 * @param values 入れる値
 * @param compare 比較関数
 * @returns 取り出した順の値
 */
function drain(values: readonly number[], compare: (a: number, b: number) => number = (a, b) => a - b): number[] {
  const heap = new MinHeap(compare);
  for (const value of values) heap.push(value);
  const out: number[] = [];
  while (heap.size > 0) out.push(heap.pop() as number);
  return out;
}

describe('MinHeap', () => {
  it.each<[string, number[]]>([
    ['逆順', [9, 8, 7, 6, 5, 4, 3, 2, 1, 0]],
    ['昇順', [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]],
    ['ばらばら', [5, 3, 8, 1, 9, 2, 7, 0, 6, 4]],
    ['重複あり', [3, 1, 3, 2, 1, 2, 3, 1]],
    ['右の子が小さい並び', [1, 5, 2, 6, 7, 3, 4]],
  ])('%s に入れても小さい順に取り出す', (_name, values) => {
    expect(drain(values)).toEqual([...values].sort((a, b) => a - b));
  });

  it('比較関数で順序を決める（大きい順）', () => {
    expect(drain([2, 9, 4, 7], (a, b) => b - a)).toEqual([9, 7, 4, 2]);
  });

  it('件数は入れると増え、取り出すと減り、空なら undefined を返す', () => {
    const heap = new MinHeap<number>((a, b) => a - b);
    expect(heap.size).toBe(0);
    expect(heap.pop()).toBeUndefined();
    heap.push(4);
    heap.push(2);
    expect(heap.size).toBe(2);
    expect(heap.pop()).toBe(2);
    expect(heap.size).toBe(1);
    expect(heap.pop()).toBe(4);
    expect(heap.size).toBe(0);
    expect(heap.pop()).toBeUndefined();
  });

  it('取り出しの途中で入れても順序を保つ', () => {
    const heap = new MinHeap<number>((a, b) => a - b);
    for (const value of [6, 2, 8]) heap.push(value);
    expect(heap.pop()).toBe(2);
    heap.push(1);
    heap.push(7);
    expect([heap.pop(), heap.pop(), heap.pop(), heap.pop()]).toEqual([1, 6, 7, 8]);
  });
});

// A ← B ← C ← M、A ← D ← M（古い順の並び: A, B, D, C, M）
const PARENTS = new Map<string, string[]>([
  ['A', []],
  ['B', ['A']],
  ['D', ['A']],
  ['C', ['B']],
  ['M', ['C', 'D']],
]);
const INDEX = new Map(['A', 'B', 'D', 'C', 'M'].map((sha, index) => [sha, index]));

describe('createAncestorCheck', () => {
  const isAncestor = createAncestorCheck(PARENTS, INDEX);

  it.each<[string, string, boolean]>([
    ['B', 'C', true],
    ['A', 'C', true],
    ['A', 'M', true],
    ['D', 'M', true],
    ['B', 'M', true],
    ['C', 'A', false],
    ['D', 'C', false],
    ['C', 'D', false],
    ['A', 'A', false],
    ['X', 'C', false],
    ['A', 'unknown', false],
  ])('%s は %s の祖先か: %s', (ancestor, descendant, expected) => {
    expect(isAncestor(ancestor, descendant)).toBe(expected);
  });
});

/**
 * 指定した組だけを祖先関係とみなす判定を作る。
 * @param pairs 祖先→子孫の組
 * @returns 祖先判定
 */
function ancestry(...pairs: [string, string][]): AncestorCheck {
  const set = new Set(pairs.map(([a, d]) => `${a}>${d}`));
  return (ancestor, descendant) => set.has(`${ancestor}>${descendant}`);
}

describe('mapParents', () => {
  const identity = (sha: string): string => sha;

  it('通常のコミットは書き換え先の親へ写す', () => {
    expect(mapParents(['P'], () => "P'", ancestry())).toEqual({
      parents: ["P'"],
      trimmed: false,
      becameNonMerge: false,
    });
  });

  it('通常のコミットの親が消えても、マージでなければ trimmed にしない', () => {
    expect(mapParents(['P'], () => null, ancestry())).toEqual({ parents: [], trimmed: false, becameNonMerge: false });
  });

  it('マージの親が消えると trimmed、残りが1つなら非マージになる', () => {
    const resolve = (sha: string): string | null => (sha === 'P2' ? null : `${sha}'`);
    expect(mapParents(['P1', 'P2'], resolve, ancestry())).toEqual({
      parents: ["P1'"],
      trimmed: true,
      becameNonMerge: true,
    });
  });

  it('3つの親のうち1つが消えてもマージのまま', () => {
    const resolve = (sha: string): string | null => (sha === 'c' ? null : sha);
    expect(mapParents(['a', 'b', 'c'], resolve, ancestry())).toEqual({
      parents: ['a', 'b'],
      trimmed: true,
      becameNonMerge: false,
    });
  });

  it('書き換え後に同じコミットへ写った親は、先のものだけ残す', () => {
    expect(mapParents(['P1', 'P2'], () => 'X', ancestry())).toEqual({
      parents: ['X'],
      trimmed: true,
      becameNonMerge: true,
    });
  });

  it('書き換え後に他の親の祖先になった親は除く（後ろの親でも）', () => {
    const resolve = (sha: string): string => (sha === 'P1' ? 'Y' : 'Z');
    expect(mapParents(['P1', 'P2'], resolve, ancestry(['Z', 'Y']))).toMatchObject({ parents: ['Y'], trimmed: true });
    expect(mapParents(['P1', 'P2'], resolve, ancestry(['Y', 'Z']))).toMatchObject({ parents: ['Z'], trimmed: true });
  });

  it('元の履歴でも祖先関係にあった親は、意図したマージとして残す', () => {
    expect(mapParents(['P1', 'P2'], identity, ancestry(['P1', 'P2']))).toEqual({
      parents: ['P1', 'P2'],
      trimmed: false,
      becameNonMerge: false,
    });
  });

  it('祖先関係のない親はすべて残す', () => {
    expect(mapParents(['P1', 'P2', 'P3'], identity, ancestry())).toEqual({
      parents: ['P1', 'P2', 'P3'],
      trimmed: false,
      becameNonMerge: false,
    });
  });
});
