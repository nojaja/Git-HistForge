import { IPC_CHANNELS } from '@shared/ipc';
import { describe, expect, it } from 'vitest';

describe('IPC 契約', () => {
  it('チャネル名は重複しない', () => {
    expect(new Set(IPC_CHANNELS).size).toBe(IPC_CHANNELS.length);
  });

  it('チャネル名は "<namespace>:<action>" 形式', () => {
    for (const channel of IPC_CHANNELS) {
      expect(channel).toMatch(/^[a-z]+:[a-zA-Z]+$/);
    }
  });
});
