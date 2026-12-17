import type { ExternalToolSettings, HistoryColumn, UiPreferences } from '@shared/types';
import { defineStore } from 'pinia';
import { ref } from 'vue';
import { call, errorMessage } from '../api';

/** 表示設定と外部ツール設定（docs/architecture.md 3.2）。 */
export const usePreferencesStore = defineStore('preferences', () => {
  const ui = ref<UiPreferences | null>(null);
  const tools = ref<ExternalToolSettings>({ editorCommand: null, terminalCommand: null });
  const error = ref<string | null>(null);

  /**
   * 1. 処理名: 設定の読み込み
   * 2. 処理概要: 表示設定と外部ツール設定を読み込む。
   * 3. 実装理由: 列の表示・幅を再起動後も保つため。
   * @returns 完了
   */
  async function load(): Promise<void> {
    try {
      ui.value = await call('settings:getUiPreferences');
      tools.value = await call('settings:getExternalTools');
    } catch (caught) {
      error.value = errorMessage(caught);
    }
  }

  /**
   * 1. 処理名: 表示設定の変更
   * 2. 処理概要: 表示設定を変更して保存する。
   * 3. 実装理由: 列の表示切替・幅変更・比較モードを保持するため。
   * @param change 表示設定を書き換える関数
   * @returns 完了
   */
  async function updateUi(change: (preferences: UiPreferences) => void): Promise<void> {
    if (!ui.value) return;
    const next: UiPreferences = JSON.parse(JSON.stringify(ui.value)) as UiPreferences;
    change(next);
    ui.value = next;
    try {
      ui.value = await call('settings:setUiPreferences', next);
    } catch (caught) {
      error.value = errorMessage(caught);
    }
  }

  /**
   * 1. 処理名: 列幅の変更
   * 2. 処理概要: 列の幅を変更して保存する。
   * 3. 実装理由: 履歴グラフの列幅をドラッグで変えられるようにするため。
   * @param column 列
   * @param width 幅（px）
   * @returns 完了
   */
  function setColumnWidth(column: HistoryColumn, width: number): Promise<void> {
    return updateUi((preferences) => {
      preferences.columnWidths[column] = width;
    });
  }

  /**
   * 1. 処理名: 外部ツール設定の保存
   * 2. 処理概要: エディタコマンドを保存する。
   * 3. 実装理由: 設定ダイアログの変更を保持するため（docs/specs/gui-views.md 2.7）。
   * @param settings 外部ツール設定
   * @returns 成功なら true
   */
  async function saveTools(settings: ExternalToolSettings): Promise<boolean> {
    try {
      tools.value = await call('settings:setExternalTools', settings);
      return true;
    } catch (caught) {
      error.value = errorMessage(caught);
      return false;
    }
  }

  return { ui, tools, error, load, updateUi, setColumnWidth, saveTools };
});
