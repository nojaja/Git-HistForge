import type { HistforgeApi, IpcArgs, IpcChannel, IpcReturn } from '@shared/ipc';

/**
 * 1. 処理名: 画面操作エラー
 * 2. 処理概要: Main から返った失敗（種別・メッセージ・詳細）を表す。
 * 3. 実装理由: 画面側で種別（REVISION_CONFLICT 等）に応じて表示を切り替えるため。
 */
export class UiError extends Error {
  /**
   * 1. 処理名: 画面操作エラーの生成
   * 2. 処理概要: 種別・メッセージ・詳細を保持する。
   * 3. 実装理由: 検証エラーの一覧などを画面へ渡すため。
   * @param code 種別
   * @param message メッセージ
   * @param details 詳細
   */
  constructor(
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'UiError';
  }
}

let current: HistforgeApi | null = null;

/**
 * 1. 処理名: API の差し替え
 * 2. 処理概要: 画面が使う API を設定する（null で window.histforge に戻す）。
 * 3. 実装理由: テストで偽の API を使えるようにするため。
 * @param api 使う API
 */
export function setApi(api: HistforgeApi | null): void {
  current = api;
}

/**
 * 1. 処理名: API の取得
 * 2. 処理概要: 差し替えた API、なければ Preload が公開した API を返す。
 * 3. 実装理由: 各ストアが同じ API を使うため。
 * @returns API
 */
export function useApi(): HistforgeApi {
  return current ?? window.histforge;
}

/**
 * 1. 処理名: Main の呼び出し
 * 2. 処理概要: チャネルを呼び出し、成功なら値を返し、失敗なら UiError を投げる。
 * 3. 実装理由: 呼び出し側で成否の分岐を書かずに済ませるため。
 * @param channel チャネル
 * @param args 引数
 * @returns 戻り値
 */
export async function call<C extends IpcChannel>(channel: C, ...args: IpcArgs<C>): Promise<IpcReturn<C>> {
  const result = await useApi().invoke(channel, ...args);
  if (!result.ok) throw new UiError(result.error.code, result.error.message, result.error.details);
  return result.value;
}

/**
 * 1. 処理名: エラーメッセージの取り出し
 * 2. 処理概要: 例外から表示用のメッセージを取り出す。
 * 3. 実装理由: 例外の種類にかかわらず同じ形で通知するため。
 * @param error 例外
 * @returns メッセージ
 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
