import {
  APP_EVENT_CHANNEL,
  type AppEventMessage,
  type AppEventName,
  type AppEvents,
  type HistforgeApi,
  IPC_CHANNELS,
  type IpcChannel,
  type IpcResult,
} from '@shared/ipc';

/** ipcRenderer.invoke 相当。 */
export type Invoke = (channel: string, ...args: unknown[]) => Promise<unknown>;

/** ipcRenderer.on / removeListener 相当（通知チャネルの購読）。 */
export interface EventSource {
  subscribe(channel: string, listener: (message: unknown) => void): () => void;
}

/** 許可するチャネル。 */
const ALLOWED_CHANNELS: ReadonlySet<string> = new Set(IPC_CHANNELS);

/**
 * 1. 処理名: 通知の判定
 * 2. 処理概要: 受け取った値が指定した名前の通知かを判定する。
 * 3. 実装理由: 購読者へ対象の通知だけを渡すため。
 * @param message 受け取った値
 * @param name 通知名
 * @returns 対象の通知なら true
 */
function isEvent<E extends AppEventName>(message: unknown, name: E): message is AppEventMessage<E> {
  return typeof message === 'object' && message !== null && (message as { name?: unknown }).name === name;
}

/**
 * 1. 処理名: Preload API 構築
 * 2. 処理概要: `window.histforge` として Renderer へ公開する API オブジェクトを組み立てる。
 *    呼び出しは契約にあるチャネルだけを許可し、通知は名前で振り分けて渡す。
 * 3. 実装理由: `ipcRenderer` を直接公開せず許可されたチャネルのみに限定し、単体テストで注入可能にするため。
 * @param invoke IPC チャネル呼び出し関数
 * @param events 通知の購読
 * @returns 凍結された HistforgeApi オブジェクト
 */
export function createHistforgeApi(invoke: Invoke, events: EventSource): HistforgeApi {
  return Object.freeze({
    invoke: (channel: IpcChannel, ...args: unknown[]) => {
      if (!ALLOWED_CHANNELS.has(channel)) return Promise.reject(new Error(`許可されていないチャネルです: ${channel}`));
      return invoke(channel, ...args) as Promise<IpcResult<never>>;
    },
    on: <E extends AppEventName>(name: E, listener: (payload: AppEvents[E]) => void) =>
      events.subscribe(APP_EVENT_CHANNEL, (message) => {
        if (isEvent(message, name)) listener(message.payload);
      }),
  }) as HistforgeApi;
}
