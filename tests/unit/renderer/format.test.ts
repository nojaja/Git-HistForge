import type { ExecutionLogEvent, ExecutionLogRecord } from '@shared/types';
import { describe, expect, it } from 'vitest';
import {
  BADGE_LABELS,
  describeLog,
  formatTime,
  type LogLine,
  ruleBadgeLabel,
  STATE_LABELS,
  shortSha,
} from '../../../src/renderer/format';

/** ログレコードを作る。 */
function log(event: ExecutionLogEvent): ExecutionLogRecord {
  return { v: 1, seq: 1, at: '2026-01-01T00:00:00.000Z', ...event } as ExecutionLogRecord;
}

const RUN_END = {
  kind: 'run_end',
  runId: 'r',
  exitCode: 0,
  signal: null,
  timedOut: false,
  killedByUser: false,
} as const;

describe('表示用の書式', () => {
  it('状態とバッジの表示名', () => {
    expect(STATE_LABELS).toEqual({
      INITIALIZING: '取り込み中',
      PLANNING: '計画中',
      REPLAYING: 'リプレイ中',
      VERIFYING: '検証中',
      PAUSED_CONFLICT: 'コンフリクトで停止',
      PAUSED_VERIFY_FAILED: '検証失敗で停止',
      PAUSED_USER: '一時停止',
      READY_TO_FINALIZE: '最終化待ち',
      FINALIZING: '最終化中',
      COMPLETED: '完了',
      ABORTED: '中止',
      FAILED: '失敗',
    });
    expect(BADGE_LABELS).toEqual({
      replacement: '文字列置換',
      deletions: 'ファイル削除',
      paths: 'パス',
      content: '本文',
      metadata: 'メタデータ',
      edited: 'メタデータ編集',
      parents: '親',
      squash: '統合',
      dropped: 'ドロップ',
      non_merge: '非マージ化',
      manual: '手動修正',
    });
  });

  it.each<[string, number[] | undefined, string]>([
    ['番号なし', undefined, '置換'],
    ['空の番号', [], '置換'],
    ['複数の番号', [1, 12], '置換 #1, #12'],
  ])('ルール番号付きのバッジ名（%s）', (_title, numbers, expected) => {
    expect(ruleBadgeLabel('置換', numbers)).toBe(expected);
  });

  it.each<[string | null | undefined, string]>([
    ['0123456789abcdef', '01234567'],
    ['abc', 'abc'],
    ['', ''],
    [null, ''],
    [undefined, ''],
  ])('SHA %j の短縮表示は %j', (sha, expected) => {
    expect(shortSha(sha)).toBe(expected);
  });

  it('日時は現地時刻の年/月/日 時:分:秒（ゼロ埋め）で表示し、不明な値は空にする', () => {
    const date = new Date(2024, 0, 2, 3, 4, 5);
    expect(formatTime(date.getTime() / 1000)).toBe('2024/01/02 03:04:05');
    expect(formatTime(new Date(2024, 10, 22, 13, 45, 56).getTime() / 1000)).toBe('2024/11/22 13:45:56');
    expect(formatTime(null)).toBe('');
    expect(formatTime(Number.NaN)).toBe('');
    expect(formatTime(Number.POSITIVE_INFINITY)).toBe('');
  });

  it.each<[string, ExecutionLogEvent, LogLine]>([
    [
      '状態遷移（補足あり）',
      { kind: 'state', from: 'PLANNING', to: 'REPLAYING', note: '開始' },
      { tone: 'state', label: '状態', text: 'PLANNING → REPLAYING（開始）' },
    ],
    [
      '状態遷移（補足なし）',
      { kind: 'state', from: 'REPLAYING', to: 'COMPLETED' },
      { tone: 'state', label: '状態', text: 'REPLAYING → COMPLETED' },
    ],
    [
      'git の開始',
      { kind: 'git_start', runId: 'r', args: ['cat-file', '--batch'], cwd: '.' },
      { tone: 'info', label: 'git', text: 'git cat-file --batch' },
    ],
    [
      'タスクの開始',
      {
        kind: 'task_start',
        runId: 'r',
        taskId: 't',
        taskName: 'build',
        attempt: 2,
        command: 'npm test',
        cwd: '.',
        shell: 'cmd',
        envKeys: [],
      },
      { tone: 'info', label: 'タスク', text: 'build（2回目）: npm test' },
    ],
    ['標準出力', { kind: 'output', runId: 'r', stream: 'stdout', text: 'ok' }, { tone: 'info', label: '', text: 'ok' }],
    [
      '標準エラー',
      { kind: 'output', runId: 'r', stream: 'stderr', text: 'ng' },
      { tone: 'stderr', label: '', text: 'ng' },
    ],
    [
      'タイムアウト',
      { ...RUN_END, timedOut: true, killedByUser: true, durationMs: 5 },
      { tone: 'info', label: '終了', text: 'タイムアウトしました（5 ms）' },
    ],
    [
      '利用者による中断',
      { ...RUN_END, killedByUser: true, durationMs: 6 },
      { tone: 'info', label: '終了', text: '中断しました（6 ms）' },
    ],
    [
      '終了コード',
      { ...RUN_END, exitCode: 1, durationMs: 7 },
      { tone: 'info', label: '終了', text: '終了コード 1（7 ms）' },
    ],
    [
      'シグナルによる終了',
      { ...RUN_END, exitCode: null, signal: 'SIGTERM', durationMs: 8 },
      { tone: 'info', label: '終了', text: '終了コード SIGTERM（8 ms）' },
    ],
    [
      'MCP の呼び出し',
      { kind: 'mcp_call', tool: 'start_replay', clientName: 'agent', resultCode: 'OK', argsSummary: '{}' },
      { tone: 'mcp', label: 'MCP', text: 'start_replay（agent）: OK {}' },
    ],
    [
      'アプリの情報',
      { kind: 'app', level: 'info', message: 'hello' },
      { tone: 'info', label: 'アプリ', text: 'hello' },
    ],
    [
      'アプリの警告',
      { kind: 'app', level: 'warn', message: 'careful' },
      { tone: 'warn', label: 'アプリ', text: 'careful' },
    ],
    [
      'アプリのエラー',
      { kind: 'app', level: 'error', message: 'broken' },
      { tone: 'error', label: 'アプリ', text: 'broken' },
    ],
  ])('ログ（%s）の表示', (_title, event, expected) => {
    expect(describeLog(log(event))).toEqual(expected);
  });

  it('未知の種類のログは空の情報行にする', () => {
    expect(describeLog({ kind: 'unknown' } as unknown as ExecutionLogRecord)).toEqual({
      tone: 'info',
      label: '',
      text: '',
    });
  });
});
