import type { IpcChannel } from '@shared/ipc';
import type { CommitMetadataOverride, ExecutionLogRecord, WorktreeChange } from '@shared/types';
import { defineStore } from 'pinia';
import { ref } from 'vue';
import { call, errorMessage, UiError, useApi } from '../api';

/** ログビューアに保持する件数。 */
export const LOG_LIMIT = 5000;

/** 引数なしでリプレイを操作するチャネル。 */
type ReplayAction = Extract<
  IpcChannel,
  | 'replay:start'
  | 'replay:resume'
  | 'replay:rerun'
  | 'replay:skip'
  | 'replay:recoverHead'
  | 'replay:abort'
  | 'replay:reset'
  | 'replay:finalize'
>;

/** リプレイ・手動介入の操作とログ（docs/specs/gui-views.md 2.3）。 */
export const useReplayStore = defineStore('replay', () => {
  const logs = ref<ExecutionLogRecord[]>([]);
  const changes = ref<WorktreeChange[]>([]);
  const selected = ref<string[]>([]);
  const running = ref<string | null>(null);
  const error = ref<string | null>(null);
  /** 直前の失敗のエラーコード（HEAD_MISMATCH なら HEAD 復旧を案内する）。 */
  const errorCode = ref<string | null>(null);
  let unsubscribe: (() => void) | null = null;

  /**
   * 1. 処理名: 初期化
   * 2. 処理概要: ログの通知を購読し、直近のログを読み込む。
   * 3. 実装理由: ワークスペースを開いた直後から過去のログと新しいログを続けて表示するため。
   * @returns 完了
   */
  async function init(): Promise<void> {
    unsubscribe?.();
    unsubscribe = useApi().on('log', (records) => appendLogs(records));
    try {
      logs.value = await call('log:read', LOG_LIMIT);
    } catch {
      logs.value = [];
    }
  }

  /**
   * 1. 処理名: 購読の解除
   * 2. 処理概要: ログの通知の購読を解除し、表示中の内容を消す。
   * 3. 実装理由: ワークスペースを閉じたときに前のログを残さないため。
   */
  function dispose(): void {
    unsubscribe?.();
    unsubscribe = null;
    logs.value = [];
    changes.value = [];
    selected.value = [];
  }

  /**
   * 1. 処理名: ログの追加
   * 2. 処理概要: 届いたログを末尾に加え、上限件数を超えた古いものを捨てる。
   * 3. 実装理由: 長時間の検証出力でメモリを使い続けないため。
   * @param records 追記されたログ
   */
  function appendLogs(records: readonly ExecutionLogRecord[]): void {
    logs.value = [...logs.value, ...records].slice(-LOG_LIMIT);
  }

  /**
   * 1. 処理名: 操作の実行
   * 2. 処理概要: 実行中の操作名を記録して処理を実行し、失敗したらメッセージを残す。
   * 3. 実装理由: ボタンの二重押しを防ぎ、すべての操作で同じ形でエラーを表示するため。
   * @param name 操作名
   * @param run 処理
   * @returns 成功なら true
   */
  async function perform(name: string, run: () => Promise<unknown>): Promise<boolean> {
    if (running.value) return false;
    running.value = name;
    error.value = null;
    errorCode.value = null;
    try {
      await run();
      return true;
    } catch (caught) {
      error.value = errorMessage(caught);
      errorCode.value = caught instanceof UiError ? caught.code : null;
      return false;
    } finally {
      running.value = null;
    }
  }

  /**
   * 1. 処理名: リプレイ操作
   * 2. 処理概要: 引数のないリプレイ操作（開始・再開・検証のみ再実行・スキップ・HEAD 復旧・中止・再計画・最終化）を実行する。
   * 3. 実装理由: 操作ボタンから同じ手順で呼ぶため。
   * @param action 操作のチャネル
   * @returns 成功なら true
   */
  async function act(action: ReplayAction): Promise<boolean> {
    const ok = await perform(action, () => call(action));
    await refreshChanges();
    return ok;
  }

  /**
   * 1. 処理名: 一時停止の要求
   * 2. 処理概要: 実行中のリプレイに一時停止を求める（実行中の他の操作と並行して呼べる）。
   * 3. 実装理由: リプレイ・検証の実行中に止められるようにするため。
   * @returns 成功なら true
   */
  async function pause(): Promise<boolean> {
    try {
      await call('replay:pause');
      return true;
    } catch (caught) {
      error.value = errorMessage(caught);
      return false;
    }
  }

  /**
   * 1. 処理名: 変更を取り込んでやり直す
   * 2. 処理概要: 選択したファイル（すべて選択時は null）とメタデータ編集でやり直す。
   * 3. 実装理由: 検証失敗時の Amend & Retry（docs/specs/replay-and-intervention.md 3.1）。
   * @param edit メタデータ編集
   * @returns 成功なら true
   */
  async function retry(edit: CommitMetadataOverride | null): Promise<boolean> {
    const all = selected.value.length === changes.value.length;
    const files = all ? null : [...selected.value];
    const ok = await perform('replay:retry', () => call('replay:retry', { files, edit }));
    await refreshChanges();
    return ok;
  }

  /**
   * 1. 処理名: 解消済みとして続行
   * 2. 処理概要: コンフリクトを解消済みとして確定する（force は確認済みの強制続行）。
   * 3. 実装理由: PAUSED_CONFLICT からの続行（docs/specs/replay-and-intervention.md 3.2）。
   * @param force 強制続行
   * @returns 成功なら true
   */
  async function resolve(force: boolean): Promise<boolean> {
    const ok = await perform('replay:resolve', () => call('replay:resolve', force));
    await refreshChanges();
    return ok;
  }

  /**
   * 1. 処理名: 変更ファイル一覧の更新
   * 2. 処理概要: 出力リポジトリ作業ツリーの変更を読み直し、新しく現れたファイルは選択状態にする。
   * 3. 実装理由: 外部エディタでの編集を一覧へ反映するため（docs/specs/gui-views.md 第3節）。
   * @returns 完了
   */
  async function refreshChanges(): Promise<void> {
    try {
      const next = await call('replay:changes');
      const known = new Set(changes.value.map((change) => change.path));
      const kept = selected.value.filter((path) => next.some((change) => change.path === path));
      const added = next.filter((change) => !known.has(change.path)).map((change) => change.path);
      changes.value = next;
      selected.value = [...kept, ...added];
    } catch {
      changes.value = [];
      selected.value = [];
    }
  }

  /**
   * 1. 処理名: ファイル選択の切り替え
   * 2. 処理概要: 再コミットに含めるファイルの選択を切り替える。
   * 3. 実装理由: ビルド副産物を誤って取り込まないよう、利用者が選べるようにするため。
   * @param path ファイル
   */
  function toggle(path: string): void {
    selected.value = selected.value.includes(path)
      ? selected.value.filter((item) => item !== path)
      : [...selected.value, path];
  }

  return {
    logs,
    changes,
    selected,
    running,
    error,
    errorCode,
    init,
    dispose,
    appendLogs,
    act,
    pause,
    retry,
    resolve,
    refreshChanges,
    toggle,
  };
});
