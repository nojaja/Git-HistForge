import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseSessionFile, SessionFormatError } from '../../../../src/main/domain/session-file';
import { folderNameProblem, workspaceLayout } from '../../../../src/main/domain/workspace-layout';

describe('ワークスペースのパス（docs/architecture.md 第3節）', () => {
  it('ルートと出力リポジトリ名から各パスを求める', () => {
    const root = join('base', 'ws');
    expect(workspaceLayout(root, 'repo')).toEqual({
      root,
      outputRepo: join(root, 'repo'),
      scriptDir: join(root, 'script'),
      sourceMirror: join(root, '.source-mirror'),
      sessionFile: join(root, 'session.json'),
      commitMap: join(root, 'commit-map.jsonl'),
      executionLog: join(root, 'execution-log.jsonl'),
      emptyHooksDir: join(root, 'repo', '.git', 'histforge-empty-hooks'),
      objectTempDir: join(root, 'repo', '.git', 'histforge-tmp'),
    });
  });

  it.each([
    ['repo', false, false],
    ['', false, true],
    ['..', false, true],
    ['a/b', false, true],
    ['a\u0001', false, true],
    ['name.', false, true],
    ['script', true, true],
    ['script', false, false],
  ])('フォルダ名 %j（予約名検査 %s）は問題あり=%s', (name, reserved, problem) => {
    expect(folderNameProblem(name, reserved) !== null).toBe(problem);
  });
});

describe('session.json の構造検査', () => {
  const valid = {
    schemaVersion: 1,
    state: 'PLANNING',
    source: { uri: '/repo', refsSnapshot: { heads: {}, tags: [] } },
    workspace: { repoDirName: 'repo' },
    recipe: { revision: 1, selectedBranches: [] },
    verification: { tasks: [] },
  };

  it('必要な項目があれば受け付ける', () => {
    expect(parseSessionFile(valid)).toBe(valid);
  });

  it.each([
    ['配列', []],
    ['スキーマ版数', { ...valid, schemaVersion: 2 }],
    ['状態', { ...valid, state: 'UNKNOWN' }],
    ['入力元', { ...valid, source: { uri: 1 } }],
    ['出力リポジトリ名', { ...valid, workspace: {} }],
    ['レシピ', { ...valid, recipe: { revision: '1' } }],
    ['検証設定', { ...valid, verification: null }],
  ])('%s が不正なら SessionFormatError', (_title, value) => {
    expect(() => parseSessionFile(value)).toThrow(SessionFormatError);
  });
});
