<script setup lang="ts">
import type { IntegrationSource } from '@shared/types/integration';
import { ref } from 'vue';
import { call, errorMessage } from '../../api';

const emit = defineEmits<{ added: [source: IntegrationSource] }>();
const path = ref('');
const busy = ref(false);
const error = ref('');

/**
 * 1. 処理名: リポジトリフォルダの選択
 * 2. 処理概要: フォルダ選択の結果を入力欄に表示する。
 * 3. 実装理由: 選択した場所を利用者が確認してから登録できるようにするため。
 * @returns 選択処理の完了
 */
async function browse(): Promise<void> {
  try {
    const selected = await call('dialog:selectDirectory', '追加するリポジトリを選択');
    if (selected !== null) path.value = selected;
  } catch (cause) {
    error.value = errorMessage(cause);
  }
}

/**
 * 1. 処理名: 編集元の登録
 * 2. 処理概要: 選択したリポジトリを登録して新しいタブを開く。
 * 3. 実装理由: 履歴の登録と統合する範囲の指定を別の操作にするため。
 * @returns 登録処理の完了
 */
async function add(): Promise<void> {
  if (!path.value || busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    emit('added', await call('plan:addIntegrationSource', path.value));
  } catch (cause) {
    error.value = errorMessage(cause);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <form
    class="source-picker"
    @submit.prevent="add"
  >
    <h2>リポジトリを追加</h2>
    <label>
      ローカルリポジトリ
      <input
        v-model.trim="path"
        :disabled="busy"
        spellcheck="false"
      >
    </label>
    <div class="source-actions">
      <button
        type="button"
        class="btn-secondary"
        data-testid="integration-browse"
        :disabled="busy"
        @click="browse"
      >
        フォルダを選択
      </button>
      <button
        type="submit"
        class="btn-primary"
        data-testid="integration-add"
        :disabled="busy || !path"
      >
        追加
      </button>
    </div>
    <p
      v-if="busy"
      role="status"
    >
      編集元を取り込み中…
    </p>
    <p
      v-if="error"
      role="alert"
    >
      {{ error }}
    </p>
  </form>
</template>

<style scoped>
.source-picker {
  display: grid;
  gap: 0.8rem;
  padding: 1rem;
}
.source-picker label {
  display: grid;
  gap: 0.25rem;
}
.source-picker input {
  min-width: 0;
}
.source-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
}
</style>
