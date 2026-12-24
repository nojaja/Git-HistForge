import { describe, expect, it } from 'vitest';
import { type GraphInputRow, layoutGraph } from '../../../../src/main/domain/graph-layout';

/** [sha, parents] の簡易表記から入力行を作る（null は空欄行）。 */
function rows(...entries: Array<readonly [string, string[]] | null>): Array<GraphInputRow | null> {
  return entries.map((entry) => (entry ? { sha: entry[0], parents: entry[1] } : null));
}

/** 指定行の「レーン/色」を取り出す。 */
function lanesOf(layout: ReturnType<typeof layoutGraph>): Array<[number | null, number | null]> {
  return layout.rows.map((row) => [row.lane, row.color]);
}

describe('履歴グラフのレーン割り当て（docs/domain.md 6.2）', () => {
  it('直線の履歴は1レーンで上下に線が続く（ルートの下には線がない）', () => {
    const layout = layoutGraph(rows(['c3', ['c2']], ['c2', ['c1']], ['c1', []]));
    expect(lanesOf(layout)).toEqual([
      [0, 0],
      [0, 0],
      [0, 0],
    ]);
    expect(layout.rows[0]?.segments).toEqual([{ half: 'bottom', from: 0, to: 0, color: 0 }]);
    expect(layout.rows[1]?.segments).toEqual([
      { half: 'top', from: 0, to: 0, color: 0 },
      { half: 'bottom', from: 0, to: 0, color: 0 },
    ]);
    expect(layout.rows[2]?.segments).toEqual([{ half: 'top', from: 0, to: 0, color: 0 }]);
    expect(layout.laneCount).toBe(1);
  });

  it('マージは第2親を新しいレーン・新しい色で待ち、分岐元で合流する', () => {
    const layout = layoutGraph(rows(['M', ['A2', 'B1']], ['B1', ['A1']], ['A2', ['A1']], ['A1', []]));
    expect(lanesOf(layout)).toEqual([
      [0, 0],
      [1, 1],
      [0, 0],
      [0, 0],
    ]);
    expect(layout.rows[0]).toMatchObject({
      isMerge: true,
      segments: [
        { half: 'bottom', from: 0, to: 0, color: 0 },
        { half: 'bottom', from: 0, to: 1, color: 1 },
      ],
    });
    expect(layout.rows[3]?.segments).toEqual([
      { half: 'top', from: 0, to: 0, color: 0 },
      { half: 'top', from: 1, to: 0, color: 1 },
    ]);
    expect(layout.laneCount).toBe(2);
  });

  it('第2親を既に待っているレーンがあれば、そのレーンへ合流させる', () => {
    const layout = layoutGraph(rows(['C', ['B']], ['M', ['A', 'B']], ['A', ['B']], ['B', []]));
    expect(lanesOf(layout)).toEqual([
      [0, 0],
      [1, 1],
      [1, 1],
      [0, 0],
    ]);
    expect(layout.rows[1]?.segments).toEqual([
      { half: 'top', from: 0, to: 0, color: 0 },
      { half: 'bottom', from: 0, to: 0, color: 0 },
      { half: 'bottom', from: 1, to: 1, color: 1 },
      { half: 'bottom', from: 1, to: 0, color: 0 },
    ]);
  });

  it('解放したレーンと色は再利用し、既存レーンの位置は詰めない', () => {
    const layout = layoutGraph(rows(['a', ['r']], ['b', ['s']], ['r', []], ['n', ['s']], ['s', []]));
    expect(lanesOf(layout)).toEqual([
      [0, 0],
      [1, 1],
      [0, 0],
      [0, 0],
      [0, 0],
    ]);
    expect(layout.rows[4]?.segments).toEqual([
      { half: 'top', from: 0, to: 0, color: 0 },
      { half: 'top', from: 1, to: 0, color: 1 },
    ]);
  });

  it('パレットの色がすべて使用中なら番号を巡回する', () => {
    const layout = layoutGraph(rows(['a', ['z']], ['b', ['z']], ['c', ['z']], ['d', ['z']], ['z', []]), {
      paletteSize: 2,
    });
    expect(lanesOf(layout)).toEqual([
      [0, 0],
      [1, 1],
      [2, 0],
      [3, 1],
      [0, 0],
    ]);
  });

  it('表示対象外の親（外部親）へのレーンはグラフ下端まで続く', () => {
    const layout = layoutGraph(rows(['x', ['outside']], ['y', []]));
    expect(layout.rows[1]?.segments).toEqual([
      { half: 'top', from: 0, to: 0, color: 0 },
      { half: 'bottom', from: 0, to: 0, color: 0 },
    ]);
    expect(layout.openLanesAtBottom).toEqual([0]);
  });

  it('空欄行（行揃え用）は通過線のみを持つ', () => {
    const layout = layoutGraph(rows(['A', ['B']], null, ['B', []]));
    expect(layout.rows[1]).toEqual({
      lane: null,
      color: null,
      isMerge: false,
      hasRefs: false,
      segments: [
        { half: 'top', from: 0, to: 0, color: 0 },
        { half: 'bottom', from: 0, to: 0, color: 0 },
      ],
    });
  });

  it('参照付きのコミットを区別する', () => {
    const layout = layoutGraph([
      { sha: 'tip', parents: ['base'], hasRefs: true },
      { sha: 'base', parents: [] },
    ]);
    expect(layout.rows[0]).toMatchObject({ hasRefs: true, isMerge: false });
    expect(layout.rows[1]).toMatchObject({ hasRefs: false, isMerge: false });
  });

  it('同じ入力には常に同じ結果を返す（決定論的）', () => {
    const input = rows(['M', ['A2', 'B1']], ['B1', ['A1']], ['A2', ['A1']], ['A1', []]);
    expect(layoutGraph(input)).toEqual(layoutGraph(input));
  });
});
