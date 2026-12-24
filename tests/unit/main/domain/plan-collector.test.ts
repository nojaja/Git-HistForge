import { describe, expect, it } from 'vitest';
import { PlanCollector, type WarningCommitView } from '../../../../src/main/domain/plan-collector';
import type { TreeTransformResult } from '../../../../src/main/domain/tree-transformer';

/** tree() で上書きする項目（findings は一部だけ指定できる）。 */
type TreeOverrides = Partial<Omit<TreeTransformResult, 'findings'>> & {
  findings?: Partial<TreeTransformResult['findings']>;
};

/**
 * ツリー変換の結果を作る（指定しない項目は空）。
 * @param overrides 上書きする項目
 * @returns ツリー変換の結果
 */
function tree(overrides: TreeOverrides = {}): TreeTransformResult {
  const { findings, ...rest } = overrides;
  const result: TreeTransformResult = {
    origTreeSha: 'o',
    treeSha: 't',
    changed: false,
    files: [],
    deleted: [],
    collisions: [],
    windowsProblems: [],
    caseCollisions: [],
    ...rest,
    findings: { submodules: [], lfs: false, nonUtf8Regex: [], invalidRenames: [], nonUtf8Names: [], ...findings },
  };
  return result;
}

/**
 * 警告判定に使うコミットを作る。
 * @param origSha 元コミット
 * @param overrides 上書きする項目
 * @returns コミット
 */
function view(origSha: string, overrides: Partial<WarningCommitView> = {}): WarningCommitView {
  return { origSha, outcome: 'rewritten', becameNonMerge: false, signatureDropped: false, ...overrides };
}

describe('PlanCollector', () => {
  it('何も集めていなければ警告も削除もない', () => {
    const collector = new PlanCollector();
    expect(collector.warnings([view('c1')])).toEqual([]);
    expect(collector.deletedPaths()).toEqual([]);
    expect(collector.ruleHits()).toEqual({});
  });

  it('削除したパスをパス順に、ルール ID を整列・重複なしでまとめ、コミット数を数える', () => {
    const collector = new PlanCollector();
    const file = (path: string, ruleId: string) => ({ path, mode: '100644', sha: 's', ruleId });
    collector.addTree('c1', tree({ deleted: [file('z.log', 'r2'), file('a.key', 'r9')] }));
    collector.addTree('c2', tree({ deleted: [file('z.log', 'r1'), file('z.log', 'r2')] }));
    expect(collector.deletedPaths()).toEqual([
      { path: 'a.key', ruleIds: ['r9'], commits: 1 },
      { path: 'z.log', ruleIds: ['r1', 'r2'], commits: 3 },
    ]);
  });

  it('ルールのヒットはコミット数と出現数を足し上げる', () => {
    const collector = new PlanCollector();
    collector.addCommitHits({ r1: 2, r2: 1 });
    collector.addCommitHits({ r1: 5 });
    expect(collector.ruleHits()).toEqual({ r1: { commits: 2, occurrences: 7 }, r2: { commits: 1, occurrences: 1 } });
  });

  it('警告を決まった順に並べ、同じ衝突は最初のコミットで1度だけ出す', () => {
    const collector = new PlanCollector();
    const collision = { path: 'same.txt', sources: ['a.txt', 'b.txt'] };
    collector.addTree(
      'c1',
      tree({
        collisions: [collision],
        findings: {
          submodules: ['sub'],
          lfs: true,
          nonUtf8Regex: ['latin1.txt'],
          invalidRenames: ['bad/'],
          nonUtf8Names: ['\uFFFD.txt'],
        },
        windowsProblems: [{ path: 'con.txt', problem: 'RESERVED_NAME' }],
        caseCollisions: [['A.txt', 'a.txt']],
      }),
    );
    collector.addTree('c2', tree({ collisions: [collision, { path: 'same.txt', sources: ['a.txt', 'c.txt'] }] }));
    collector.addUnresolved('c3', [{ token: 'abcd123', reason: 'not_found' }]);
    const warnings = collector.warnings([
      view('kept'),
      view('dropped', { outcome: 'dropped_empty', becameNonMerge: true }),
      view('flattened', { becameNonMerge: true }),
      view('unsigned', { signatureDropped: true }),
    ]);
    expect(warnings).toEqual([
      { code: 'NON_UTF8_PATH', severity: 'error', paths: ['\uFFFD.txt'] },
      { code: 'INVALID_RENAMED_PATH', severity: 'error', paths: ['bad/'] },
      { code: 'DROPPED_COMMITS', severity: 'warning', commits: ['dropped'] },
      { code: 'MERGE_BECOMES_NON_MERGE', severity: 'warning', commits: ['flattened'] },
      { code: 'SIGNATURE_DROPPED', severity: 'warning', commits: ['unsigned'] },
      { code: 'PATH_COLLISION', severity: 'warning', commit: 'c1', ...collision },
      { code: 'PATH_COLLISION', severity: 'warning', commit: 'c2', path: 'same.txt', sources: ['a.txt', 'c.txt'] },
      { code: 'UNRESOLVED_HASH', severity: 'warning', commit: 'c3', token: 'abcd123', reason: 'not_found' },
      { code: 'SUBMODULE_DETECTED', severity: 'warning', paths: ['sub'] },
      { code: 'LFS_DETECTED', severity: 'warning' },
      { code: 'NON_UTF8_REGEX', severity: 'warning', paths: ['latin1.txt'] },
      { code: 'WINDOWS_INCOMPATIBLE_PATH', severity: 'warning', path: 'con.txt', problem: 'RESERVED_NAME' },
      { code: 'CASE_COLLISION', severity: 'warning', paths: ['A.txt', 'a.txt'] },
    ]);
  });

  it('パスと衝突元をつなげると同じ文字列になる衝突も別々に出す', () => {
    const collector = new PlanCollector();
    const collisions = [
      { path: 'ab', sources: ['c', 'd'] },
      { path: 'a', sources: ['bc', 'd'] },
      { path: 'a', sources: ['b', 'cd'] },
    ];
    collector.addTree('c1', tree({ collisions }));
    const found = collector.warnings([]).filter((warning) => warning.code === 'PATH_COLLISION');
    expect(found).toEqual(
      collisions.map((collision) => ({ code: 'PATH_COLLISION', severity: 'warning', commit: 'c1', ...collision })),
    );
  });

  it('LFS は一度見つかれば、後のツリーで見つからなくても警告する', () => {
    const collector = new PlanCollector();
    collector.addTree('c1', tree({ findings: { lfs: true } }));
    collector.addTree('c2', tree());
    expect(collector.warnings([])).toEqual([{ code: 'LFS_DETECTED', severity: 'warning' }]);
  });

  it('同じパスの検出は1つにまとめ、Windows の問題は最後のものを残す', () => {
    const collector = new PlanCollector();
    collector.addTree(
      'c1',
      tree({
        findings: { submodules: ['sub'] },
        windowsProblems: [{ path: 'x.', problem: 'TRAILING_DOT_OR_SPACE' }],
        caseCollisions: [['B', 'b']],
      }),
    );
    collector.addTree(
      'c2',
      tree({
        findings: { submodules: ['sub', 'sub2'] },
        windowsProblems: [{ path: 'x.', problem: 'INVALID_CHARACTER' }],
        caseCollisions: [
          ['B', 'b'],
          ['A', 'bc'],
          ['Ab', 'c'],
        ],
      }),
    );
    expect(collector.warnings([])).toEqual([
      { code: 'SUBMODULE_DETECTED', severity: 'warning', paths: ['sub', 'sub2'] },
      { code: 'WINDOWS_INCOMPATIBLE_PATH', severity: 'warning', path: 'x.', problem: 'INVALID_CHARACTER' },
      { code: 'CASE_COLLISION', severity: 'warning', paths: ['B', 'b'] },
      { code: 'CASE_COLLISION', severity: 'warning', paths: ['A', 'bc'] },
      { code: 'CASE_COLLISION', severity: 'warning', paths: ['Ab', 'c'] },
    ]);
  });
});
