import type { RewriteRecipe } from '@shared/types';
import { describe, expect, it } from 'vitest';
import { type RecipeContext, validateRecipe } from '../../../../src/main/domain/recipe-validation';
import { createDefaultRecipe } from '../../../../src/main/domain/session-defaults';
import { buildDag } from '../../../helpers/dag';

// main: A ← B ← C、feature: C ← D、other: X（別ルート）
const context: RecipeContext = {
  heads: { main: 'C', feature: 'D', other: 'X' },
  commits: buildDag([
    ['A', [], 1],
    ['B', ['A'], 2],
    ['C', ['B'], 3],
    ['D', ['C'], 4],
    ['X', [], 5],
  ]),
  refsByCommit: new Map([['C', ['refs/heads/main']]]),
};

/** 既定レシピ（main 選択）に変更を加える。 */
function recipe(overrides: Partial<RewriteRecipe> = {}): RewriteRecipe {
  return { ...createDefaultRecipe(['main']), ...overrides };
}

/** 検証エラーのコードと対象だけを取り出す。 */
function codes(overrides: Partial<RewriteRecipe>): Array<[string, string | undefined]> {
  return validateRecipe(recipe(overrides), context).errors.map((error) => [error.code, error.target]);
}

describe('編集レシピの検証（docs/specs/rewrite-rules-and-plan.md 第4節 異常系）', () => {
  it('問題のないレシピはエラーなしで、対象コミット集合を返す', () => {
    const result = validateRecipe(recipe({ selectedBranches: ['main', 'feature'] }), context);
    expect(result.errors).toEqual([]);
    expect([...result.included].sort()).toEqual(['A', 'B', 'C', 'D']);
  });

  it.each<[string, Partial<RewriteRecipe>, Array<[string, string | undefined]>]>([
    ['対象ブランチが1つもない', { selectedBranches: [] }, [['NO_BRANCH_SELECTED', undefined]]],
    ['存在しないブランチ', { selectedBranches: ['main', 'gone'] }, [['UNKNOWN_BRANCH', 'gone']]],
    [
      '無効な正規表現・空パターン',
      {
        replaceRules: [
          {
            id: 'r1',
            enabled: true,
            pattern: '(',
            replacement: '',
            isRegex: true,
            caseSensitive: true,
            targets: { fileContent: true, filePath: false, commitMessage: false, authorCommitter: false },
          },
          {
            id: 'r2',
            enabled: false,
            pattern: '',
            replacement: '',
            isRegex: false,
            caseSensitive: true,
            targets: { fileContent: true, filePath: false, commitMessage: false, authorCommitter: false },
          },
        ],
      },
      [
        ['INVALID_REGEX', 'r1'],
        ['EMPTY_PATTERN', 'r2'],
      ],
    ],
    [
      '不正な削除パス',
      { deleteRules: [{ id: 'd1', enabled: true, kind: 'path', pattern: '/abs' }] },
      [['ABSOLUTE', 'd1']],
    ],
    [
      'ルール ID の重複',
      {
        deleteRules: [
          { id: 'd', enabled: true, kind: 'path', pattern: 'a' },
          { id: 'd', enabled: true, kind: 'path', pattern: 'b' },
        ],
      },
      [['DUPLICATE_RULE_ID', 'd']],
    ],
    ['対象外コミットの個別編集', { commitEdits: { X: { message: 'x' } } }, [['UNKNOWN_EDIT_COMMIT', 'X']]],
    [
      '日時の形式誤り',
      { commitEdits: { B: { authorDate: '2024-01-01', committerDate: '1700000000 +0900' } } },
      [['INVALID_DATE', 'B']],
    ],
  ])('%s', (_title, overrides, expected) => {
    expect(codes(overrides)).toEqual(expected);
  });

  it('Squash のエラーと参照移動の警告を返す', () => {
    const blocked = validateRecipe(
      recipe({ squashes: [{ commit: 'C', into: 'A', metadataFrom: 'B', message: null }] }),
      context,
    );
    expect(blocked.errors.map((error) => [error.code, error.target])).toEqual([['NOT_DIRECT_PARENT', 'C']]);
    const moving = validateRecipe(
      recipe({
        selectedBranches: ['main', 'feature'],
        squashes: [{ commit: 'D', into: 'C', metadataFrom: 'B', message: null }],
      }),
      context,
    );
    expect(moving.squash.warnings).toEqual([
      { commit: 'C', code: 'REFS_WILL_MOVE', refs: ['refs/heads/main'], movesTo: 'D' },
    ]);
  });
});
