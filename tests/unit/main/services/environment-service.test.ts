import { describe, expect, it, vi } from 'vitest';
import { createEnvironmentService } from '../../../../src/main/services/environment-service';
import { MIN_GIT_VERSION } from '../../../../src/main/domain/git-version';

describe('EnvironmentService', () => {
  it('git プローブの結果を GitEnvironment へ評価して返す', async () => {
    const probe = vi.fn().mockResolvedValue({ kind: 'output', stdout: 'git version 2.50.1.windows.1\n' });
    const service = createEnvironmentService({ probeGitVersion: probe });

    await expect(service.getGitEnvironment()).resolves.toEqual({
      status: 'ok',
      version: { major: 2, minor: 50, patch: 1 },
      raw: 'git version 2.50.1.windows.1',
      required: MIN_GIT_VERSION,
    });
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('呼び出しのたびに再検出する（PATH 変更後の再確認に対応）', async () => {
    const probe = vi
      .fn()
      .mockResolvedValueOnce({ kind: 'not_found' })
      .mockResolvedValueOnce({ kind: 'output', stdout: 'git version 2.40.0' });
    const service = createEnvironmentService({ probeGitVersion: probe });

    await expect(service.getGitEnvironment()).resolves.toMatchObject({ status: 'not_found' });
    await expect(service.getGitEnvironment()).resolves.toMatchObject({ status: 'ok' });
  });
});
