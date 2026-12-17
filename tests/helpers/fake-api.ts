import type {
  AppEventName,
  AppEvents,
  HistforgeApi,
  IpcArgs,
  IpcChannel,
  IpcError,
  IpcResult,
  IpcReturn,
} from '@shared/ipc';

/** チャネルごとの偽の処理（値を返すか、IpcError を投げる）。 */
export type FakeHandlers = { [C in IpcChannel]?: (...args: IpcArgs<C>) => IpcReturn<C> | Promise<IpcReturn<C>> };

/** 偽の処理が失敗を返すための例外。 */
export class FakeIpcFailure extends Error {
  constructor(readonly error: IpcError) {
    super(error.message);
  }
}

/** テスト用の HistforgeApi と、呼び出し記録・通知の送信。 */
export interface FakeApi extends HistforgeApi {
  calls: Array<{ channel: IpcChannel; args: unknown[] }>;
  emit<E extends AppEventName>(name: E, payload: AppEvents[E]): void;
}

/**
 * 偽の処理で応答する HistforgeApi を作る。未定義のチャネルは NOT_IMPLEMENTED を返す。
 * @param handlers チャネルごとの偽の処理
 * @returns テスト用 API
 */
export function createFakeApi(handlers: FakeHandlers = {}): FakeApi {
  const listeners = new Map<AppEventName, Set<(payload: unknown) => void>>();
  const calls: FakeApi['calls'] = [];
  const api: FakeApi = {
    calls,
    async invoke(channel, ...args) {
      calls.push({ channel, args });
      const handler = handlers[channel] as ((...a: unknown[]) => unknown) | undefined;
      if (!handler) return { ok: false, error: { code: 'NOT_IMPLEMENTED', message: channel } };
      try {
        return { ok: true, value: await handler(...args) } as IpcResult<never>;
      } catch (error) {
        if (error instanceof FakeIpcFailure) return { ok: false, error: error.error };
        throw error;
      }
    },
    on(name, listener) {
      const set = listeners.get(name) ?? new Set();
      set.add(listener as (payload: unknown) => void);
      listeners.set(name, set);
      return () => set.delete(listener as (payload: unknown) => void);
    },
    emit(name, payload) {
      for (const listener of listeners.get(name) ?? []) listener(payload);
    },
  };
  return api;
}
