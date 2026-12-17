import type { SessionState, SessionView } from '@shared/types';
import type { SessionViewListener } from '../services/app-controller';
import { FINISHED_STATES, PAUSED_STATES } from './session-summary';

/** replay_wait の待ち条件。 */
export type WaitUntil = 'paused' | 'finished' | 'any_change';

/** 待機の入力。 */
export interface WaitOptions {
  until: WaitUntil;
  timeoutMs: number;
  /** 呼び出しの中断。 */
  signal: AbortSignal;
  /** 現在のワークスペース（null は閉じている）。 */
  current: SessionView | null;
  /** セッションの変化の購読。 */
  subscribe: (listener: SessionViewListener) => () => void;
  /** 進捗（確定数・総数）が進んだときに呼ぶ。 */
  onProgress?: (confirmed: number, total: number, state: SessionState) => void;
}

/**
 * 1. 処理名: 待ち条件の判定
 * 2. 処理概要: 状態が待ち条件に達しているかを返す。paused は一時停止に加え、リプレイが終わった状態も達したとみなす。
 * 3. 実装理由: 一時停止を待っている間にリプレイが最後まで進んだ場合に、タイムアウトまで待ち続けないため。
 * @param until 待ち条件
 * @param state 状態
 * @returns 達していれば true
 */
export function hasReached(until: Exclude<WaitUntil, 'any_change'>, state: SessionState): boolean {
  if (FINISHED_STATES.includes(state)) return true;
  return until === 'paused' && PAUSED_STATES.includes(state);
}

/**
 * 1. 処理名: 進捗の取り出し
 * 2. 処理概要: ワークスペースの確定数・総数を返す（リプレイ前は null）。
 * 3. 実装理由: 進捗の変化を判定し、進捗通知に使うため。
 * @param view ワークスペース
 * @returns 確定数・総数
 */
function progressOf(view: SessionView | null): { confirmed: number; total: number } | null {
  const replay = view?.session.replay;
  return replay ? { confirmed: replay.confirmedCount, total: replay.totalCommits } : null;
}

/**
 * 1. 処理名: 変化の判定
 * 2. 処理概要: 状態・確定数・開閉のいずれかが変わったかを返す。
 * 3. 実装理由: any_change で、ログの追記など状態・進捗に関係しない保存では戻らないようにするため。
 * @param before 前のワークスペース
 * @param after 後のワークスペース
 * @returns 変わっていれば true
 */
function hasChanged(before: SessionView | null, after: SessionView | null): boolean {
  if ((before === null) !== (after === null)) return true;
  return (
    before?.session.state !== after?.session.state || progressOf(before)?.confirmed !== progressOf(after)?.confirmed
  );
}

/**
 * 1. 処理名: セッションの待機
 * 2. 処理概要: 待ち条件に達する・タイムアウト・中断のいずれかまで待つ。待っている間は確定数が進むたびに進捗を通知する。
 * 3. 実装理由: 開始してすぐ戻る長時間処理の進み具合を、ポーリングを繰り返さずに待てるようにするため（docs/specs/mcp-interface.md 4.5・5.2）。
 * @param options 待機の入力
 * @returns 条件に達したら true、タイムアウト・中断・ワークスペースを閉じた場合は false
 */
export function waitForSession(options: WaitOptions): Promise<boolean> {
  const { until, current } = options;
  if (until !== 'any_change' && current && hasReached(until, current.session.state)) return Promise.resolve(true);
  if (options.signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    let previous = current;
    let lastConfirmed = progressOf(current)?.confirmed ?? -1;
    const finish = (reached: boolean): void => {
      clearTimeout(timer);
      unsubscribe();
      options.signal.removeEventListener('abort', onAbort);
      resolve(reached);
    };
    const onAbort = (): void => finish(false);
    const unsubscribe = options.subscribe((view) => {
      const progress = progressOf(view);
      if (view && progress && progress.confirmed > lastConfirmed) {
        lastConfirmed = progress.confirmed;
        options.onProgress?.(progress.confirmed, progress.total, view.session.state);
      }
      const changed = hasChanged(previous, view);
      previous = view;
      if (until === 'any_change') {
        if (changed) finish(true);
      } else if (!view) finish(false);
      else if (hasReached(until, view.session.state)) finish(true);
    });
    const timer = setTimeout(() => finish(false), options.timeoutMs);
    options.signal.addEventListener('abort', onAbort);
  });
}
