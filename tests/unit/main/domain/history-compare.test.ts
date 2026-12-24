import type { CommitMapRecord, PlannedCommit } from '@shared/types';
import { describe, expect, it } from 'vitest';
import { buildCompareModel, cellsFromPlan, cellsFromRecords } from '../../../../src/main/domain/history-compare';
import {
  compareTreeLists,
  createCommitMatcher,
  parseNumstat,
  parseRawDiff,
  parseTreeList,
  withLineCounts,
} from '../../../../src/main/domain/tree-changes';

const sha = (n: number): string => n.toString(16).padStart(40, '0');
const NEW = (n: number): string => `f${n.toString(16).padStart(39, '0')}`;
const NO_CHANGES = {
  deletions: false,
  paths: false,
  content: false,
  metadata: false,
  parents: false,
  degenerateParentsTrimmed: false,
};
const BLOB_A = 'a'.repeat(40);
const BLOB_B = 'b'.repeat(40);
const OLD_NAME = 'old name.txt';
const NEW_NAME = 'dir/new name.txt';

function planned(n: number, overrides: Partial<PlannedCommit>): PlannedCommit {
  return {
    origSha: sha(n),
    index: n,
    outcome: 'reused',
    mapsTo: sha(n),
    newSha: sha(n),
    newTreeSha: null,
    newParents: [],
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
    newSha: NEW(n),
    newTreeSha: null,
    ruleTreeSha: BLOB_A,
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

/** 1 ← 2 ← 3（2 を 3 へ Squash）← 4（マージ: 親 3 と 5）、5 は 1 の子でドロップ。 */
const ORIGINAL = [
  { sha: sha(1), parents: [] },
  { sha: sha(5), parents: [sha(1)] },
  { sha: sha(2), parents: [sha(1)] },
  { sha: sha(3), parents: [sha(2)] },
  { sha: sha(4), parents: [sha(3), sha(5)] },
];

describe('cellsFromPlan / buildCompareModel', () => {
  const cells = cellsFromPlan([
    planned(1, {}),
    planned(5, { outcome: 'dropped_empty', mapsTo: sha(1) }),
    planned(2, { outcome: 'squashed_into_next', mapsTo: sha(3) }),
    planned(3, {
      outcome: 'squash_result',
      newSha: NEW(3),
      newParents: [sha(1)],
      changes: { ...NO_CHANGES, content: true },
    }),
    planned(4, { outcome: 'rewritten', newSha: NEW(4), newParents: [sha(3)], becameNonMerge: true }),
  ]);
  const model = buildCompareModel({
    original: ORIGINAL,
    cells,
    refsByCommit: new Map([
      [sha(4), ['refs/heads/main']],
      [sha(5), ['refs/heads/side']],
    ]),
  });

  it('行揃え: Squash の起点・ドロップは空欄、統合後コミットは最終コミットの行', () => {
    const right = model.aligned.right.rows;
    expect(right.map((row) => [row.sha, row.placeholder])).toEqual([
      [NEW(4), null],
      [NEW(3), null],
      [null, 'squashed'],
      [null, 'dropped'],
      [sha(1), null],
    ]);
    expect(right[0]?.badges).toEqual(['non_merge']);
    expect(right[1]?.badges).toEqual(['content', 'squash']);
    expect(model.aligned.left.rows.map((row) => row.counterpart)).toEqual([0, 1, 1, 4, 4]);
    expect(right[4]?.refs).toEqual(['refs/heads/side']);
    expect(model.aligned.right.layout.rows[2]?.lane).toBeNull();
  });

  it('独立表示: 空欄を詰め、対応行を詰めた後の番号へ写す', () => {
    expect(model.independent.right.rows.map((row) => row.sha)).toEqual([NEW(4), NEW(3), sha(1)]);
    expect(model.independent.left.rows.map((row) => row.counterpart)).toEqual([0, 1, 1, 2, 2]);
    expect(model.independent.right.rows.map((row) => row.counterpart)).toEqual([0, 1, 4]);
    expect(model.independent.right.layout.laneCount).toBe(1);
  });

  it('編集後の内容がない元コミットは未処理の空欄', () => {
    const pending = buildCompareModel({ original: ORIGINAL, cells: new Map(), refsByCommit: new Map() });
    expect(pending.aligned.right.rows.every((row) => row.placeholder === 'pending' && row.counterpart === null)).toBe(
      true,
    );
    expect(pending.aligned.left.rows.every((row) => row.counterpart === null)).toBe(true);
    expect(pending.independent.right.rows).toEqual([]);
  });
});

describe('cellsFromRecords', () => {
  it('新 SHA を表示し、親・対応先は元コミット SHA で表し、手動修正・非マージ化を示す', () => {
    const cells = cellsFromRecords(
      [
        record(1, { outcome: 'reused', newSha: sha(1) }),
        record(5, { outcome: 'dropped_empty', newSha: sha(1) }),
        record(4, { newParents: [sha(1)], manuallyModified: true }),
        record(6, { outcome: 'dropped_empty', newSha: null }),
      ],
      new Map([[sha(4), [sha(3), sha(5)]]]),
    );
    expect(cells.get(sha(5))).toEqual({ kind: 'dropped', target: sha(1) });
    expect(cells.get(sha(6))).toEqual({ kind: 'dropped', target: null });
    expect(cells.get(sha(4))).toEqual({
      kind: 'commit',
      id: sha(4),
      sha: NEW(4),
      parents: [sha(1)],
      badges: ['non_merge', 'manual'],
    });
  });
});

describe('tree-changes', () => {
  it('raw 出力（追加・改名・削除）と numstat（バイナリ・改名）を突き合わせる', () => {
    const zero = '0'.repeat(40);
    const raw = [
      `:000000 100644 ${zero} ${BLOB_A} A`,
      'new.txt',
      `:100644 100644 ${BLOB_A} ${BLOB_B} R087`,
      OLD_NAME,
      NEW_NAME,
      `:100644 000000 ${BLOB_B} ${zero} D`,
      'bin.dat',
      '',
    ].join('\0');
    const numstat = ['3\t0\tnew.txt', '1\t1\t', OLD_NAME, NEW_NAME, '-\t-\tbin.dat', ''].join('\0');
    expect(withLineCounts(parseRawDiff(raw), parseNumstat(numstat))).toEqual([
      { status: 'A', path: 'new.txt', oldPath: null, oldBlob: null, newBlob: BLOB_A, added: 3, deleted: 0 },
      {
        status: 'R',
        path: NEW_NAME,
        oldPath: OLD_NAME,
        oldBlob: BLOB_A,
        newBlob: BLOB_B,
        added: 1,
        deleted: 1,
      },
      { status: 'D', path: 'bin.dat', oldPath: null, oldBlob: BLOB_B, newBlob: null, added: null, deleted: null },
    ]);
  });

  it('ls-tree の一覧を比べて追加・削除・変更・種別変更を返す', () => {
    const before = parseTreeList(
      [`100644 blob ${BLOB_A}\tsame.txt`, `100644 blob ${BLOB_A}\tgone.txt`, `100644 blob ${BLOB_A}\tmode.sh`, ''].join(
        '\0',
      ),
    );
    const after = parseTreeList(
      [
        `100644 blob ${BLOB_A}\tsame.txt`,
        `100755 blob ${BLOB_A}\tmode.sh`,
        `100644 blob ${BLOB_B}\tadded.txt`,
        '',
      ].join('\0'),
    );
    expect(compareTreeLists(before, after).map((entry) => [entry.status, entry.path])).toEqual([
      ['A', 'added.txt'],
      ['D', 'gone.txt'],
      ['T', 'mode.sh'],
    ]);
    const edited = parseTreeList(`100644 blob ${BLOB_B}\tsame.txt`);
    expect(compareTreeLists(parseTreeList(`100644 blob ${BLOB_A}\tsame.txt`), edited)).toMatchObject([
      { status: 'M', path: 'same.txt', oldBlob: BLOB_A, newBlob: BLOB_B },
    ]);
  });

  it('ls-tree の行は先頭のタブも名前の区切りとし、欠けた項目は空にする', () => {
    expect([...parseTreeList(['\tonly-name', 'mode\tshort', 'no-tab', ''].join('\0'))]).toEqual([
      ['only-name', { mode: '', blob: '' }],
      ['short', { mode: 'mode', blob: '' }],
    ]);
  });

  it('raw 出力の複写（: で始まるパス）・欠けた項目・末尾が 0 の blob・ヘッダー以外の行を読む', () => {
    const raw = [
      'noise',
      `:100644 100644 abc000 000abc C100`,
      'src.txt',
      ':copy.txt',
      ':100644 100644 abc',
      'short.txt',
    ].join('\0');
    expect(parseRawDiff(raw)).toEqual([
      {
        status: 'C',
        path: ':copy.txt',
        oldPath: 'src.txt',
        oldBlob: 'abc000',
        newBlob: '000abc',
        added: null,
        deleted: null,
      },
      { status: '', path: 'short.txt', oldPath: null, oldBlob: 'abc', newBlob: '', added: null, deleted: null },
    ]);
  });

  it('numstat の複数桁の行数・改行を含むパスを読み、形式の違う行は読み飛ばす', () => {
    const numstat = ['12\t345\tmulti\nline.txt', 'x1\t2\tbad.txt', '7\t-\tbin', ''].join('\0');
    expect([...parseNumstat(numstat)]).toEqual([
      ['multi\nline.txt', { added: 12, deleted: 345 }],
      ['bin', { added: 7, deleted: null }],
    ]);
  });

  it.each<[string, { regex: boolean; caseSensitive: boolean }, string | null, string[], boolean]>([
    ['fix', { regex: false, caseSensitive: false }, null, ['Fix bug'], true],
    ['fix', { regex: false, caseSensitive: true }, null, ['Fix bug'], false],
    ['a.c', { regex: false, caseSensitive: false }, null, ['abc'], false],
    ['a.c', { regex: true, caseSensitive: false }, null, ['abc'], true],
    ['abcd12', { regex: false, caseSensitive: false }, 'abcd1234', [], true],
    ['', { regex: false, caseSensitive: false }, 'abcd', ['x'], false],
    [' ABCD12 ', { regex: false, caseSensitive: true }, 'abcd1234', [], true],
    ['abc', { regex: false, caseSensitive: false }, 'abc123', [], false],
    ['zabcd', { regex: false, caseSensitive: false }, 'zabcd123', [], false],
    ['abcdz', { regex: false, caseSensitive: false }, 'abcdz123', [], false],
    ['a.c', { regex: false, caseSensitive: false }, null, ['a.c'], true],
    ['a.b.c', { regex: false, caseSensitive: false }, null, ['a.bxc'], false],
    ['^.$', { regex: true, caseSensitive: true }, null, ['😀'], true],
  ])('検索 %j %j', (query, options, commitSha, texts, expected) => {
    expect(createCommitMatcher(query, options)({ sha: commitSha, texts })).toBe(expected);
  });

  it('不正な正規表現はエラー', () => {
    expect(() => createCommitMatcher('(', { regex: true, caseSensitive: false })).toThrow();
  });
});
