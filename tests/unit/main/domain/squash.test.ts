import type { SquashDirective } from '@shared/types';
import { describe, expect, it } from 'vitest';
import { collectReachable } from '../../../../src/main/domain/dag';
import { validateSquashes } from '../../../../src/main/domain/squash';
import { buildDag } from '../../../helpers/dag';

/** テスト用の Squash 指定を生成する。 */
function squash(commit: string, into: string): SquashDirective {
  return { commit, into, metadataFrom: 'B', message: null };
}

// A ← B ← C ← D(merge of C, F) ; C ← E（C から分岐）; F は別ルート
const commits = buildDag([
  ['A', [], 1],
  ['B', ['A'], 2],
  ['C', ['B'], 3],
  ['D', ['C', 'F'], 5],
  ['E', ['C'], 4],
  ['F', [], 2],
]);
const included = collectReachable(commits, ['D', 'E']);
const noRefs = new Map<string, string[]>();

describe('連続2コミット統合の制約（docs/domain.md 3.2）', () => {
  it('直前の唯一の親へ統合でき、統合グループを返す', () => {
    const result = validateSquashes([squash('B', 'A')], { commits, included }, noRefs);
    expect(result.errors).toEqual([]);
    expect(result.groups).toEqual([{ members: ['A', 'B'], final: 'B' }]);
  });

  it('連鎖統合（A ← B ← C）を1グループとして扱う', () => {
    const chain = buildDag([
      ['A', [], 1],
      ['B', ['A'], 2],
      ['C', ['B'], 3],
      ['D', ['C'], 4],
    ]);
    const result = validateSquashes(
      [squash('C', 'B'), squash('B', 'A')],
      { commits: chain, included: collectReachable(chain, ['D']) },
      noRefs,
    );
    expect(result.errors).toEqual([]);
    expect(result.groups).toEqual([{ members: ['A', 'B', 'C'], final: 'C' }]);
  });

  it.each<[string, SquashDirective, string]>([
    ['マージコミットは統合できない', squash('D', 'C'), 'MERGE_COMMIT'],
    ['マージコミットは第2親へも統合できない', squash('D', 'F'), 'MERGE_COMMIT'],
    ['直前の親でないコミットへは統合できない', squash('C', 'A'), 'NOT_DIRECT_PARENT'],
    ['ルートコミットは統合元にならない', squash('A', 'B'), 'NOT_DIRECT_PARENT'],
    ['対象 DAG 外のコミットは指定できない', squash('Z', 'A'), 'COMMIT_NOT_IN_DAG'],
  ])('%s', (_title, directive, code) => {
    const result = validateSquashes([directive], { commits, included }, noRefs);
    expect(result.errors).toEqual([expect.objectContaining({ commit: directive.commit, code })]);
    expect(result.groups).toEqual([]);
  });

  it('統合先から別ブランチが分岐している場合は統合できない', () => {
    // C の子は D と E の2つ。E を C へ統合しようとするとブロックされる
    const result = validateSquashes([squash('E', 'C')], { commits, included }, noRefs);
    expect(result.errors).toEqual([expect.objectContaining({ commit: 'E', code: 'PARENT_HAS_OTHER_CHILDREN' })]);
  });

  it('同じコミットを重複して指定するとエラー', () => {
    const result = validateSquashes([squash('B', 'A'), squash('B', 'A')], { commits, included }, noRefs);
    expect(result.errors).toEqual([expect.objectContaining({ commit: 'B', code: 'DUPLICATE_SQUASH' })]);
  });

  it('統合元にブランチ先端・タグがある場合は参照移動の警告を出す', () => {
    const refs = new Map([['A', ['refs/tags/v1.0']]]);
    const result = validateSquashes([squash('B', 'A')], { commits, included }, refs);
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([{ commit: 'A', code: 'REFS_WILL_MOVE', refs: ['refs/tags/v1.0'], movesTo: 'B' }]);
  });
});
