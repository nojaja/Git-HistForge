<script setup lang="ts">
import { computed } from 'vue';
import { storeToRefs } from 'pinia';
import { formatSemVer } from '@shared/semver';
import { useEnvironmentStore } from '../stores/environment';

const store = useEnvironmentStore();
const { loading, git, error } = storeToRefs(store);

const view = computed<{ status: string; text: string }>(() => {
  if (loading.value) return { status: 'loading', text: 'git を確認しています…' };
  if (error.value) return { status: 'error', text: `環境の確認に失敗しました: ${error.value}` };
  const env = git.value;
  if (!env) return { status: 'unknown', text: 'git: 未確認' };
  const required = formatSemVer(env.required);
  switch (env.status) {
    case 'ok':
      return { status: 'ok', text: `git ${formatSemVer(env.version)}` };
    case 'unsupported':
      return {
        status: 'unsupported',
        text: `git ${formatSemVer(env.version)} は未対応です（${required} 以上が必要です）`,
      };
    case 'not_found':
      return {
        status: 'not_found',
        text: `git が見つかりません。git ${required} 以上をインストールし、PATH に追加してください`,
      };
    case 'error':
      return { status: 'error', text: `git の確認に失敗しました: ${env.message}` };
  }
  return { status: 'unknown', text: 'git: 未確認' };
});
</script>

<template>
  <footer class="status-bar">
    <span
      class="git-status"
      data-testid="git-status"
      :data-status="view.status"
    >{{ view.text }}</span>
  </footer>
</template>

<style scoped>
.status-bar {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 4px 12px;
  font-size: 12px;
  border-top: 1px solid #d0d7de;
  background: #f6f8fa;
  color: #1f2328;
}

.git-status[data-status='ok'] {
  color: #1a7f37;
}

.git-status[data-status='unsupported'],
.git-status[data-status='not_found'],
.git-status[data-status='error'] {
  color: #cf222e;
  font-weight: 600;
}
</style>
