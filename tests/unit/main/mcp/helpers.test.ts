import type { ExecutionLogEvent, ExecutionLogRecord, SessionState, SessionView } from '@shared/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { McpToolError, toErrorBody } from '../../../../src/main/mcp/errors';
import { hasReached, type WaitUntil, waitForSession } from '../../../../src/main/mcp/session-wait';
import { summarizeArgs } from '../../../../src/main/mcp/tool-registry';
import { FAILED_TASK_LOG_LINES, failedTaskOutput, selectLogs } from '../../../../src/main/mcp/tools/status-tools';
import type { SessionViewListener } from '../../../../src/main/services/app-controller';
import { PlanError } from '../../../../src/main/services/plan-service';
import { sessionView } from '../../../helpers/session-view';

const AT = '2026-01-01T00:00:00.000Z';
const REPLAYING: SessionState = 'REPLAYING';
const SHELL = 'cmd' as const;

/**
 * 連番を振った実行ログを作る。
 * @param events イベント
 * @returns 実行ログ
 */
function records(events: ExecutionLogEvent[]): ExecutionLogRecord[] {
  return events.map((event, index) => ({ v: 1, seq: index + 1, at: AT, ...event }) as ExecutionLogRecord);
}

/**
 * 状態と確定数を指定したセッションを作る。
 * @param state 状態
 * @param confirmed 確定数
 * @returns セッション
 */
function viewAt(state: SessionState, confirmed = 0): SessionView {
  return sessionView({
    state,
    session: {
      replay: {
        recipeRevision: 1,
        totalCommits: 5,
        confirmedCount: confirmed,
        startedAt: AT,
        finishedAt: null,
        current: null,
        pause: null,
      },
    },
  });
}

describe('summarizeArgs', () => {
  it.each<[string, unknown, string]>([
    ['オブジェクト以外は空', 'text', ''],
    ['null は空', null, ''],
    [
      '値・配列・オブジェクトを要約し、undefined は除く',
      { a: 1, b: [1, 2], c: { x: 1 }, d: undefined },
      'a=1, b=[2], c={…}',
    ],
    ['長い文字列は 40 文字で切る', { s: 'x'.repeat(50) }, `s=${'x'.repeat(40)}…`],
  ])('%s', (_name, args, expected) => {
    expect(summarizeArgs(args)).toBe(expected);
  });

  it('全体は 200 文字で切る', () => {
    const args = Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`key${index}`, 'v'.repeat(30)]));
    const summary = summarizeArgs(args);
    expect(summary).toHaveLength(201);
    expect(summary.endsWith('…')).toBe(true);
  });
});

describe('toErrorBody', () => {
  it.each<[string, unknown, object]>([
    ['McpToolError はそのまま', new McpToolError('BUSY', 'busy', { a: 1 }), { code: 'BUSY', details: { a: 1 } }],
    ['素通しのコード', Object.assign(new Error('x'), { code: 'REVISION_CONFLICT' }), { code: 'REVISION_CONFLICT' }],
    [
      '翻訳するコードは元のコードを cause に残す',
      Object.assign(new Error('x'), { code: 'NOT_EDITABLE', details: { sha: 'a' } }),
      { code: 'INVALID_STATE', details: { cause: 'NOT_EDITABLE', info: { sha: 'a' } } },
    ],
    [
      'PlanError の INVALID_RECIPE は INVALID_ARGUMENT',
      new PlanError('INVALID_RECIPE', 'bad', []),
      { code: 'INVALID_ARGUMENT', details: { cause: 'INVALID_RECIPE', info: [] } },
    ],
    ['未知のコードは INTERNAL_ERROR', Object.assign(new Error('x'), { code: 'EACCES' }), { code: 'INTERNAL_ERROR' }],
    ['Error 以外も扱う', 'boom', { code: 'INTERNAL_ERROR', message: 'boom' }],
  ])('%s', (_name, error, expected) => {
    expect(toErrorBody(error)).toMatchObject(expected);
  });
});

describe('failedTaskOutput / selectLogs', () => {
  const log = records([
    {
      kind: 'task_start',
      runId: 'r1',
      taskId: 't',
      taskName: 'build',
      attempt: 1,
      command: 'c',
      cwd: '.',
      shell: SHELL,
      envKeys: [],
    },
    { kind: 'output', runId: 'r1', stream: 'stdout', text: 'old\n' },
    {
      kind: 'task_start',
      runId: 'r2',
      taskId: 't',
      taskName: 'build',
      attempt: 2,
      command: 'c',
      cwd: '.',
      shell: SHELL,
      envKeys: [],
    },
    { kind: 'output', runId: 'r2', stream: 'stderr', text: 'line1\r\nline2\n' },
    { kind: 'app', level: 'info', message: 'm' },
  ]);

  it('最後の実行の出力を行に分けて返し、タスクがなければ空', () => {
    expect(failedTaskOutput(log, 't')).toEqual(['line1', 'line2']);
    expect(failedTaskOutput(log, 'none')).toEqual([]);
  });

  it(`出力は末尾 ${FAILED_TASK_LOG_LINES} 行まで`, () => {
    const many = records([
      {
        kind: 'task_start',
        runId: 'r',
        taskId: 't',
        taskName: 'n',
        attempt: 1,
        command: 'c',
        cwd: '.',
        shell: SHELL,
        envKeys: [],
      },
      { kind: 'output', runId: 'r', stream: 'stdout', text: Array.from({ length: 150 }, (_, i) => `l${i}`).join('\n') },
    ]);
    const lines = failedTaskOutput(many, 't');
    expect(lines).toHaveLength(FAILED_TASK_LOG_LINES);
    expect(lines.at(-1)).toBe('l149');
  });

  it.each<[string, number | undefined, number, string[] | undefined, number[]]>([
    ['afterSeq なしは末尾から', undefined, 2, undefined, [4, 5]],
    ['afterSeq ありは続きから', 1, 2, undefined, [2, 3]],
    ['種類で絞り込む', undefined, 10, ['output'], [2, 4]],
  ])('selectLogs: %s', (_name, afterSeq, limit, kinds, expected) => {
    expect(selectLogs(log, afterSeq, limit, kinds).map((record) => record.seq)).toEqual(expected);
  });
});

describe('waitForSession', () => {
  let listeners: Set<SessionViewListener>;
  const subscribe = (listener: SessionViewListener): (() => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const publish = (view: SessionView | null): void => {
    for (const listener of [...listeners]) listener(view);
  };

  beforeEach(() => {
    listeners = new Set();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /**
   * 待機を始める。
   * @param until 待つ条件
   * @param current 現在のセッション
   * @param signal 中断
   * @returns 待機と進捗の記録
   */
  function start(until: WaitUntil, current: SessionView | null, signal = new AbortController().signal) {
    const progress: number[] = [];
    const waiting = waitForSession({
      until,
      timeoutMs: 1000,
      signal,
      current,
      subscribe,
      onProgress: (confirmed) => progress.push(confirmed),
    });
    return { waiting, progress };
  }

  it.each<[Exclude<WaitUntil, 'any_change'>, SessionState, boolean]>([
    ['paused', 'PAUSED_CONFLICT', true],
    ['paused', 'COMPLETED', true],
    ['paused', REPLAYING, false],
    ['finished', 'PAUSED_USER', false],
    ['finished', 'READY_TO_FINALIZE', true],
  ])('hasReached(%s, %s) は %s', (until, state, reached) => {
    expect(hasReached(until, state)).toBe(reached);
  });

  it('すでに到達していれば即座に true', async () => {
    await expect(start('finished', viewAt('COMPLETED')).waiting).resolves.toBe(true);
    expect(listeners.size).toBe(0);
  });

  it('到達するまで待ち、確定数が増えたら進捗を通知する', async () => {
    const { waiting, progress } = start('paused', viewAt(REPLAYING, 0));
    publish(viewAt(REPLAYING, 1));
    publish(viewAt(REPLAYING, 1));
    publish(viewAt('PAUSED_VERIFY_FAILED', 2));
    await expect(waiting).resolves.toBe(true);
    expect(progress).toEqual([1, 2]);
    expect(listeners.size).toBe(0);
  });

  it('any_change は状態・確定数・開閉の変化で終わる', async () => {
    const { waiting } = start('any_change', viewAt(REPLAYING, 0));
    publish(viewAt(REPLAYING, 0));
    publish(viewAt(REPLAYING, 1));
    await expect(waiting).resolves.toBe(true);
    const closed = start('any_change', viewAt(REPLAYING, 0));
    publish(null);
    await expect(closed.waiting).resolves.toBe(true);
  });

  it('ワークスペースが閉じられたら false', async () => {
    const { waiting } = start('finished', viewAt(REPLAYING));
    publish(null);
    await expect(waiting).resolves.toBe(false);
  });

  it('タイムアウトで false', async () => {
    const { waiting } = start('finished', viewAt(REPLAYING));
    vi.advanceTimersByTime(1000);
    await expect(waiting).resolves.toBe(false);
    expect(listeners.size).toBe(0);
  });

  it('中断されたら false（開始前に中断済みでも false）', async () => {
    const controller = new AbortController();
    const { waiting } = start('finished', viewAt(REPLAYING), controller.signal);
    controller.abort();
    await expect(waiting).resolves.toBe(false);
    await expect(start('finished', viewAt(REPLAYING), controller.signal).waiting).resolves.toBe(false);
  });
});
