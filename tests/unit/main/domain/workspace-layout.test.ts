import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseSessionFile, SessionFormatError } from '../../../../src/main/domain/session-file';
import {
  additionalSourceMirror,
  folderNameProblem,
  integrationDirectoryId,
  workspaceLayout,
} from '../../../../src/main/domain/workspace-layout';

const EMPTY = 'フォルダ名を入力してください';
const BAD_CHAR = 'フォルダ名に使用できない文字が含まれています';
const BAD_END = 'フォルダ名の末尾にドットや空白は使用できません';
const RESERVED = 'ワークスペースの予約名は使用できません';
const NOT_OBJECT = 'JSON オブジェクトではありません';
const BAD_SOURCE = '入力元の情報が不正です';
const BAD_RECIPE = '編集レシピが不正です';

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

  it.each<[string, boolean, string | null]>([
    ['repo', false, null],
    ['a b.c', false, null],
    [' lead', false, null],
    ['', false, EMPTY],
    ['   ', false, EMPTY],
    ['.', false, EMPTY],
    ['..', false, EMPTY],
    ['a/b', false, BAD_CHAR],
    ['a\\b', false, BAD_CHAR],
    ['a:b', false, BAD_CHAR],
    ['a\u0001', false, BAD_CHAR],
    ['a\u001f', false, BAD_CHAR],
    ['name.', false, BAD_END],
    ['name ', false, BAD_END],
    ['script', true, RESERVED],
    ['SCRIPT', true, RESERVED],
    ['.source-mirror', true, RESERVED],
    ['.source-mirrors', true, RESERVED],
    ['.integration-plans', true, RESERVED],
    ['session.json', true, RESERVED],
    ['commit-map.jsonl', true, RESERVED],
    ['Execution-Log.jsonl', true, RESERVED],
    ['script', false, null],
  ])('フォルダ名 %j（予約名検査 %s）の問題は %j', (name, reserved, problem) => {
    expect(folderNameProblem(name, reserved)).toBe(problem);
  });

  it('履歴統合の識別子は UUID だけを受け付け、追加編集元のミラーの場所に使う', () => {
    const id = '0123abcd-4567-89ab-cdef-0123456789ab';
    expect(integrationDirectoryId(id)).toBe(id);
    for (const invalid of [`x${id}`, `${id}x`, id.toUpperCase(), '']) {
      expect(() => integrationDirectoryId(invalid)).toThrow('履歴統合の識別子が不正です');
    }
    const root = join('base', 'ws');
    expect(additionalSourceMirror(workspaceLayout(root, 'repo'), id)).toBe(join(root, '.source-mirrors', id));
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

  it.each<[string, unknown]>([
    [NOT_OBJECT, []],
    [NOT_OBJECT, 'text'],
    [NOT_OBJECT, null],
    ['未対応のスキーマ版数です', { ...valid, schemaVersion: 2 }],
    ['状態が不正です', { ...valid, state: 'UNKNOWN' }],
    [BAD_SOURCE, { ...valid, source: { uri: 1 } }],
    [BAD_SOURCE, { ...valid, source: { uri: '/repo' } }],
    [BAD_SOURCE, { ...valid, source: [] }],
    ['出力リポジトリ名が不正です', { ...valid, workspace: {} }],
    ['出力リポジトリ名が不正です', { ...valid, workspace: null }],
    [BAD_RECIPE, { ...valid, recipe: { revision: '1', selectedBranches: [] } }],
    [BAD_RECIPE, { ...valid, recipe: { revision: 1, selectedBranches: 'main' } }],
    [BAD_RECIPE, { ...valid, recipe: null }],
    ['検証設定が不正です', { ...valid, verification: null }],
    ['検証設定が不正です', { ...valid, verification: { tasks: {} } }],
  ])('%s の内容は SessionFormatError', (detail, value) => {
    const error = (() => {
      try {
        parseSessionFile(value);
      } catch (caught) {
        return caught;
      }
      return null;
    })();
    expect(error).toBeInstanceOf(SessionFormatError);
    expect(error).toMatchObject({
      name: 'SessionFormatError',
      detail,
      message: `session.json の内容が不正です: ${detail}`,
    });
  });
});
