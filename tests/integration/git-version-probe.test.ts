import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { probeGitVersion } from '../../src/main/infra/git-version-probe';
import { createEnvironmentService } from '../../src/main/services/environment-service';
import { createTempDir } from '../helpers/temp-dir';

describe('git バージョン検出（実 git CLI）', () => {
  let temp: Awaited<ReturnType<typeof createTempDir>>;

  beforeAll(async () => {
    temp = await createTempDir();
  });

  afterAll(async () => {
    await temp.cleanup();
  });

  it('PATH 上の git から "git version" を取得できる', async () => {
    const result = await probeGitVersion();
    expect(result.kind).toBe('output');
    expect(result).toMatchObject({ stdout: expect.stringMatching(/^git version \d+\.\d+/) });
  });

  it('この開発環境の git は必須バージョン（2.38 以上）を満たす', async () => {
    const service = createEnvironmentService({ probeGitVersion: () => probeGitVersion() });
    await expect(service.getGitEnvironment()).resolves.toMatchObject({ status: 'ok' });
  });

  it('存在しない実行ファイルを指定すると not_found', async () => {
    const result = await probeGitVersion({ gitExecutable: join(temp.path, 'no-such-git') });
    expect(result).toEqual({ kind: 'not_found' });
  });

  it('git 以外の実行ファイル（出力を解析できない）は error と評価される', async () => {
    const service = createEnvironmentService({
      probeGitVersion: () => probeGitVersion({ gitExecutable: process.execPath }),
    });
    const env = await service.getGitEnvironment();
    expect(env.status).toBe('error');
  });

  it('非ゼロ終了は failed（終了コードと stderr を含む）', async () => {
    // node -e で exit 3 する実行ファイルを git の代わりに起動する
    const result = await probeGitVersion({
      gitExecutable: process.execPath,
      args: ['-e', 'process.stderr.write("bad"); process.exit(3)'],
    });
    expect(result).toMatchObject({ kind: 'failed', message: expect.stringContaining('3') });
    expect(result).toMatchObject({ message: expect.stringContaining('bad') });
  });
});
