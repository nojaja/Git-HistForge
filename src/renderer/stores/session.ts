import type { CreateWorkspaceRequest, RecentWorkspace, SessionState, SessionView } from '@shared/types';
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { call, errorMessage, useApi } from '../api';

/** 表示する画面（docs/specs/gui-views.md 第1節）。 */
export type Screen = 'start' | 'plan' | 'replay' | 'complete';

/** リプレイ画面で扱う状態。 */
const REPLAY_STATES: ReadonlySet<SessionState> = new Set([
  'REPLAYING',
  'VERIFYING',
  'PAUSED_CONFLICT',
  'PAUSED_VERIFY_FAILED',
  'PAUSED_USER',
  'READY_TO_FINALIZE',
  'FINALIZING',
  'ABORTED',
]);

/** 取り込みの進捗として保持する行数。 */
const IMPORT_LOG_LIMIT = 200;

/**
 * 1. 処理名: 表示する画面の決定
 * 2. 処理概要: 開いているワークスペースの状態から、表示する画面を決める。
 *    初期化に失敗したワークスペースはスタート画面、最終化に失敗したものはリプレイ画面とする。
 * 3. 実装理由: 状態に応じて画面を自動で切り替えるため（中断セッションの再開を含む）。
 * @param view 開いているワークスペース
 * @returns 画面
 */
export function screenFor(view: SessionView | null): Screen {
  if (!view) return 'start';
  const { state, lastError } = view.session;
  if (state === 'PLANNING') return 'plan';
  if (state === 'COMPLETED') return 'complete';
  if (REPLAY_STATES.has(state)) return 'replay';
  if (state === 'FAILED' && lastError?.stage === 'finalizing') return 'replay';
  return 'start';
}

/** 開いているワークスペースと最近のワークスペース。 */
export const useSessionStore = defineStore('session', () => {
  const view = ref<SessionView | null>(null);
  const recent = ref<RecentWorkspace[]>([]);
  const importing = ref(false);
  const importLog = ref<string[]>([]);
  const error = ref<string | null>(null);
  let unsubscribe: (() => void)[] = [];

  const screen = computed(() => screenFor(view.value));
  const state = computed(() => view.value?.session.state ?? null);

  /**
   * 1. 処理名: 初期化
   * 2. 処理概要: セッション変更・取り込み進捗の通知を購読し、開いているワークスペースと最近の一覧を読み込む。
   * 3. 実装理由: 画面の再読み込み後も Main の状態に追従するため。
   * @returns 完了
   */
  async function init(): Promise<void> {
    dispose();
    const api = useApi();
    unsubscribe = [
      api.on('session', (next) => {
        view.value = next;
      }),
      api.on('importProgress', (text) => {
        importLog.value = [...importLog.value, ...text.split(/\r?\n|\r/).filter((line) => line !== '')].slice(
          -IMPORT_LOG_LIMIT,
        );
      }),
    ];
    await guard(async () => {
      view.value = await call('workspace:current');
      recent.value = await call('workspace:listRecent');
    });
  }

  /**
   * 1. 処理名: 購読の解除
   * 2. 処理概要: 通知の購読を解除する。
   * 3. 実装理由: 二重に購読しないため。
   */
  function dispose(): void {
    for (const off of unsubscribe) off();
    unsubscribe = [];
  }

  /**
   * 1. 処理名: 失敗の記録
   * 2. 処理概要: 処理を実行し、失敗したらメッセージを error に残す。
   * 3. 実装理由: 画面の各操作で同じ形でエラーを表示するため。
   * @param run 処理
   * @returns 成功なら true
   */
  async function guard(run: () => Promise<void>): Promise<boolean> {
    error.value = null;
    try {
      await run();
      return true;
    } catch (caught) {
      error.value = errorMessage(caught);
      return false;
    }
  }

  /**
   * 1. 処理名: 最近の一覧の更新
   * 2. 処理概要: 最近のワークスペースを読み直す（直前の操作の失敗メッセージは残す）。
   * 3. 実装理由: 作成・破棄の後に一覧を最新にするため。
   * @returns 完了
   */
  async function refreshRecent(): Promise<void> {
    // 直前の操作の失敗メッセージを消さないよう、guard を使わずに読み込む
    try {
      recent.value = await call('workspace:listRecent');
    } catch (caught) {
      error.value = errorMessage(caught);
    }
  }

  /**
   * 1. 処理名: ワークスペースの作成
   * 2. 処理概要: 取り込みを実行し、完了したら開いた状態にする。
   * 3. 実装理由: 取り込み中の表示と進捗ログを管理するため。
   * @param request 作成の要求
   * @returns 成功なら true
   */
  async function create(request: CreateWorkspaceRequest): Promise<boolean> {
    importing.value = true;
    importLog.value = [];
    try {
      return await guard(async () => {
        view.value = await call('workspace:create', request);
      });
    } finally {
      importing.value = false;
      await refreshRecent();
    }
  }

  /**
   * 1. 処理名: 取り込みの中断
   * 2. 処理概要: 実行中の取り込みに中断を伝える。
   * 3. 実装理由: 時間のかかる取り込みを止められるようにするため。
   * @returns 完了
   */
  async function cancelImport(): Promise<void> {
    await guard(() => call('workspace:cancelImport'));
  }

  /**
   * 1. 処理名: ワークスペースを開く
   * 2. 処理概要: 指定したワークスペースを開く。
   * 3. 実装理由: 最近の一覧・フォルダ選択から再開するため。
   * @param path ワークスペースのパス
   * @param rebuild 完了済みワークスペースを計画から作り直す場合は true
   * @returns 成功なら true
   */
  async function open(path: string, rebuild = false): Promise<boolean> {
    const ok = await guard(async () => {
      view.value = await call(rebuild ? 'workspace:rebuild' : 'workspace:open', path);
    });
    await refreshRecent();
    return ok;
  }

  /**
   * 1. 処理名: ワークスペースを閉じる
   * 2. 処理概要: 開いているワークスペースを閉じてスタート画面へ戻る。
   * 3. 実装理由: 別のワークスペースを選べるようにするため。
   * @returns 完了
   */
  async function close(): Promise<void> {
    await guard(async () => {
      await call('workspace:close');
      view.value = null;
    });
    await refreshRecent();
  }

  /**
   * 1. 処理名: 不完全なワークスペースの破棄
   * 2. 処理概要: 初期化に失敗したワークスペースを削除する。
   * 3. 実装理由: 取り込み失敗で残ったフォルダを片付けるため。
   * @param path ワークスペースのパス
   * @returns 完了
   */
  async function discard(path: string): Promise<void> {
    await guard(async () => {
      await call('workspace:discard', path);
      if (view.value?.paths.root === path) view.value = null;
    });
    await refreshRecent();
  }

  return {
    view,
    recent,
    importing,
    importLog,
    error,
    screen,
    state,
    init,
    dispose,
    refreshRecent,
    create,
    cancelImport,
    open,
    close,
    discard,
  };
});
