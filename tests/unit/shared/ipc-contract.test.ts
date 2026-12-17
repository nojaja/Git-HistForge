import { IPC_CHANNELS } from '@shared/ipc';
import { describe, expect, it } from 'vitest';

describe('IPC 契約', () => {
  const channels = Object.values(IPC_CHANNELS);

  it('チャネル名は重複しない', () => {
    expect(new Set(channels).size).toBe(channels.length);
  });

  it('チャネル名は "<namespace>:<action>" 形式', () => {
    for (const channel of channels) {
      expect(channel).toMatch(/^[a-z]+:[a-zA-Z]+$/);
    }
  });
});
