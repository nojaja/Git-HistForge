<script setup lang="ts">
import { ref, watch } from 'vue';
import { usePreferencesStore } from '../stores/preferences';
import McpSettingsSection from './McpSettingsSection.vue';

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ close: [] }>();

const preferences = usePreferencesStore();
const editorCommand = ref('');

watch(
  () => props.open,
  (open) => {
    if (open) editorCommand.value = preferences.tools?.editorCommand ?? '';
  },
  { immediate: true },
);

/**
 * 1. 処理名: 設定の保存
 * 2. 処理概要: 外部エディタのコマンドを保存し、成功したらダイアログを閉じる（空欄は OS の既定に戻す）。
 * 3. 実装理由: 外部エディタを利用者が選べるようにするため（docs/specs/gui-views.md 2.7）。
 * @returns 完了
 */
async function save(): Promise<void> {
  const command = editorCommand.value.trim();
  if (await preferences.saveTools({ editorCommand: command === '' ? null : command })) emit('close');
}
</script>

<template>
  <div
    v-if="open"
    class="backdrop"
  >
    <div
      class="dialog"
      role="dialog"
      aria-label="設定"
    >
      <h2>外部ツール</h2>
      <label>
        外部エディタのコマンド
        <input
          v-model="editorCommand"
          type="text"
          placeholder="例: code {path}"
          data-testid="editor-command"
        >
      </label>
      <p class="hint">
        {path} は開くフォルダに置き換えます（省略時は末尾に付けます）。空欄のときは OS の既定のアプリで開きます。
        差分表示は git の diff.tool（未設定なら merge.tool）を使います。
      </p>
      <McpSettingsSection />
      <p
        v-if="preferences.error"
        class="error"
      >
        {{ preferences.error }}
      </p>
      <div class="actions">
        <button
          type="button"
          @click="emit('close')"
        >
          閉じる
        </button>
        <button
          type="button"
          data-testid="settings-save"
          @click="save"
        >
          保存
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.backdrop {
  position: fixed;
  inset: 0;
  background: rgb(0 0 0 / 30%);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 10;
}
.dialog {
  background: #fff;
  padding: 16px 20px;
  width: 520px;
  border-radius: 6px;
}
label {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.hint {
  font-size: 12px;
  color: #57606a;
}
.error {
  color: #cf222e;
}
.actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
</style>
