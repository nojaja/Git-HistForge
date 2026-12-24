import type { CommitMapRecord, PlannedCommit } from '@shared/types';
import type { IntegratedCommit, IntegrationHistory } from '@shared/types/integration';
import { describe, expect, it } from 'vitest';
import {
  buildCompareModel,
  type CompareRow,
  cellsFromPlan,
  cellsFromRecords,
  withIntegration,
} from '../../../../src/main/domain/history-compare';

const sha = (n: number): string => n.toString(16).padStart(40, '0');
const NO_CHANGES = {
  deletions: false,
  paths: false,
  content: false,
  metadata: false,
  parents: false,
  degenerateParentsTrimmed: false,
};
const MAIN = 'refs/heads/main';

function planned(n: number, overrides: Partial<PlannedCommit> = {}): PlannedCommit {
  return {
    origSha: sha(n),
    index: n,
    outcome: 'reused',
    mapsTo: sha(n),
    newSha: sha(n),
    newTreeSha: null,
    newParents: n === 1 ? [] : [sha(n - 1)],
    changes: NO_CHANGES,
    direct: false,
    becameNonMerge: false,
    signatureDropped: false,
    changedFiles: [],
    ...overrides,
  };
}

function record(n: number, overrides: Partial<CommitMapRecord>): CommitMapRecord {
  return {
    v: 1,
    seq: n,
    replayIndex: n,
    origSha: sha(n),
    newSha: sha(n),
    newTreeSha: null,
    ruleTreeSha: sha(0),
    newParents: [],
    outcome: 'rewritten',
    changes: NO_CHANGES,
    manuallyModified: false,
    conflictResolved: false,
    verification: 'not_target',
    verifyAttempts: 0,
    recipeRevision: 1,
    at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

/** 統合コミット。 */
function integrated(from: string, to: string, parents: string[]): IntegratedCommit {
  return { from, to, parents, subject: `subject ${to}` };
}

/** 表示行の要点。 */
function summary(rows: readonly CompareRow[]): Array<[string | null, string, string[], string[]]> {
  return rows.map((row) => [row.sha, row.origSha, row.badges, row.refs]);
}

// 元の履歴: 1 ← 2（どちらも再利用）
const ORIGINAL = [
  { sha: sha(1), parents: [] },
  { sha: sha(2), parents: [sha(1)] },
];
const cells = cellsFromPlan([planned(1), planned(2)]);
const pair = buildCompareModel({ original: ORIGINAL, cells, refsByCommit: new Map() }).independent;

describe('履歴比較への統合結果の重ね合わせ', () => {
  const x1 = integrated('b1', 'x1', ['base']);
  const x2 = integrated('b2', 'x2', ['x1', sha(2)]);
  const kept = integrated('r0', 'y0', ['base']);
  const history: IntegrationHistory = {
    sourceId: 'b',
    commits: [x1, x2],
    retained: [integrated('r1', sha(2), [sha(1)]), kept],
    branches: { main: 'x2', keep: 'y0' },
    base: 'base',
  };
  const refMap = [
    { ref: MAIN, from: sha(2), to: sha(2) },
    { ref: 'refs/tags/v1', from: sha(1), to: sha(1) },
    { ref: 'refs/tags/v1b', from: sha(1), to: sha(1) },
    { ref: 'refs/tags/gone', from: sha(1), to: null },
  ];
  const squashResult = planned(9, {
    outcome: 'squash_result',
    becameNonMerge: true,
    changes: { ...NO_CHANGES, content: true },
    replacementRuleNumbers: [2],
  });
  const plannedOf = (commit: IntegratedCommit): PlannedCommit | undefined => {
    if (commit.from === 'b2') return squashResult;
    if (commit.from === 'b1') return planned(8, { changes: { ...NO_CHANGES, metadata: true } });
    return undefined;
  };

  it('統合コミット・残したコミット・接続位置を新しい順に並べ、参照を統合後の位置へ付け替える', () => {
    const result = withIntegration(pair, cells, history, refMap, true, plannedOf);
    expect(summary(result.right.rows)).toEqual([
      ['x2', 'b2', ['replacement', 'content', 'parents', 'squash', 'non_merge'], [MAIN]],
      ['x1', 'b1', ['metadata', 'parents'], []],
      ['y0', 'r0', ['parents'], ['refs/heads/keep']],
      [sha(2), sha(2), [], []],
      [sha(1), sha(1), [], ['refs/tags/v1', 'refs/tags/v1b']],
      ['base', 'base', [], []],
    ]);
    expect(result.right.rows[0]?.replacementRuleNumbers).toEqual([2]);
    expect(result.right.rows[1]).not.toHaveProperty('replacementRuleNumbers');
    expect(result.right.rows[0]?.integrated).toBe(x2);
    expect(result.right.rows.at(-1)).toEqual({
      sha: 'base',
      origSha: 'base',
      placeholder: null,
      badges: [],
      refs: [],
      counterpart: null,
      integrated: { from: 'base', to: 'base', parents: [], subject: 'B の接続位置' },
    });
    expect(result.left.rows.map((row) => row.counterpart)).toEqual([3, 4]);
    expect(result.right.layout.rows.map((row) => [row.hasRefs, row.isMerge])).toEqual([
      [true, true],
      [false, false],
      [true, false],
      [false, false],
      [true, false],
      [false, false],
    ]);
  });

  it('出力全体を表示しない場合は統合先のブランチから辿れるコミットだけを並べる', () => {
    const result = withIntegration(pair, cells, { ...history, branches: { main: 'x2' } }, refMap, false);
    expect(result.right.rows.map((row) => row.sha)).toEqual(['x2', 'x1', sha(2), sha(1), 'base']);
    expect(result.right.rows.map((row) => row.badges)).toEqual([['parents'], ['parents'], [], [], []]);
  });

  it('親子関係で順序が決まらない統合コミットは、統合の新しいものから並べる', () => {
    const siblings = {
      ...history,
      commits: [integrated('b1', 'p1', [sha(2)]), integrated('b2', 'p2', [sha(2)])],
      retained: [],
    };
    const result = withIntegration(pair, cells, { ...siblings, branches: { a: 'p1', b: 'p2' } }, [], true);
    expect(result.right.rows.map((row) => row.sha)).toEqual(['p2', 'p1', sha(2), sha(1)]);
  });

  it.each<[string, Partial<IntegrationHistory>, string[]]>([
    [
      '接続位置が表示中のコミット',
      { base: sha(1), commits: [integrated('b1', 'x1', [sha(1)])], retained: [] },
      ['x1', sha(1)],
    ],
    ['接続位置が統合コミット自身', { base: 'x1', commits: [integrated('b1', 'x1', [])], retained: [] }, ['x1']],
    ['接続位置がない', { base: '', commits: [integrated('b1', 'x1', [sha(2)])], retained: [] }, ['x1', sha(2), sha(1)]],
  ])('%s なら接続位置の行を加えない', (_title, change, expected) => {
    const result = withIntegration(pair, cells, { ...history, branches: { main: 'x1' }, ...change }, [], true);
    expect(result.right.rows.map((row) => row.sha)).toEqual(expected);
    expect(result.right.rows.some((row) => row.integrated?.subject === 'B の接続位置')).toBe(false);
  });
});

describe('比較モデルの参照・バッジの詳細', () => {
  it('元の履歴の参照の有無をグラフに示し、参照のない行は空の一覧とする', () => {
    const model = buildCompareModel({ original: ORIGINAL, cells, refsByCommit: new Map([[sha(2), [MAIN]]]) });
    expect(model.aligned.left.layout.rows.map((row) => row.hasRefs)).toEqual([true, false]);
    expect(model.aligned.left.rows.map((row) => row.refs)).toEqual([[MAIN], []]);
    expect(model.aligned.right.rows.map((row) => row.refs)).toEqual([[MAIN], []]);
  });

  it('未処理の空欄行はバッジを持たない', () => {
    const model = buildCompareModel({ original: ORIGINAL, cells: new Map(), refsByCommit: new Map() });
    expect(model.aligned.right.rows.map((row) => row.badges)).toEqual([[], []]);
  });

  it('計画のドロップは置換・削除のバッジを付け、編集したコミット（統合先を含む）に編集のバッジを付ける', () => {
    const plan = cellsFromPlan(
      [
        planned(1),
        planned(2, {
          outcome: 'dropped_empty',
          mapsTo: sha(1),
          changes: { ...NO_CHANGES, deletions: true },
          replacementRuleNumbers: [1],
        }),
        planned(3, { outcome: 'squashed_into_next', mapsTo: sha(4) }),
        planned(4, { outcome: 'squash_result' }),
        planned(5, { outcome: 'dropped_empty', mapsTo: sha(4) }),
      ],
      [sha(3), sha(1), sha(1)],
    );
    expect(plan.get(sha(2))).toEqual({
      kind: 'dropped',
      target: sha(1),
      badges: ['replacement', 'deletions', 'dropped'],
      replacementRuleNumbers: [1],
    });
    expect(plan.get(sha(5))).toEqual({ kind: 'dropped', target: sha(4), badges: ['dropped'] });
    expect(plan.get(sha(1))).toMatchObject({ badges: ['edited'] });
    expect(plan.get(sha(4))).toMatchObject({ badges: ['squash', 'edited'] });
  });

  it('記録からの空欄は統合先を示し、削除でドロップしたものだけに削除のバッジを付ける', () => {
    const records = cellsFromRecords(
      [
        record(1, { outcome: 'reused' }),
        record(2, { outcome: 'squashed_into_next', newSha: sha(3) }),
        record(3, { outcome: 'squash_result', newParents: [sha(1)] }),
        record(4, { outcome: 'dropped_empty', newSha: sha(3), changes: { ...NO_CHANGES, deletions: true } }),
        record(5, { outcome: 'rewritten', newSha: null, changes: { ...NO_CHANGES, deletions: true } }),
        record(6, { newParents: [sha(1), sha(2)] }),
      ],
      new Map([
        [sha(1), []],
        [sha(6), [sha(1), sha(2)]],
      ]),
    );
    expect(records.get(sha(1))).toMatchObject({ badges: [] });
    expect(records.get(sha(2))).toEqual({ kind: 'squashed', target: sha(3) });
    expect(records.get(sha(3))).toMatchObject({ badges: ['squash'] });
    expect(records.get(sha(4))).toEqual({ kind: 'dropped', target: sha(3), badges: ['deletions', 'dropped'] });
    expect(records.get(sha(5))).toEqual({ kind: 'dropped', target: null });
    expect(records.get(sha(6))).toMatchObject({ badges: [] });
  });
});
