import { APP_EVENT_CHANNEL } from '@shared/ipc';
import { describe, expect, it, vi } from 'vitest';
import { createHistforgeApi, type EventSource } from '../../../src/preload/api';

/** 送った通知を購読者へ渡す偽の通知元。 */
function createEventSource(): EventSource & { send(message: unknown): void } {
  const listeners = new Set<(message: unknown) => void>();
  return {
    subscribe(channel, listener) {
      expect(channel).toBe(APP_EVENT_CHANNEL);
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    send(message) {
      for (const listener of listeners) listener(message);
    },
  };
}

describe('createHistforgeApi', () => {
  it('契約にあるチャネルは invoke し、結果をそのまま返す', async () => {
    const result = { ok: true, value: { status: 'not_found', required: { major: 2, minor: 38, patch: 0 } } };
    const invoke = vi.fn().mockResolvedValue(result);
    const api = createHistforgeApi(invoke, createEventSource());

    await expect(api.invoke('env:getGitEnvironment')).resolves.toBe(result);
    await api.invoke('plan:save', {} as never, 3);
    expect(invoke).toHaveBeenNthCalledWith(1, 'env:getGitEnvironment');
    expect(invoke).toHaveBeenNthCalledWith(2, 'plan:save', {}, 3);
  });

  it('契約にないチャネルは invoke せずに拒否する', async () => {
    const invoke = vi.fn();
    const api = createHistforgeApi(invoke, createEventSource());

    const invokeAny = api.invoke as (channel: string) => Promise<unknown>;
    await expect(invokeAny('fs:readFile')).rejects.toThrow('許可されていないチャネルです: fs:readFile');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('通知は名前で振り分け、解除後は届かない', () => {
    const events = createEventSource();
    const api = createHistforgeApi(vi.fn(), events);
    const onLog = vi.fn();
    const onSession = vi.fn();
    const off = api.on('log', onLog);
    api.on('session', onSession);

    events.send({ name: 'log', payload: [] });
    events.send({ name: 'session', payload: null });
    events.send('broken');
    off();
    events.send({ name: 'log', payload: [] });

    expect(onLog).toHaveBeenCalledTimes(1);
    expect(onSession).toHaveBeenCalledWith(null);
  });

  it.each<[string, unknown]>([
    ['null', null],
    ['名前のないオブジェクト', { payload: [] }],
    ['別の名前の通知', { name: 'session', payload: [] }],
    ['名前が一致する関数', Object.defineProperty(() => undefined, 'name', { value: 'log' })],
  ])('通知でない値（%s）は購読者へ渡さない', (_name, message) => {
    const events = createEventSource();
    const onLog = vi.fn();
    createHistforgeApi(vi.fn(), events).on('log', onLog);
    events.send(message);
    expect(onLog).not.toHaveBeenCalled();
  });

  it('公開する API は凍結されており改変できない', () => {
    expect(Object.isFrozen(createHistforgeApi(vi.fn(), createEventSource()))).toBe(true);
  });
});
