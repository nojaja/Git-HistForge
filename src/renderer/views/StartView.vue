<script setup lang="ts">
import { storeToRefs } from 'pinia';
import { computed, ref } from 'vue';
import { call } from '../api';
import { STATE_LABELS } from '../format';
import { useEnvironmentStore } from '../stores/environment';
import { useSessionStore } from '../stores/session';

const session = useSessionStore();
const environment = useEnvironmentStore();
const { recent, importing, importLog, error } = storeToRefs(session);
const sourceUri = ref('');
const parentDir = ref('');
const workspaceName = ref('');

const canImport = computed(
  () =>
    environment.canStartImport &&
    !importing.value &&
    sourceUri.value.trim() !== '' &&
    parentDir.value !== '' &&
    workspaceName.value.trim() !== '',
);

/**
 * 1. 処理名: フォルダの選択
 * 2. 処理概要: フォルダ選択ダイアログを開き、選んだパスを返す。
 * 3. 実装理由: ローカルリポジトリ・保存先・既存ワークスペースをダイアログで選べるようにするため。
 * @param title ダイアログの題名
 * @returns 選んだパス（取り消し時は null）
 */
function pick(title: string): Promise<string | null> {
  return call('dialog:selectDirectory', title);
}

/**
 * 1. 処理名: ローカルリポジトリの選択
 * 2. 処理概要: 選んだフォルダを取り込み元に設定し、ワークスペース名が空ならフォルダ名を入れる。
 * 3. 実装理由: ローカルフォルダを入力し間違えないようにするため。
 * @returns 完了
 */
async function pickSource(): Promise<void> {
  const path = await pick('取り込むリポジトリ');
  if (!path) return;
  sourceUri.value = path;
  if (workspaceName.value === '') workspaceName.value = path.split(/[\\/]/).filter(Boolean).pop() ?? '';
}

/**
 * 1. 処理名: 保存先の選択
 * 2. 処理概要: ワークスペースを作る親フォルダを選ぶ。
 * 3. 実装理由: 保存先をダイアログで選べるようにするため。
 * @returns 完了
 */
async function pickParent(): Promise<void> {
  const path = await pick('ワークスペースの保存先');
  if (path) parentDir.value = path;
}

/**
 * 1. 処理名: 既存のワークスペースを開く
 * 2. 処理概要: フォルダを選んでワークスペースとして開く。
 * 3. 実装理由: 最近の一覧にないワークスペースを再開するため。
 * @returns 完了
 */
async function openExisting(): Promise<void> {
  const path = await pick('ワークスペースを開く');
  if (path) await session.open(path);
}

/**
 * 1. 処理名: 取り込み開始
 * 2. 処理概要: 入力内容でワークスペースを作成する。
 * 3. 実装理由: 取り込み元をミラーし、出力リポジトリを用意するため（docs/specs/gui-views.md 2.1）。
 * @returns 完了
 */
async function startImport(): Promise<void> {
  await session.create({
    sourceUri: sourceUri.value.trim(),
    parentDir: parentDir.value,
    workspaceName: workspaceName.value.trim(),
  });
}

/**
 * 1. 処理名: ワークスペースの破棄
 * 2. 処理概要: 確認のうえ、初期化に失敗したワークスペースを削除する。
 * 3. 実装理由: 削除は取り消せないため。
 * @param path ワークスペースのパス
 * @returns 完了
 */
async function discard(path: string): Promise<void> {
  if (window.confirm(`${path} を削除します。よろしいですか？`)) await session.discard(path);
}
</script>

<template>
  <div class="start">
    <section class="panel">
      <h2>新しいワークスペース</h2>
      <label>リポジトリ（HTTPS / SSH / ローカルフォルダ）
        <span class="row">
          <input
            v-model="sourceUri"
            type="text"
            placeholder="https://example.com/repo.git"
            data-testid="source-uri"
          >
          <button
            type="button"
            @click="pickSource"
          >フォルダを選択</button>
        </span>
      </label>
      <label>保存先フォルダ
        <span class="row">
          <input
            :value="parentDir"
            type="text"
            readonly
            data-testid="parent-dir"
          >
          <button
            type="button"
            @click="pickParent"
          >選択</button>
        </span>
      </label>
      <label>ワークスペース名
        <input
          v-model="workspaceName"
          type="text"
          data-testid="workspace-name"
        >
      </label>
      <div class="row">
        <button
          type="button"
          :disabled="!canImport"
          data-testid="start-import"
          @click="startImport"
        >
          取り込み開始
        </button>
        <button
          v-if="importing"
          type="button"
          @click="session.cancelImport()"
        >
          中断
        </button>
      </div>
      <pre
        v-if="importing || importLog.length > 0"
        class="import-log"
        data-testid="import-log"
      >{{ importLog.join('\n') }}</pre>
      <p
        v-if="error"
        class="error"
        data-testid="start-error"
      >
        {{ error }}
      </p>
    </section>
    <section class="panel">
      <h2>最近のワークスペース</h2>
      <button
        type="button"
        @click="openExisting"
      >
        フォルダを開く
      </button>
      <ul class="recent">
        <li
          v-for="item in recent"
          :key="item.path"
          data-testid="recent-item"
        >
          <button
            type="button"
            class="link"
            :disabled="importing"
            @click="session.open(item.path)"
          >
            {{ item.path }}
          </button>
          <span :class="['badge', item.state]">{{ STATE_LABELS[item.state] }}</span>
          <span
            v-if="item.progress"
            class="progress"
          >{{ item.progress.confirmed }} / {{ item.progress.total }} commits</span>
          <button
            v-if="item.state === 'INITIALIZING' || item.state === 'FAILED'"
            type="button"
            @click="discard(item.path)"
          >
            破棄
          </button>
        </li>
      </ul>
    </section>
  </div>
</template>

<style scoped>
.start {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 16px;
  padding: 16px;
}
.panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
label {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.row {
  display: flex;
  gap: 6px;
}
.row input {
  flex: 1;
}
.import-log {
  max-height: 200px;
  overflow: auto;
  background: #f6f8fa;
  font-size: 12px;
  padding: 6px;
}
.recent {
  list-style: none;
  padding: 0;
}
.recent li {
  display: flex;
  gap: 8px;
  align-items: center;
  padding: 4px 0;
}
.link {
  background: none;
  border: none;
  color: #0969da;
  cursor: pointer;
  text-align: left;
}
.badge {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 8px;
  background: #ddf4ff;
}
.badge.FAILED {
  background: #ffebe9;
}
.badge.COMPLETED {
  background: #dafbe1;
}
.progress {
  font-size: 12px;
  color: #57606a;
}
.error {
  color: #cf222e;
}
</style>
