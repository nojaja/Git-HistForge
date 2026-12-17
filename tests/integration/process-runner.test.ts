import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runProcess } from '../../src/main/infra/process-runner';
import { createTempDir } from '../helpers/temp-dir';

const node = process.execPath;
/** 終了しない子プロセスの引数。 */
const HANG = ['-e', 'setInterval(() => {}, 1000)'];

describe('runProcess（子プロセス実行）', () => {
  let temp: Awaited<ReturnType<typeof createTempDir>>;

  beforeAll(async () => {
    temp = await createTempDir();
  });

  afterAll(async () => {
    await temp.cleanup();
  });

  it('終了コード・標準出力・標準エラーを返す', async () => {
    const result = await runProcess(node, [
      '-e',
      'process.stdout.write("out"); process.stderr.write("err"); process.exit(2)',
    ]);
    expect(result).toMatchObject({ kind: 'exit', exitCode: 2, timedOut: false });
    if (result.kind !== 'exit') throw new Error('unreachable');
    expect(result.stdout.toString()).toBe('out');
    expect(result.stderr.toString()).toBe('err');
  });

  it('標準入力へバイト列を渡せる', async () => {
    const result = await runProcess(node, ['-e', 'process.stdin.pipe(process.stdout)'], {
      input: Buffer.from('piped'),
    });
    expect(result.kind === 'exit' && result.stdout.toString()).toBe('piped');
  });

  it('cwd と追加の環境変数を指定できる', async () => {
    const result = await runProcess(node, ['-e', 'process.stdout.write(process.cwd() + "|" + process.env.HF_TEST)'], {
      cwd: temp.path,
      env: { ...process.env, HF_TEST: 'yes' },
    });
    expect(result.kind === 'exit' && result.stdout.toString()).toMatch(/\|yes$/);
  });

  it('中断シグナルで終了処理を呼び、aborted を返す（開始前に中断済みなら起動直後に終了する）', async () => {
    const controller = new AbortController();
    const killed: number[] = [];
    const running = runProcess(node, HANG, {
      signal: controller.signal,
      onAbort: async (child) => {
        killed.push(child.pid ?? -1);
        child.kill('SIGKILL');
      },
    });
    setTimeout(() => controller.abort(), 200);
    expect(await running).toMatchObject({ kind: 'exit', aborted: true, timedOut: false });
    expect(killed).toHaveLength(1);
    const already = await runProcess(node, HANG, { signal: AbortSignal.abort() });
    expect(already).toMatchObject({ kind: 'exit', aborted: true });
  });

  it('タイムアウトすると強制終了して timedOut を返す', async () => {
    const started = Date.now();
    const result = await runProcess(node, HANG, { timeoutMs: 300 });
    expect(result).toMatchObject({ kind: 'exit', timedOut: true });
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('実行ファイルが存在しない場合は spawn_error（ENOENT）', async () => {
    const result = await runProcess(join(temp.path, 'missing-exe'), []);
    expect(result).toMatchObject({ kind: 'spawn_error', code: 'ENOENT' });
  });
});
