<script setup lang="ts">
import { inferRepoName } from '@shared/repo-name';
import { storeToRefs } from 'pinia';
import { computed, ref, watch } from 'vue';
import { call } from '../api';
import { STATE_LABELS } from '../format';
import { useEnvironmentStore } from '../stores/environment';
import { usePreferencesStore } from '../stores/preferences';
import { useSessionStore } from '../stores/session';

const session = useSessionStore();
const environment = useEnvironmentStore();
const preferences = usePreferencesStore();
const { recent, importing, importLog, error } = storeToRefs(session);
const sourceUri = ref('');
const parentDir = ref('');
const workspaceName = ref('');
const rebuilding = ref(false);
watch(sourceUri, (next, previous) => {
  if (workspaceName.value === '' || workspaceName.value === inferRepoName(previous)) {
    workspaceName.value = next.trim() ? inferRepoName(next) : '';
  }
});

watch(
  () => preferences.ui?.lastParentDir ?? null,
  (last) => {
    if (last && parentDir.value === '') parentDir.value = last;
  },
  { immediate: true },
);

const workspacePathPreview = computed(() => {
  const base = parentDir.value.trim();
  const name = workspaceName.value.trim();
  if (!base && !name) return '';
  const sep = base.includes('\\') ? '\\' : '/';
  const normalizedBase = base.replace(/[\\/]+$/, '');
  return normalizedBase && name ? `${normalizedBase}${sep}${name}` : normalizedBase || name;
});

const canImport = computed(
  () =>
    environment.canStartImport &&
    !importing.value &&
    !rebuilding.value &&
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
 * 2. 処理概要: 選んだフォルダを取り込み元に設定し。
 * 3. 実装理由: ローカルフォルダを入力し間違えないようにするため。
 * @returns 完了
 */
async function pickSource(): Promise<void> {
  const path = await pick('取り込むリポジトリ');
  if (!path) return;
  sourceUri.value = path;
}

/**
 * 1. 処理名: 保存先の選択
 * 2. 処理概要: ワークスペースを作る親フォルダを選ぶ。
 * 3. 実装理由: 保存先をダイアログで選べるようにするため。
 * @returns 完了
 */
async function pickParent(): Promise<void> {
  const path = await pick('ワークスペースの保存先（親フォルダ）');
  if (!path) return;
  parentDir.value = path;
  await preferences.updateUi((value) => {
    value.lastParentDir = path;
  });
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
    repoDirName: workspaceName.value.trim(),
  });
}

/**
 * 1. 処理名: 完了済みワークスペースの作り直し
 * 2. 処理概要: 出力が置き換わることを確認して計画画面を開く。
 * 3. 実装理由: 保存済みの条件でリプレイをやり直すため。
 * @param path 作り直すワークスペース
 */
async function rebuild(path: string): Promise<void> {
  if (!window.confirm(`${path} の出力リポジトリとリプレイ結果を作り直します。保存済みのレシピと検証設定は引き継がれます。続行しますか？`)) return;
  rebuilding.value = true;
  try {
    await session.open(path, true);
  } finally {
    rebuilding.value = false;
  }
}

/**
 * 1. 処理名: ワークスペースの削除・破棄
 * 2. 処理概要: 確認のうえ、初期化失敗または完了済みのワークスペースを削除する。
 * 3. 実装理由: 不要になったワークスペースフォルダ一式を安全に片付けるため（docs/specs/workspace-and-session.md 3.2）。
 * @param path ワークスペースのパス
 * @param state ワークスペースの状態
 * @returns 完了
 */
async function discard(path: string, state: string): Promise<void> {
  const notice =
    state === 'COMPLETED'
      ? `${path}（出力リポジトリおよび .source-mirror/ を含む）を削除します。必要な成果物を移動・Push 済みか確認のうえ実行してください。`
      : `${path} を削除します。よろしいですか？`;
  if (window.confirm(notice)) await session.discard(path);
}

/**
 * 1. 処理名: 削除可能状態の判定
 * 2. 処理概要: 削除・破棄ボタンを表示してよいワークスペース状態かを返す。
 * 3. 実装理由: 初期化失敗と完了済みのみ削除を許可するため。
 * @param state ワークスペースの状態
 * @returns 削除可能なら true
 */
function canDiscard(state: string): boolean {
  return state === 'INITIALIZING' || state === 'FAILED' || state === 'COMPLETED';
}
</script>

<template>
  <div class="start">
    <section class="panel card">
      <h2>新しいワークスペース</h2>
      <p
        class="callout-info"
        data-testid="non-destructive-notice"
      >
        非破壊設計：元リポジトリは変更されず、出力リポジトリにも <code>origin</code> は設定されません。
      </p>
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
            class="btn-secondary"
            @click="pickSource"
          >フォルダを選択</button>
        </span>
      </label>
      <label>保存先親フォルダ（この配下に作業フォルダを作成します）
        <span class="row">
          <input
            :value="parentDir"
            type="text"
            readonly
            placeholder="例: C:\workspaces"
            data-testid="parent-dir"
          >
          <button
            type="button"
            class="btn-secondary"
            @click="pickParent"
          >選択</button>
        </span>
      </label>
      <label>ワークスペース名（作成フォルダ名 兼 出力リポジトリ名）
        <input
          v-model="workspaceName"
          type="text"
          placeholder="例: my-repo-clean"
          data-testid="workspace-name"
        >
        <span
          v-if="workspacePathPreview"
          class="path-preview"
          data-testid="workspace-path-preview"
        >作成先: <code>{{ workspacePathPreview }}</code></span>
      </label>
      <div class="row">
        <button
          type="button"
          class="btn-primary"
          :disabled="!canImport"
          data-testid="start-import"
          @click="startImport"
        >
          取り込み開始
        </button>
        <button
          v-if="importing"
          type="button"
          class="btn-danger"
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
    <section class="panel card">
      <div class="panel-header">
        <h2>最近のワークスペース</h2>
        <button
          type="button"
          class="btn-secondary"
          :disabled="importing || rebuilding"
          @click="openExisting"
        >
          フォルダを開く
        </button>
      </div>
      <ul class="recent">
        <li
          v-for="item in recent"
          :key="item.path"
          class="recent-card"
          data-testid="recent-item"
        >
          <div class="recent-main">
            <div class="recent-top">
              <button
                type="button"
                class="link"
                :disabled="importing || rebuilding"
                @click="session.open(item.path)"
              >
                {{ item.path }}
              </button>
              <span :class="['badge', item.state]">{{ STATE_LABELS[item.state] }}</span>
            </div>
            <div
              v-if="item.progress"
              class="recent-progress"
            >
              <progress
                :value="item.progress.confirmed"
                :max="item.progress.total || 1"
              />
              <span class="progress">{{ item.progress.confirmed }} / {{ item.progress.total }} commits</span>
            </div>
          </div>
          <div class="recent-actions">
            <button
              type="button"
              class="btn-secondary"
              :disabled="importing || rebuilding"
              @click="session.open(item.path)"
            >
              開く
            </button>
            <button
              v-if="item.state === 'COMPLETED'"
              type="button"
              class="btn-secondary"
              :disabled="importing || rebuilding"
              data-testid="rebuild-workspace"
              @click="rebuild(item.path)"
            >
              作り直す
            </button>
            <button
              v-if="canDiscard(item.state)"
              type="button"
              class="btn-danger"
              :disabled="importing || rebuilding"
              data-testid="discard-workspace"
              @click="discard(item.path, item.state)"
            >
              削除
            </button>
          </div>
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
  max-width: 1200px;
  margin: 0 auto;
}
.card {
  background: var(--bg-surface);
  border: 1px solid var(--border-default);
  border-radius: var(--radius-lg);
  padding: 16px;
}
.panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.panel h2 {
  margin: 0 0 4px;
  font-size: 16px;
}
.panel-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.callout-info {
  margin: 0;
  padding: 8px 10px;
  background: var(--accent-soft);
  border: 1px solid #bfdbfe;
  border-radius: var(--radius-md);
  color: #1e3a8a;
  font-size: 12px;
}
label {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-weight: 500;
}
.path-preview {
  font-size: 11px;
  color: var(--text-secondary);
  font-weight: normal;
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
  background: #0f172a;
  color: #e2e8f0;
  border-radius: var(--radius-md);
  font-size: 12px;
  padding: 8px;
}
.recent {
  list-style: none;
  padding: 0;
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.recent-card {
  display: flex;
  gap: 10px;
  align-items: center;
  justify-content: space-between;
  padding: 10px 12px;
  border: 1px solid var(--border-muted);
  border-radius: var(--radius-md);
  background: var(--bg-canvas);
}
.recent-main {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  flex: 1;
}
.recent-top {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.recent-progress {
  display: flex;
  align-items: center;
  gap: 8px;
}
.recent-progress progress {
  width: 120px;
  height: 8px;
}
.recent-actions {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  flex-shrink: 0;
}
.link {
  background: none;
  border: none;
  padding: 0;
  color: var(--accent-primary);
  cursor: pointer;
  text-align: left;
  font-weight: 600;
  word-break: break-all;
}
.badge {
  font-size: 11px;
  padding: 2px 8px;
  border-radius: 999px;
  background: #ddf4ff;
  font-weight: 600;
}
.badge.FAILED {
  background: var(--danger-bg);
  color: var(--danger-fg);
}
.badge.COMPLETED {
  background: var(--success-bg);
  color: var(--success-fg);
}
.progress {
  font-size: 11px;
  color: var(--text-secondary);
}
.error {
  color: var(--danger-fg);
}
</style>
