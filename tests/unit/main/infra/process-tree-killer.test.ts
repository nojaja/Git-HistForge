import { describe, expect, it, vi } from 'vitest';
import { createProcessTreeKiller, treeSpawnOptions } from '../../../../src/main/infra/process-tree-killer';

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

  it.each([
    ['win32', { detached: false }],
    ['linux', { detached: true }],
  ] as const)('%s ではツリー終了のための spawn オプション %o を使う', (platform, expected) => {
    expect(treeSpawnOptions(platform)).toEqual(expected);
  });
});
