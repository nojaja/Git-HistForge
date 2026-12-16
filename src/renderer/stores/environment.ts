import { computed, ref } from 'vue';
import { defineStore } from 'pinia';
import type { HistforgeApi } from '@shared/ipc';
import type { GitEnvironment } from '@shared/types';

/** 実行環境（git CLI）の検出状態。 */
export const useEnvironmentStore = defineStore('environment', () => {
  const loading = ref(false);
  const git = ref<GitEnvironment | null>(null);
  const error = ref<string | null>(null);

  /** git が対応バージョンで検出できた場合のみ取り込みを開始できる。 */
  const canStartImport = computed(() => git.value?.status === 'ok');

  async function load(api: HistforgeApi = window.histforge): Promise<void> {
    loading.value = true;
    error.value = null;
    try {
      const result = await api.env.getGitEnvironment();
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
