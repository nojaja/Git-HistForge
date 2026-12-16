import { describe, expect, it, vi } from 'vitest';
import { IPC_CHANNELS } from '@shared/ipc';
import { createHistforgeApi } from '../../../src/preload/api';

describe('createHistforgeApi', () => {
  it('env.getGitEnvironment は対応チャネルを invoke し、結果をそのまま返す', async () => {
    const result = { ok: true, value: { status: 'not_found', required: { major: 2, minor: 38, patch: 0 } } };
    const invoke = vi.fn().mockResolvedValue(result);
    const api = createHistforgeApi(invoke);

    await expect(api.env.getGitEnvironment()).resolves.toBe(result);
    expect(invoke).toHaveBeenCalledWith(IPC_CHANNELS.envGetGitEnvironment);
  });

  it('公開する API は凍結されており改変できない', () => {
    const api = createHistforgeApi(vi.fn());
    expect(Object.isFrozen(api)).toBe(true);
    expect(Object.isFrozen(api.env)).toBe(true);
  });
});
