<script setup lang="ts">
import { formatSemVer } from '@shared/semver';
import { storeToRefs } from 'pinia';
import { computed } from 'vue';
import { useEnvironmentStore } from '../stores/environment';
import { MCP_ENDPOINT_HOST, useMcpStore } from '../stores/mcp';

const store = useEnvironmentStore();
const { loading, git, error } = storeToRefs(store);
const { status: mcpStatus } = storeToRefs(useMcpStore());

const mcpView = computed<{ status: string; text: string }>(() => {
  const status = mcpStatus.value;
  if (status.state === 'disabled') return { status: 'disabled', text: 'MCP: 無効' };
  if (status.state === 'error') {
    const reason = status.code === 'PORT_IN_USE' ? 'ポートが使用中です' : status.message;
    return { status: 'error', text: `MCP: 待ち受けに失敗しました（${MCP_ENDPOINT_HOST}:${status.port}、${reason}）` };
  }
  const address = `${MCP_ENDPOINT_HOST}:${status.port}`;
  const clients = status.clients > 0 ? ` / 接続中 ${status.clients}` : '';
  return { status: 'listening', text: `MCP: 待ち受け中 ${address}${clients}` };
});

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
    <span
      class="mcp-status"
      data-testid="mcp-status"
      :data-status="mcpView.status"
    >{{ mcpView.text }}</span>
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

.mcp-status {
  margin-left: auto;
  color: #57606a;
}

.mcp-status[data-status='listening'] {
  color: #1a7f37;
}

.mcp-status[data-status='error'],
.git-status[data-status='unsupported'],
.git-status[data-status='not_found'],
.git-status[data-status='error'] {
  color: #cf222e;
  font-weight: 600;
}
</style>
