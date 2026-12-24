import { execFileSync } from 'node:child_process';
import type { ShellKind } from '@shared/types';
import { describe, expect, it } from 'vitest';
import { createProcessTreeKiller } from '../../src/main/infra/process-tree-killer';
import { runTask, shellInvocation } from '../../src/main/infra/task-runner';
import { createTempDir } from '../helpers/temp-dir';

const killer = createProcessTreeKiller();
const SHELL: ShellKind = process.platform === 'win32' ? 'cmd' : 'sh';
const NODE = `"${process.execPath}"`;
const HANG = `${NODE} -e "setInterval(() => {}, 1000)"`;

/** PowerShell を対話なし・プロファイルなしで起動する引数。 */
const POWERSHELL_BATCH_ARGS = ['-NoProfile', '-NonInteractive'] as const;

/** コマンド行に印を含む node プロセスの PID を返す（このテストが起動したものだけを見分けるため）。 */
function markedPids(marker: string): number[] {
  const out =
    process.platform === 'win32'
      ? execFileSync(
          'powershell.exe',
          [
            ...POWERSHELL_BATCH_ARGS,
            '-Command',
            `Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*${marker}*' } | ForEach-Object { $_.ProcessId }`,
          ],
          { encoding: 'utf8' },
        )
      : execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' })
          .split('\n')
          .filter((line) => line.includes(marker))
          .map((line) => line.trim().split(/\s+/)[0])
          .join('\n');
  return out
    .split(/\r?\n/)
    .map((line) => Number(line.trim()))
    .filter((pid) => Number.isInteger(pid) && pid > 0);
}

/** 印を含むプロセスの数。 */
const countMarked = (marker: string): number => markedPids(marker).length;

/** 印を含むプロセスを終了させる（テストが失敗した場合の後片付け）。 */
function killMarked(marker: string): void {
  for (const pid of markedPids(marker)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // 既に終了している
    }
  }
}

/** 条件が満たされるまで待つ（タイムアウトで false）。 */
async function waitUntil(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return predicate();
}

/** タスクを実行し、出力を集める。 */
async function run(
  command: string,
  extra: { timeoutMs?: number | null; signal?: AbortSignal; env?: NodeJS.ProcessEnv; closeGraceMs?: number } = {},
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
        closeGraceMs: extra.closeGraceMs,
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
      [...POWERSHELL_BATCH_ARGS, '-ExecutionPolicy', 'Bypass', '-Command', 'echo 1'],
      false,
    ],
    [
      'powershell',
      'linux',
      'pwsh',
      [...POWERSHELL_BATCH_ARGS, '-ExecutionPolicy', 'Bypass', '-Command', 'echo 1'],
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

  it('断片をまたぐ行は、最後の改行までをまとめて通知し、残りを次の断片とつなぐ', async () => {
    const script = `${NODE} -e "process.stdout.write('a\\nb'); setTimeout(() => process.stdout.write('c\\nd\\n'), 300)"`;
    const { output } = await run(script);
    expect(output).toEqual([
      ['stdout', 'a\n'],
      ['stdout', 'bc\nd\n'],
    ]);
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

  it('中断が孫プロセスの起動と重なっても、結果を返し孫プロセスを残さない', async () => {
    const marker = `histforge-abort-race-${process.pid}-${Date.now()}`;
    const delays = [0, 5, 10, 20, 30, 50, 75, 100];
    try {
      const results = await Promise.all(
        delays.map(async (delay) => {
          const controller = new AbortController();
          setTimeout(() => controller.abort(), delay);
          return (await run(`${HANG} ${marker}`, { signal: controller.signal, closeGraceMs: 500 })).result;
        }),
      );
      expect(results.every((result) => result.killedByUser)).toBe(true);
      expect(await waitUntil(() => countMarked(marker) === 0, 10_000)).toBe(true);
    } finally {
      killMarked(marker);
    }
  }, 60_000);

  it.runIf(process.platform === 'win32')(
    'シェルの終了後も出力を掴む孫プロセスが残る場合は、それを終了させて結果を返す',
    async () => {
      const marker = `histforge-orphan-${process.pid}-${Date.now()}`;
      try {
        const { result } = await run(`start "" /b ${HANG} ${marker}`, { closeGraceMs: 500 });
        expect(result).toMatchObject({ exitCode: 0, timedOut: false, killedByUser: false, spawnError: null });
        expect(await waitUntil(() => countMarked(marker) === 0, 10_000)).toBe(true);
      } finally {
        killMarked(marker);
      }
    },
    30_000,
  );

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
