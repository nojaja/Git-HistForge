import type { HistforgeApi } from '@shared/ipc';
import type { GitEnvironment } from '@shared/types';
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';

/** 実行環境（git CLI）の検出状態。 */
export const useEnvironmentStore = defineStore('environment', () => {
  const loading = ref(false);
  const git = ref<GitEnvironment | null>(null);
  const error = ref<string | null>(null);

  /** git が対応バージョンで検出できた場合のみ取り込みを開始できる。 */
  const canStartImport = computed(() => git.value?.status === 'ok');

  /**
   * 1. 処理名: 実行環境検出結果の読み込み
   * 2. 処理概要: Preload API 経由で Git CLI の環境検出を実行し、ストアの状態を更新する。
   * 3. 実装理由: 画面マウント時や再チェック時に最新の Git 検出状態を UI へ反映するため。
   * @param api 呼び出し対象の HistforgeApi（既定: window.histforge）
   * @returns 読み込み完了を通知する Promise
   */
  async function load(api: HistforgeApi = window.histforge): Promise<void> {
    loading.value = true;
    error.value = null;
    try {
      const result = await api.invoke('env:getGitEnvironment');
      if (result.ok) {
        git.value = result.value;
      } else {
        git.value = null;
        error.value = result.error.message;
      }
    } catch (err) {
      git.value = null;
      error.value = err instanceof Error ? err.message : String(err);
    } finally {
      loading.value = false;
    }
  }

  return { loading, git, error, canStartImport, load };
});
