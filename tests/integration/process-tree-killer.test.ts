import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { describe, expect, it } from 'vitest';
import { createProcessTreeKiller, treeSpawnOptions } from '../../src/main/infra/process-tree-killer';

/** プロセスが存在するかを返す。 */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** 条件が満たされるまで待つ（タイムアウトで false）。 */
async function waitUntil(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return predicate();
}

describe('ProcessTreeKiller（実プロセス）', () => {
  it('子プロセスと孫プロセスをツリーごと終了させる', async () => {
    // 親: 孫プロセスを起動し、その PID を出力して待機し続ける
    const parentScript = [
      'const { spawn } = require("node:child_process");',
      'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
      'process.stdout.write(String(child.pid) + "\\n");',
      'setInterval(() => {}, 1000);',
    ].join('\n');
    const parent = spawn(process.execPath, ['-e', parentScript], {
      ...treeSpawnOptions(process.platform),
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const [chunk] = (await once(parent.stdout, 'data')) as [Buffer];
    const grandchildPid = Number(chunk.toString().trim());
    const parentPid = parent.pid as number;
    expect(isAlive(parentPid)).toBe(true);
    expect(isAlive(grandchildPid)).toBe(true);

    await createProcessTreeKiller().kill(parentPid);

    expect(await waitUntil(() => !isAlive(parentPid) && !isAlive(grandchildPid), 10_000)).toBe(true);
  });

  it('既に終了したプロセスを指定してもエラーにならない', async () => {
    const child = spawn(process.execPath, ['-e', ''], { ...treeSpawnOptions(process.platform), stdio: 'ignore' });
    await once(child, 'exit');
    await expect(createProcessTreeKiller().kill(child.pid as number)).resolves.toBeUndefined();
  });
});
