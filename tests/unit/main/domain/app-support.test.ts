import type { VerificationConfig, VerificationTask } from '@shared/types';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_COLUMN_WIDTHS,
  DEFAULT_MCP_PORT,
  normalizeExternalToolSettings,
  normalizeMcpSettings,
  normalizeUiPreferences,
} from '../../../../src/main/domain/app-settings';
import { buildEditorCommand, splitCommandLine } from '../../../../src/main/domain/command-line';
import {
  CLEANUP_TASK_ID,
  isSafeWorkingSubDir,
  validateVerificationConfig,
} from '../../../../src/main/domain/verification-validation';

const TARGET = 'D:\\ws\\repo';

describe('splitCommandLine / buildEditorCommand', () => {
  it.each<[string, string[]]>([
    ['code', ['code']],
    ['code  --wait ', ['code', '--wait']],
    ['"C:\\Program Files\\Editor\\ed.exe" -n', ['C:\\Program Files\\Editor\\ed.exe', '-n']],
    ['vim \'a b\' ""', ['vim', 'a b', '']],
    ['', []],
  ])('%j を分割する', (text, expected) => {
    expect(splitCommandLine(text)).toEqual(expected);
  });

  it('閉じていない引用符はエラー', () => {
    expect(() => splitCommandLine('code "abc')).toThrow('引用符が閉じていません');
  });

  it.each<[string, string[]]>([
    ['code "{path}"', ['code', TARGET]],
    ['code --folder={path}', ['code', `--folder=${TARGET}`]],
    ['code -n', ['code', '-n', TARGET]],
  ])('%j の {path} を置き換える（なければ末尾に加える）', (template, expected) => {
    expect(buildEditorCommand(template, TARGET)).toEqual(expected);
  });

  it('空のコマンドはエラー', () => {
    expect(() => buildEditorCommand('  ', TARGET)).toThrow('空です');
  });
});

describe('設定の正規化', () => {
  it.each<[unknown, { editorCommand: string | null; terminalCommand: string | null }]>([
    [undefined, { editorCommand: null, terminalCommand: null }],
    [
      { editorCommand: '  ', terminalCommand: 42 },
      { editorCommand: null, terminalCommand: null },
    ],
    [
      { editorCommand: ' code ', terminalCommand: ' wt -d {path} ' },
      { editorCommand: 'code', terminalCommand: 'wt -d {path}' },
    ],
  ])('外部ツール設定: 空白のみ・不正値は null（%j）', (value, expected) => {
    expect(normalizeExternalToolSettings(value)).toEqual(expected);
  });

  it('表示設定: 欠けた項目は既定値、列幅は範囲内へ丸める', () => {
    expect(normalizeUiPreferences(undefined)).toEqual({
      visibleColumns: { date: true, author: true, commit: true },
      columnWidths: DEFAULT_COLUMN_WIDTHS,
      compareMode: 'aligned',
      showTags: true,
      lastParentDir: null,
    });
    const normalized = normalizeUiPreferences({
      visibleColumns: { date: false, author: 'no' },
      columnWidths: { date: 10, author: 99999, commit: 120.6, description: 'x' },
      compareMode: 'independent',
      showTags: false,
      lastParentDir: 'C:\\workspaces',
    });
    expect(normalized.visibleColumns).toEqual({ date: false, author: true, commit: true });
    expect(normalized.columnWidths).toEqual({ description: 480, date: 40, author: 2000, commit: 121 });
    expect(normalized.compareMode).toBe('independent');
    expect(normalized.showTags).toBe(false);
    expect(normalized.lastParentDir).toBe('C:\\workspaces');
  });

  it.each<[string, unknown, { enabled: boolean; port: number; token: string | null }]>([
    ['ファイルなしは無効・既定ポート', undefined, { enabled: false, port: DEFAULT_MCP_PORT, token: null }],
    [
      '正しい値は保つ',
      { enabled: true, port: 50000, token: 'x'.repeat(43) },
      {
        enabled: true,
        port: 50000,
        token: 'x'.repeat(43),
      },
    ],
    [
      '範囲外のポートと形式違いのトークンは既定へ',
      { enabled: 'yes', port: 80, token: 'short' },
      {
        enabled: false,
        port: DEFAULT_MCP_PORT,
        token: null,
      },
    ],
    [
      '小数のポートは既定へ',
      { enabled: true, port: 50000.5, token: null },
      {
        enabled: true,
        port: DEFAULT_MCP_PORT,
        token: null,
      },
    ],
  ])('MCP 設定: %s', (_name, value, expected) => {
    expect(normalizeMcpSettings(value)).toEqual(expected);
  });
});

function task(overrides: Partial<VerificationTask> = {}): VerificationTask {
  return {
    id: 't1',
    name: 'build',
    enabled: true,
    sourceType: 'in_repo',
    command: 'npm test',
    workingSubDir: '.',
    env: {},
    timeoutSec: 300,
    ...overrides,
  };
}

function config(overrides: Partial<VerificationConfig> = {}): VerificationConfig {
  return {
    mode: 'impacted_and_descendants',
    manualSelection: [],
    tasks: [task()],
    cleanMode: 'fd',
    postSuccessCleanup: null,
    ...overrides,
  };
}

describe('validateVerificationConfig', () => {
  it('正しい設定は問題なし', () => {
    expect(validateVerificationConfig(config({ manualSelection: ['a'.repeat(40)] }), 'win32')).toEqual([]);
  });

  it.each<[string, Partial<VerificationTask>, NodeJS.Platform, string]>([
    ['空の名前', { name: ' ' }, 'win32', 'EMPTY_TASK_NAME'],
    ['空のコマンド', { command: '' }, 'win32', 'EMPTY_COMMAND'],
    ['負のタイムアウト', { timeoutSec: -1 }, 'win32', 'INVALID_TIMEOUT'],
    ['小数のタイムアウト', { timeoutSec: 1.5 }, 'win32', 'INVALID_TIMEOUT'],
    ['親へ出る作業ディレクトリ', { workingSubDir: 'a/../..' }, 'win32', 'INVALID_WORKING_DIR'],
    ['不正な環境変数名', { env: { 'A-B': '1' } }, 'win32', 'INVALID_ENV_NAME'],
    ['予約された環境変数名', { env: { histforge_x: '1' } }, 'win32', 'RESERVED_ENV_NAME'],
    ['Linux の cmd', { shell: 'cmd' }, 'linux', 'UNSUPPORTED_SHELL'],
    ['Windows の sh', { shell: 'sh' }, 'win32', 'UNSUPPORTED_SHELL'],
  ])('%s を拒否する', (_label, overrides, platform, code) => {
    expect(validateVerificationConfig(config({ tasks: [task(overrides)] }), platform)).toEqual([
      expect.objectContaining({ code, taskId: 't1' }),
    ]);
  });

  it('重複 ID・予約 ID・クリーンアップ・手動選択の問題を報告する', () => {
    const issues = validateVerificationConfig(
      config({
        tasks: [task(), task(), task({ id: CLEANUP_TASK_ID })],
        postSuccessCleanup: { command: ' ', shell: 'sh' },
        manualSelection: ['abc'],
      }),
      'win32',
    );
    expect(issues.map((issue) => [issue.code, issue.taskId])).toEqual([
      ['DUPLICATE_TASK_ID', 't1'],
      ['DUPLICATE_TASK_ID', CLEANUP_TASK_ID],
      ['EMPTY_COMMAND', CLEANUP_TASK_ID],
      ['UNSUPPORTED_SHELL', CLEANUP_TASK_ID],
      ['INVALID_MANUAL_SELECTION', undefined],
    ]);
  });

  it.each<[string, boolean]>([
    ['.', true],
    ['packages/app', true],
    ['', false],
    ['/abs', false],
    ['C:\\abs', false],
    ['..\\x', false],
  ])('作業ディレクトリ %j の判定は %s', (dir, expected) => {
    expect(isSafeWorkingSubDir(dir)).toBe(expected);
  });
});
