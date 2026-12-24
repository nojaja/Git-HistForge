import { describe, expect, it } from 'vitest';
import { buildChildrenIndex, collectReachable, DagError, topologicalSort } from '../../../../src/main/domain/dag';
import { buildDag } from '../../../helpers/dag';

describe('DAG トポロジカル順（docs/domain.md 2.1）', () => {
  // A ← B ← D(merge) ← E ; A ← C ← D ; F は main 以外のブランチ先端（X ← F）
  const commits = buildDag([
    ['A', [], 100],
    ['B', ['A'], 300],
    ['C', ['A'], 200],
    ['D', ['B', 'C'], 400],
    ['E', ['D'], 500],
    ['X', [], 50],
    ['F', ['X'], 600],
  ]);

  it('すべての親が子より先に並ぶ', () => {
    const order = topologicalSort(commits, ['E']);
    for (const sha of order) {
      for (const parent of commits.get(sha)?.parents ?? []) {
        expect(order.indexOf(parent)).toBeLessThan(order.indexOf(sha));
      }
    }
  });

  it('順序が一意でない場合はコミット日時昇順 → SHA 昇順で決まる', () => {
    expect(topologicalSort(commits, ['E'])).toEqual(['A', 'C', 'B', 'D', 'E']);
    const sameTime = buildDag([
      ['r', [], 1],
      ['q', ['r'], 5],
      ['p', ['r'], 5],
    ]);
    expect(topologicalSort(sameTime, ['q', 'p'])).toEqual(['r', 'p', 'q']);
  });

  it('子の日時が親より古くても親を先に並べる', () => {
    const [parent, child] = ['old-parent', 'young-child'];
    const skewed = buildDag([
      [parent, [], 900],
      [child, [parent], 10],
    ]);
    expect(topologicalSort(skewed, [child])).toEqual([parent, child]);
  });

  it('選択したブランチ先端から到達可能なコミットだけを対象にする', () => {
    expect([...collectReachable(commits, ['E'])].sort()).toEqual(['A', 'B', 'C', 'D', 'E']);
    expect(topologicalSort(commits, ['E', 'F'])).toEqual(['X', 'A', 'C', 'B', 'D', 'E', 'F']);
  });

  it('対象外の親（外部親）は順序付けに影響しない', () => {
    const partial = buildDag([
      ['Y', ['outside'], 2],
      ['Z', ['Y'], 3],
    ]);
    expect(topologicalSort(partial, ['Z'])).toEqual(['Y', 'Z']);
  });

  it('同じ先端を重複指定しても結果は同じ', () => {
    expect(topologicalSort(commits, ['E', 'E', 'D'])).toEqual(topologicalSort(commits, ['E']));
  });

  it('存在しない先端を指定すると DagError', () => {
    expect(() => topologicalSort(commits, ['nope'])).toThrow(DagError);
    expect(() => topologicalSort(commits, ['nope'])).toThrow(
      expect.objectContaining({ name: 'DagError', code: 'UNKNOWN_TIP', message: '先端コミット nope が見つかりません' }),
    );
  });

  it('親子関係が循環していると DagError（CYCLE）', () => {
    const cyclic = buildDag([
      ['x', ['y'], 1],
      ['y', ['x'], 2],
    ]);
    expect(() => topologicalSort(cyclic, ['x'])).toThrow(
      expect.objectContaining({ code: 'CYCLE', message: 'コミットの親子関係が循環しています' }),
    );
  });

  it.each([[['c', 'a', 'b']], [['b', 'c', 'a']]])('同じ日時の根は登録順 %j によらず SHA 昇順', (order) => {
    const roots = buildDag(order.map((sha) => [sha, [], 5] as const));
    expect(topologicalSort(roots, order)).toEqual(['a', 'b', 'c']);
  });

  it('子の一覧は対象外の親を含めず、同じ親が重なっても子を1度だけ数える', () => {
    const dag = buildDag([
      ['root', [], 1],
      ['merge', ['root', 'root', 'outside'], 2],
    ]);
    const children = buildChildrenIndex(dag, new Set(['root', 'merge']));
    expect([...children]).toEqual([['root', ['merge']]]);
  });

  it('対象 DAG 内の子コミット一覧を作る', () => {
    const included = collectReachable(commits, ['E']);
    const children = buildChildrenIndex(commits, included);
    expect(children.get('A')).toEqual(['B', 'C']);
    expect(children.get('D')).toEqual(['E']);
    expect(children.get('E') ?? []).toEqual([]);
  });

  it('数万コミットでも再帰せずに処理できる', () => {
    const entries: Array<readonly [string, readonly string[], number]> = [];
    for (let i = 0; i < 50_000; i++) {
      entries.push([`c${i}`, i === 0 ? [] : [`c${i - 1}`], i]);
    }
    const order = topologicalSort(buildDag(entries), ['c49999']);
    expect(order).toHaveLength(50_000);
    expect(order[0]).toBe('c0');
    expect(order.at(-1)).toBe('c49999');
  });
});
