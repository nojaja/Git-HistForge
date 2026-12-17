<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { mcpClientConfig, mcpEndpoint, useMcpStore } from '../stores/mcp';

const store = useMcpStore();
const port = ref('');
const showToken = ref(false);
const copied = ref<string | null>(null);

watch(
  () => store.settings?.port,
  (next) => {
    if (next !== undefined) port.value = String(next);
  },
  { immediate: true },
);

const enabled = computed(() => store.settings?.enabled ?? false);
const token = computed(() => store.settings?.token ?? null);
const maskedToken = computed(() => {
  if (token.value === null) return '（有効にすると生成します）';
  return showToken.value ? token.value : '•'.repeat(token.value.length);
});
const portError = computed(() => store.status.state === 'error' && store.status.code === 'PORT_IN_USE');

/**
 * 1. 処理名: 設定の適用
 * 2. 処理概要: 有効化とポートを保存する。保存すると Main 側で即座に待ち受けをやり直す。
 * 3. 実装理由: 有効にすると即座に待ち受け、無効にすると停止するため（docs/specs/gui-views.md 2.6）。
 * @param nextEnabled 有効にするか
 * @returns 完了
 */
async function apply(nextEnabled: boolean): Promise<void> {
  await store.save({ enabled: nextEnabled, port: Number(port.value) });
}

/**
 * 1. 処理名: 有効化の切り替え
 * 2. 処理概要: チェックボックスの値で有効・無効を保存する。
 * 3. 実装理由: スイッチの操作をそのまま待ち受けの開始・停止に反映するため。
 * @param event 変更イベント
 * @returns 完了
 */
async function toggle(event: Event): Promise<void> {
  await apply((event.target as HTMLInputElement).checked);
}

/**
 * 1. 処理名: クリップボードへのコピー
 * 2. 処理概要: 文字列をクリップボードへ書き込み、コピー済みの表示を短時間出す。
 * 3. 実装理由: トークンや接続設定を MCP クライアントへ貼り付けられるようにするため。
 * @param kind コピーした項目
 * @param text 文字列
 * @returns 完了
 */
async function copy(kind: string, text: string): Promise<void> {
  await navigator.clipboard.writeText(text);
  copied.value = kind;
  setTimeout(() => {
    copied.value = null;
  }, 1500);
}

/**
 * 1. 処理名: トークンの再生成
 * 2. 処理概要: 確認のうえトークンを再生成する（既存の MCP セッションは切断される）。
 * 3. 実装理由: 誤操作で接続中のクライアントを切断しないため（docs/specs/gui-views.md 2.6）。
 * @returns 完了
 */
async function regenerate(): Promise<void> {
  if (!window.confirm('アクセストークンを再生成します。接続中の MCP クライアントは切断されます。よろしいですか？')) return;
  await store.regenerateToken();
}
</script>

<template>
  <section class="mcp-settings">
    <h2>MCP 接続</h2>
    <label class="inline">
      <input
        type="checkbox"
        :checked="enabled"
        data-testid="mcp-enabled"
        @change="toggle"
      >
      MCP サーバーを有効にする
    </label>
    <label>
      ポート
      <span class="row">
        <input
          v-model="port"
          type="number"
          min="1024"
          max="65535"
          data-testid="mcp-port"
        >
        <button
          type="button"
          data-testid="mcp-port-apply"
          @click="apply(enabled)"
        >
          適用
        </button>
      </span>
    </label>
    <p
      v-if="portError"
      class="error"
      data-testid="mcp-port-error"
    >
      ポート {{ port }} は使用中です。別のポートを指定してください。
    </p>
    <div class="field">
      アクセストークン
      <span class="row">
        <code data-testid="mcp-token">{{ maskedToken }}</code>
        <button
          type="button"
          :disabled="token === null"
          @click="showToken = !showToken"
        >
          {{ showToken ? '隠す' : '表示' }}
        </button>
        <button
          type="button"
          :disabled="token === null"
          data-testid="mcp-token-copy"
          @click="token !== null && copy('token', token)"
        >
          {{ copied === 'token' ? 'コピーしました' : 'コピー' }}
        </button>
        <button
          type="button"
          :disabled="token === null"
          data-testid="mcp-token-regenerate"
          @click="regenerate"
        >
          再生成
        </button>
      </span>
    </div>
    <p class="hint">
      エンドポイント: {{ mcpEndpoint(Number(port)) }}（Authorization: Bearer トークン）
    </p>
    <button
      type="button"
      :disabled="token === null"
      data-testid="mcp-config-copy"
      @click="token !== null && copy('config', mcpClientConfig(Number(port), token))"
    >
      {{ copied === 'config' ? 'コピーしました' : '接続設定をコピー' }}
    </button>
    <p
      v-if="store.error"
      class="error"
    >
      {{ store.error }}
    </p>
  </section>
</template>

<style scoped>
.mcp-settings {
  border-top: 1px solid #d0d7de;
  margin-top: 12px;
}
label,
.field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-bottom: 8px;
}
label.inline {
  flex-direction: row;
  align-items: center;
}
.row {
  display: flex;
  align-items: center;
  gap: 6px;
}
code {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
}
.hint {
  font-size: 12px;
  color: #57606a;
}
.error {
  color: #cf222e;
}
</style>
