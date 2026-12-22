import { describe, expect, it, vi } from 'vitest';
import {
  createProcessTreeKiller,
  findEscapedDescendants,
  parseProcessList,
  treeSpawnOptions,
} from '../../../../src/main/infra/process-tree-killer';

/** ESRCH（プロセスなし）エラーを生成する。 */
function esrch(): NodeJS.ErrnoException {
  return Object.assign(new Error('no such process'), { code: 'ESRCH' });
}

describe('ProcessTreeKiller（OS 抽象化）', () => {
  it('Windows では taskkill /T /F でツリーごと終了する', async () => {
    const runCommand = vi.fn().mockResolvedValue({ exitCode: 0 });
    const killer = createProcessTreeKiller({ platform: 'win32', runCommand });
    await killer.kill(1234);
    expect(runCommand).toHaveBeenCalledWith('taskkill', ['/PID', '1234', '/T', '/F']);
  });

  it('Windows で対象プロセスが既に存在しない（終了コード 128）場合は成功扱い', async () => {
    const runCommand = vi.fn().mockResolvedValue({ exitCode: 128 });
    const killer = createProcessTreeKiller({ platform: 'win32', runCommand });
    await expect(killer.kill(1)).resolves.toBeUndefined();
  });

  it('Windows で taskkill が失敗した場合はエラー', async () => {
    const runCommand = vi.fn().mockResolvedValue({ exitCode: 1 });
    const killer = createProcessTreeKiller({ platform: 'win32', runCommand });
    await expect(killer.kill(1)).rejects.toThrow(/taskkill/);
  });

  it('POSIX ではプロセスグループへ SIGTERM を送り、終了すれば SIGKILL は送らない', async () => {
    const signals: Array<[number, NodeJS.Signals | 0]> = [];
    const sendSignal = vi.fn((pid: number, signal: NodeJS.Signals | 0) => {
      signals.push([pid, signal]);
      if (signal === 0) throw esrch();
    });
    const killer = createProcessTreeKiller({ platform: 'linux', sendSignal, graceMs: 50, pollMs: 5 });
    await killer.kill(4321);
    expect(signals).toEqual([
      [-4321, 'SIGTERM'],
      [-4321, 0],
    ]);
  });

  it('POSIX で猶予時間内に終了しなければ SIGKILL を送る', async () => {
    const signals: Array<NodeJS.Signals | 0> = [];
    const sendSignal = vi.fn((_pid: number, signal: NodeJS.Signals | 0) => {
      signals.push(signal);
    });
    const killer = createProcessTreeKiller({ platform: 'linux', sendSignal, graceMs: 20, pollMs: 5 });
    await killer.kill(4321);
    expect(signals[0]).toBe('SIGTERM');
    expect(signals.at(-1)).toBe('SIGKILL');
  });

  it('POSIX で既に終了済みのプロセスグループは成功扱い', async () => {
    const sendSignal = vi.fn(() => {
      throw esrch();
    });
    const killer = createProcessTreeKiller({ platform: 'linux', sendSignal });
    await expect(killer.kill(1)).resolves.toBeUndefined();
  });

  it('Windows で起動時刻を指定しない場合は取りこぼしを探さない', async () => {
    const runCommand = vi.fn().mockResolvedValue({ exitCode: 0 });
    const listProcesses = vi.fn().mockResolvedValue([]);
    const killer = createProcessTreeKiller({ platform: 'win32', runCommand, listProcesses });
    await killer.kill(10);
    expect(listProcesses).not.toHaveBeenCalled();
  });

  it('Windows で taskkill の列挙から漏れて孤児になった子孫を追加で終了させる', async () => {
    const runCommand = vi.fn().mockResolvedValue({ exitCode: 0 });
    const listProcesses = vi
      .fn()
      .mockResolvedValueOnce([
        { pid: 20, parentPid: 10, createdAtMs: 5_000 },
        { pid: 30, parentPid: 20, createdAtMs: 5_100 },
        { pid: 40, parentPid: 10, createdAtMs: 3_000 },
        { pid: 50, parentPid: 99, createdAtMs: 6_000 },
      ])
      .mockResolvedValue([]);
    const killer = createProcessTreeKiller({ platform: 'win32', runCommand, listProcesses, sweepIntervalMs: 1 });
    await killer.kill(10, { startedAtMs: 5_000 });
    expect(runCommand.mock.calls.map(([, args]) => (args as string[])[1])).toEqual(['10', '20', '30']);
    expect(listProcesses).toHaveBeenCalledTimes(2);
  });

  it('Windows で最初の探索で見つからなくても、指定回数まで探し続ける', async () => {
    const runCommand = vi.fn().mockResolvedValue({ exitCode: 0 });
    const listProcesses = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ pid: 20, parentPid: 10, createdAtMs: 5_000 }])
      .mockResolvedValue([]);
    const killer = createProcessTreeKiller({
      platform: 'win32',
      runCommand,
      listProcesses,
      sweepRounds: 3,
      sweepIntervalMs: 1,
    });
    await killer.kill(10, { startedAtMs: 5_000 });
    expect(runCommand.mock.calls.map(([, args]) => (args as string[])[1])).toEqual(['10', '20']);
    expect(listProcesses).toHaveBeenCalledTimes(3);
  });

  it('Windows で探索の回数を使い切れば、見つかり続けてもやめる', async () => {
    const runCommand = vi.fn().mockResolvedValue({ exitCode: 0 });
    let next = 100;
    const listProcesses = vi.fn(async () => [{ pid: next++, parentPid: 10, createdAtMs: 5_000 }]);
    const killer = createProcessTreeKiller({
      platform: 'win32',
      runCommand,
      listProcesses,
      sweepRounds: 2,
      sweepIntervalMs: 1,
    });
    await killer.kill(10, { startedAtMs: 5_000 });
    expect(listProcesses).toHaveBeenCalledTimes(2);
    expect(runCommand).toHaveBeenCalledTimes(3);
  });

  it('Windows で取りこぼした子孫の taskkill が失敗した場合はエラー', async () => {
    const runCommand = vi.fn().mockResolvedValueOnce({ exitCode: 0 }).mockResolvedValue({ exitCode: 1 });
    const listProcesses = vi.fn().mockResolvedValue([{ pid: 20, parentPid: 10, createdAtMs: 5_000 }]);
    const killer = createProcessTreeKiller({ platform: 'win32', runCommand, listProcesses, sweepIntervalMs: 1 });
    await expect(killer.kill(10, { startedAtMs: 5_000 })).rejects.toThrow(/プロセス 20/);
  });

  it.each([
    ['win32', { detached: false }],
    ['linux', { detached: true }],
  ] as const)('%s ではツリー終了のための spawn オプション %o を使う', (platform, expected) => {
    expect(treeSpawnOptions(platform)).toEqual(expected);
  });
});

describe('findEscapedDescendants（取りこぼした子孫の抽出）', () => {
  it('終了させたプロセスより後に起動した子と、その子孫を返す', () => {
    const known = new Map([[10, 1_000]]);
    const found = findEscapedDescendants(
      [
        { pid: 30, parentPid: 20, createdAtMs: 1_200 },
        { pid: 20, parentPid: 10, createdAtMs: 1_100 },
        { pid: 40, parentPid: 10, createdAtMs: 999 },
        { pid: 50, parentPid: 77, createdAtMs: 2_000 },
      ],
      known,
    );
    expect(found).toEqual([20, 30]);
    expect([...known]).toEqual([
      [10, 1_000],
      [20, 1_100],
      [30, 1_200],
    ]);
  });

  it('起動時刻が親と同じ子は含め、既に終了させたものは返さない', () => {
    const known = new Map([
      [10, 1_000],
      [20, 1_000],
    ]);
    expect(
      findEscapedDescendants(
        [
          { pid: 20, parentPid: 10, createdAtMs: 1_000 },
          { pid: 30, parentPid: 10, createdAtMs: 1_000 },
        ],
        known,
      ),
    ).toEqual([30]);
  });

  it('親 PID が別のプロセスに再利用されている場合、再利用後に起動した子は除く', () => {
    const known = new Map([[10, 1_000]]);
    const found = findEscapedDescendants(
      [
        { pid: 10, parentPid: 1, createdAtMs: 3_000 },
        { pid: 20, parentPid: 10, createdAtMs: 2_000 },
        { pid: 30, parentPid: 10, createdAtMs: 3_000 },
        { pid: 40, parentPid: 10, createdAtMs: 3_500 },
      ],
      known,
    );
    expect(found).toEqual([20]);
  });

  it('親 PID のプロセスが終了させた本人のままなら、その子を含める', () => {
    const known = new Map([[10, 1_000]]);
    const found = findEscapedDescendants(
      [
        { pid: 10, parentPid: 1, createdAtMs: 1_000 },
        { pid: 20, parentPid: 10, createdAtMs: 1_500 },
      ],
      known,
    );
    expect(found).toEqual([20]);
  });
});

describe('parseProcessList（プロセス一覧の解釈）', () => {
  it('「PID 親PID 起動時刻」の行を解釈し、形式に合わない行は無視する', () => {
    expect(parseProcessList('4 0 1700000000000\r\n  12 4 1700000000123  \nheader\n1 2\n\n5 x 7')).toEqual([
      { pid: 4, parentPid: 0, createdAtMs: 1_700_000_000_000 },
      { pid: 12, parentPid: 4, createdAtMs: 1_700_000_000_123 },
    ]);
  });
});
