import type { ShellKind } from '@shared/types';
import { describe, expect, it } from 'vitest';
import { createProcessTreeKiller } from '../../src/main/infra/process-tree-killer';
import { runTask, shellInvocation } from '../../src/main/infra/task-runner';
import { createTempDir } from '../helpers/temp-dir';

const killer = createProcessTreeKiller();
const SHELL: ShellKind = process.platform === 'win32' ? 'cmd' : 'sh';
const NODE = `"${process.execPath}"`;
const HANG = `${NODE} -e "setInterval(() => {}, 1000)"`;

/** タスクを実行し、出力を集める。 */
async function run(
  command: string,
  extra: { timeoutMs?: number | null; signal?: AbortSignal; env?: NodeJS.ProcessEnv } = {},
) {
  const temp = await createTempDir('histforge-task-');
  const output: Array<[string, string]> = [];
  try {
    const result = await runTask(
      {
        shell: SHELL,
        command,
        cwd: temp.path,
        env: { ...process.env, ...extra.env },
        timeoutMs: extra.timeoutMs ?? null,
        signal: extra.signal,
        onOutput: (stream, text) => output.push([stream, text]),
      },
      killer,
    );
    return { result, output };
  } finally {
    await temp.cleanup();
  }
}

describe('shellInvocation（シェルの起動方法）', () => {
  it.each([
    ['cmd', 'win32', 'cmd.exe', ['/d', '/s', '/c', '"echo 1"'], true],
    [
      'powershell',
      'win32',
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', 'echo 1'],
      false,
    ],
    [
      'powershell',
      'linux',
      'pwsh',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', 'echo 1'],
      false,
    ],
    ['bash', 'linux', 'bash', ['-c', 'echo 1'], false],
    ['sh', 'linux', 'sh', ['-c', 'echo 1'], false],
  ] as const)('%s（%s）', (shell, platform, file, args, verbatim) => {
    expect(shellInvocation(shell, 'echo 1', platform)).toEqual({ file, args, verbatim });
  });
});

describe('runTask（検証タスクの実行）', () => {
  it('終了コードと標準出力・標準エラー出力を行単位で返し、環境変数を渡す', async () => {
    const script = `${NODE} -e "console.log(process.env.HISTFORGE_X); console.error('e1'); process.exit(3)"`;
    const { result, output } = await run(script, { env: { HISTFORGE_X: 'value' } });
    expect(result).toMatchObject({ exitCode: 3, timedOut: false, killedByUser: false, spawnError: null });
    expect(output).toContainEqual(['stdout', 'value\n']);
    expect(output).toContainEqual(['stderr', 'e1\n']);
  });

  it('改行で終わらない最後の出力も通知する', async () => {
    const { output } = await run(`${NODE} -e "process.stdout.write('tail')"`);
    expect(output).toEqual([['stdout', 'tail']]);
  });

  it('タイムアウトした場合はプロセスツリーを終了させる', async () => {
    const { result } = await run(HANG, { timeoutMs: 300 });
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).not.toBe(0);
  }, 20_000);

  it('ユーザーの中断でプロセスツリーを終了させる', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 300);
    const { result } = await run(HANG, { signal: controller.signal });
    expect(result.killedByUser).toBe(true);
  }, 20_000);

  it('中断済みの指定では起動直後に終了させる', async () => {
    const controller = new AbortController();
    controller.abort();
    const { result } = await run(HANG, { signal: controller.signal });
    expect(result.killedByUser).toBe(true);
  }, 20_000);

  it('シェルを起動できない場合は理由を返す', async () => {
    const temp = await createTempDir('histforge-task-');
    try {
      const result = await runTask(
        {
          shell: 'histforge-missing-shell' as ShellKind,
          command: 'x',
          cwd: temp.path,
          env: process.env,
          timeoutMs: null,
          onOutput: () => undefined,
        },
        killer,
        'linux',
      );
      expect(result.spawnError).not.toBeNull();
    } finally {
      await temp.cleanup();
    }
  });
});
