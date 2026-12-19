<script setup lang="ts">
import { ref, watch } from 'vue';
import { useEnvironmentStore } from '../stores/environment';
import { usePreferencesStore } from '../stores/preferences';
import McpSettingsSection from './McpSettingsSection.vue';

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ close: [] }>();

const preferences = usePreferencesStore();
const gitExecutable = ref('');
const editorCommand = ref('');
const terminalCommand = ref('');

watch(
  () => props.open,
  (open) => {
    if (!open) return;
    gitExecutable.value = preferences.tools?.gitExecutable ?? '';
    editorCommand.value = preferences.tools?.editorCommand ?? '';
    terminalCommand.value = preferences.tools?.terminalCommand ?? '';
  },
  { immediate: true },
);

/**
 * 1. 処理名: 設定の保存
 * 2. 処理概要: 外部エディタ・ターミナルのコマンドを保存し、成功したらダイアログを閉じる（空欄は OS の既定に戻す）。
 * 3. 実装理由: 外部エディタ・ターミナルを利用者が選べるようにするため（docs/specs/gui-views.md 2.7）。
 * @returns 完了
 */
async function save(): Promise<void> {
  const executable = orDefault(gitExecutable.value);
  const tools = {
    editorCommand: orDefault(editorCommand.value),
    terminalCommand: orDefault(terminalCommand.value),
    ...(executable ? { gitExecutable: executable } : {}),
  };
  if (!(await preferences.saveTools(tools))) return;
  emit('close');
  void useEnvironmentStore().load();
}

const orDefault = (text: string): string | null => (text.trim() === '' ? null : text.trim());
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
        Git 実行ファイル
        <input
          v-model="gitExecutable"
          type="text"
          placeholder="環境変数 PATH 上の git"
          data-testid="git-executable"
        >
      </label>
      <label>
        外部エディタのコマンド
        <input
          v-model="editorCommand"
          type="text"
          placeholder="例: code {path}"
          data-testid="editor-command"
        >
      </label>
      <label>
        ターミナルのコマンド
        <input
          v-model="terminalCommand"
          type="text"
          placeholder="例: wt.exe -d {path}"
          data-testid="terminal-command"
        >
      </label>
      <p class="hint">
        {path} は開くフォルダに置き換えます（省略時は末尾に付けます）。エディタが空欄のときは OS の既定のアプリで開きます。
        ターミナルが空欄のときは、Windows は Windows Terminal（なければ cmd）、Linux は x-terminal-emulator を使います。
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
