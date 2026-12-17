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
  open(request: OpenHistoryRequest): Promise<void>;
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
  const rows = reactive({ left: new Map<number, HistoryRow>(), right: new Map<number, HistoryRow>() });
  const pending = new Set<string>();

  /**
   * 1. 処理名: ビューを開く
   * 2. 処理概要: 履歴ビューを開き、行のキャッシュを捨てる。
   * 3. 実装理由: レシピ・リプレイの進捗が変わったときに表示を作り直すため。
   * @param request 開く要求
   * @returns 完了
   */
  async function open(request: OpenHistoryRequest): Promise<void> {
    try {
      const next = await call('history:open', clone(request));
      rows.left.clear();
      rows.right.clear();
      pending.clear();
      info.value = next;
      error.value = next.predictionError;
    } catch (caught) {
      error.value = errorMessage(caught);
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
      if (pending.has(key) || rows[side].has(chunk * ROW_CHUNK)) continue;
      pending.add(key);
      tasks.push(
        call('history:rows', { viewId: view.viewId, side, start: chunk * ROW_CHUNK, count: ROW_CHUNK }).then(
          (loaded) => {
            if (info.value?.viewId !== view.viewId) return;
            for (const row of loaded) rows[side].set(row.index, row);
          },
          (caught: unknown) => {
            pending.delete(key);
            error.value = errorMessage(caught);
          },
        ),
      );
    }
    await Promise.all(tasks);
  }

  return { info, error, open, rowAt, ensure };
}
