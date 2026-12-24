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
  it.each<[unknown, { editorCommand: string | null; terminalCommand: string | null; gitExecutable?: string }]>([
    [undefined, { editorCommand: null, terminalCommand: null }],
    [
      { editorCommand: '  ', terminalCommand: 42 },
      { editorCommand: null, terminalCommand: null },
    ],
    [
      { editorCommand: ' code ', terminalCommand: ' wt -d {path} ' },
      { editorCommand: 'code', terminalCommand: 'wt -d {path}' },
    ],
    [
      { gitExecutable: ' C:\\Git\\bin\\git.exe ' },
      { editorCommand: null, terminalCommand: null, gitExecutable: 'C:\\Git\\bin\\git.exe' },
    ],
    [{ gitExecutable: '   ' }, { editorCommand: null, terminalCommand: null }],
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
    expect(normalizeUiPreferences({ lastParentDir: ' D:\\ws ' }).lastParentDir).toBe(' D:\\ws ');
    expect(normalizeUiPreferences({ lastParentDir: '   ' }).lastParentDir).toBeNull();
    expect(normalizeUiPreferences({ visibleColumns: null }).visibleColumns).toEqual({
      date: true,
      author: true,
      commit: true,
    });
    expect(normalizeUiPreferences(null).compareMode).toBe('aligned');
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
    ['上限のポートは保つ', { enabled: true, port: 65535, token: null }, { enabled: true, port: 65535, token: null }],
    [
      '上限を超えるポートは既定へ',
      { enabled: true, port: 65536, token: null },
      { enabled: true, port: DEFAULT_MCP_PORT, token: null },
    ],
    [
      '前に余分な文字があるトークンは捨てる',
      { enabled: true, port: 50000, token: `!${'x'.repeat(43)}` },
      { enabled: true, port: 50000, token: null },
    ],
    [
      '後ろに余分な文字があるトークンは捨てる',
      { enabled: true, port: 50000, token: `${'x'.repeat(43)}!` },
      { enabled: true, port: 50000, token: null },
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
  it.each<[string, Partial<VerificationTask>, NodeJS.Platform]>([
    ['既定のタスク', {}, 'win32'],
    ['タイムアウト 0（無制限）', { timeoutSec: 0 }, 'win32'],
    ['Windows の cmd', { shell: 'cmd' }, 'win32'],
    ['Windows の bash', { shell: 'bash' }, 'win32'],
    ['Linux の sh', { shell: 'sh' }, 'linux'],
    ['Linux の bash', { shell: 'bash' }, 'linux'],
  ])('%s の正しい設定は問題なし', (_label, overrides, platform) => {
    const valid = config({ tasks: [task(overrides)], manualSelection: ['0123456789abcdef'.repeat(2) + '01234567'] });
    expect(validateVerificationConfig(valid, platform)).toEqual([]);
  });

  it('手動選択は 40 桁ちょうどの小文字16進だけを受け付ける', () => {
    const tooLong = 'a'.repeat(41);
    const prefixed = `x${'a'.repeat(40)}`;
    const issues = validateVerificationConfig(config({ manualSelection: [tooLong, prefixed] }), 'win32');
    expect(issues).toEqual([
      {
        code: 'INVALID_MANUAL_SELECTION',
        message: `検証対象の指定に不正なコミット ID があります: ${tooLong}, ${prefixed}`,
      },
    ]);
  });

  it.each<[string, Partial<VerificationTask>, NodeJS.Platform, string, string]>([
    ['空の名前', { name: ' ' }, 'win32', 'EMPTY_TASK_NAME', 'タスク名を入力してください'],
    ['空白だけのコマンド', { command: '  ' }, 'win32', 'EMPTY_COMMAND', 'コマンドを入力してください'],
    [
      '負のタイムアウト',
      { timeoutSec: -1 },
      'win32',
      'INVALID_TIMEOUT',
      'タイムアウトは 0 以上の整数（秒）で指定してください',
    ],
    [
      '小数のタイムアウト',
      { timeoutSec: 1.5 },
      'win32',
      'INVALID_TIMEOUT',
      'タイムアウトは 0 以上の整数（秒）で指定してください',
    ],
    [
      '親へ出る作業ディレクトリ',
      { workingSubDir: 'a/../..' },
      'win32',
      'INVALID_WORKING_DIR',
      '作業ディレクトリは出力リポジトリ内の相対パスで指定してください: a/../..',
    ],
    ['不正な環境変数名', { env: { 'A-B': '1' } }, 'win32', 'INVALID_ENV_NAME', '環境変数名が不正です: A-B'],
    [
      '予約された環境変数名',
      { env: { histforge_x: '1' } },
      'win32',
      'RESERVED_ENV_NAME',
      'HISTFORGE_ で始まる環境変数はアプリが設定します: histforge_x',
    ],
    ['Linux の cmd', { shell: 'cmd' }, 'linux', 'UNSUPPORTED_SHELL', 'この OS では使えないシェルです: cmd'],
    ['Windows の sh', { shell: 'sh' }, 'win32', 'UNSUPPORTED_SHELL', 'この OS では使えないシェルです: sh'],
  ])('%s を理由を示すメッセージで拒否する', (_label, overrides, platform, code, message) => {
    expect(validateVerificationConfig(config({ tasks: [task(overrides)] }), platform)).toEqual([
      { code, taskId: 't1', message },
    ]);
  });

  it('アプリの接頭辞でない環境変数と、正しいクリーンアップは問題なし', () => {
    const valid = config({
      tasks: [task({ env: { PATH_EXTRA: '1', MY_HISTFORGE: '2' } })],
      postSuccessCleanup: { command: 'git clean -fdx', shell: 'powershell' },
    });
    expect(validateVerificationConfig(valid, 'win32')).toEqual([]);
  });

  it('重複 ID・クリーンアップ・手動選択の問題のメッセージ', () => {
    const issues = validateVerificationConfig(
      config({
        tasks: [task(), task()],
        postSuccessCleanup: { command: ' ', shell: 'cmd' },
        manualSelection: ['abc', 'a'.repeat(40), 'XYZ'],
      }),
      'linux',
    );
    expect(issues.map((issue) => issue.message)).toEqual([
      'タスク ID が重複しています: t1',
      '成功後クリーンアップのコマンドを入力してください',
      'この OS では使えないシェルです: cmd',
      '検証対象の指定に不正なコミット ID があります: abc, XYZ',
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
    ['  ', false],
    ['/abs', false],
    ['C:\\abs', false],
    ['..\\x', false],
  ])('作業ディレクトリ %j の判定は %s', (dir, expected) => {
    expect(isSafeWorkingSubDir(dir)).toBe(expected);
  });
});
