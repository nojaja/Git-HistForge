import type { HistoryRow, HistorySide, HistoryViewInfo, OpenHistoryRequest } from '@shared/types';
import { reactive, ref } from 'vue';
import { call, errorMessage } from '../api';
import { clone } from '../stores/plan';

/** 1回に取得する行数。 */
export const ROW_CHUNK = 100;

/** 履歴ビューの行データと取得操作。 */
export interface HistoryViewHandle {
  info: { value: HistoryViewInfo | null };
  error: { value: string | null };
  opening: { value: boolean };
  open(request: OpenHistoryRequest): Promise<void>;
  hasRows(side: HistorySide): boolean;
  rowAt(side: HistorySide, index: number): HistoryRow | undefined;
  ensure(side: HistorySide, start: number, count: number): Promise<void>;
}

/**
 * 1. 処理名: 履歴ビューの利用
 * 2. 処理概要: 履歴ビューを開き、表示範囲の行を一定数ずつ取得してキャッシュする。
 * 3. 実装理由: 仮想スクロールで表示範囲＋余裕分の行だけを Main から受け取るため（docs/architecture.md 第8節）。
 * @returns 履歴ビューの操作
 */
export function useHistoryView(): HistoryViewHandle {
  const info = ref<HistoryViewInfo | null>(null);
  const error = ref<string | null>(null);
  const opening = ref(false);
  const rows = reactive({ left: new Map<number, HistoryRow>(), right: new Map<number, HistoryRow>() });
  const pending = new Map<string, Promise<void>>();
  let openRequest = 0;

  /**
   * 1. 処理名: ビューを開く
   * 2. 処理概要: 履歴ビューを開き、行のキャッシュを捨てる。
   * 3. 実装理由: レシピ・リプレイの進捗が変わったときに表示を作り直すため。
   * @param request 開く要求
   * @returns 完了
   */
  async function open(request: OpenHistoryRequest): Promise<void> {
    const requestId = ++openRequest;
    opening.value = true;
    error.value = null;
    try {
      const next = await call('history:open', clone(request));
      if (requestId !== openRequest) return;
      if (request.sourceId !== next.sourceId) {
        info.value = null;
        throw new Error('履歴を要求した編集元を確認できません。アプリを再起動してから開き直してください。');
      }
      error.value = next.predictionError;
      if (
        next.predictionError &&
        info.value?.source === next.source &&
        info.value.mode === next.mode &&
        !info.value.predictionError
      )
        return;
      rows.left.clear();
      rows.right.clear();
      pending.clear();
      info.value = next;
    } catch (caught) {
      if (requestId === openRequest) error.value = errorMessage(caught);
    } finally {
      if (requestId === openRequest) opening.value = false;
    }
  }

  /**
   * 1. 処理名: 行の取得（キャッシュから）
   * 2. 処理概要: 取得済みの行を返す（未取得なら undefined）。
   * 3. 実装理由: 描画時に同期的に行を参照するため。
   * @param side 左右
   * @param index 行番号
   * @returns 行
   */
  function rowAt(side: HistorySide, index: number): HistoryRow | undefined {
    return rows[side].get(index);
  }

  /**
   * 1. 処理名: 範囲の行の取得
   * 2. 処理概要: 範囲を一定数のまとまりに分け、未取得のまとまりだけを取得する。
   * 3. 実装理由: スクロールのたびに同じ行を取り直さないため。
   * @param side 左右
   * @param start 開始行
   * @param count 行数
   * @returns 完了
   */
  async function ensure(side: HistorySide, start: number, count: number): Promise<void> {
    const view = info.value;
    if (!view) return;
    const total = view[side].rowCount;
    const first = Math.max(0, Math.floor(start / ROW_CHUNK));
    const last = Math.floor(Math.min(total - 1, start + count) / ROW_CHUNK);
    const tasks: Promise<void>[] = [];
    for (let chunk = first; chunk <= last; chunk++) {
      const key = `${view.viewId}:${side}:${chunk}`;
      const index = chunk * ROW_CHUNK;
      if (rows[side].has(index)) continue;
      const task =
        pending.get(key) ??
        loadChunk(view.viewId, side, index).finally(() => {
          pending.delete(key);
        });
      pending.set(key, task);
      tasks.push(task);
    }
    await Promise.all(tasks);
  }

  /**
   * 1ページ分の行を取り込み、まだ有効なビューのキャッシュに反映する。
   * @param viewId ビュー ID
   * @param side 左右
   * @param start 先頭行
   * @returns 完了
   */
  async function loadChunk(viewId: number, side: HistorySide, start: number): Promise<void> {
    try {
      const loaded = await call('history:rows', { viewId, side, start, count: ROW_CHUNK });
      if (info.value?.viewId !== viewId) return;
      for (const row of loaded) rows[side].set(row.index, row);
    } catch (caught) {
      if (info.value?.viewId === viewId) error.value = errorMessage(caught);
    }
  }

  return { info, error, opening, open, hasRows: (side) => rows[side].size > 0, rowAt, ensure };
}
