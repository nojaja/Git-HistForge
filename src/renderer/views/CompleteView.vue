<script setup lang="ts">
import type { OpenTarget, OpenTool } from '@shared/types';
import { computed, ref } from 'vue';
import { call, errorMessage } from '../api';
import HistoryCompare from '../components/HistoryCompare.vue';
import { shortSha } from '../format';
import { useSessionStore } from '../stores/session';

const session = useSessionStore();
const tab = ref<'summary' | 'history'>('summary');
const openError = ref<string | null>(null);
const copied = ref<string | null>(null);

const result = computed(() => session.view?.session.result ?? null);
const paths = computed(() => session.view?.paths ?? null);
const commands = computed(() => [
  'git log --graph --all --decorate',
  `git remote add origin ${session.view?.session.source.uri ?? '<元URI>'}`,
  'git push --force --all',
  'git push --force --tags',
]);
const counts = computed(() => {
  const value = result.value;
  if (!value) return [];
  return [
    { label: '書き換え前のコミット', value: value.commitsBefore },
    { label: '書き換え後のコミット', value: value.commitsAfter },
    { label: 'ドロップ', value: value.dropped },
    { label: '統合', value: value.squashed },
    { label: '手動修正', value: value.manuallyModified },
    { label: 'マージ→非マージ化', value: value.mergesBecameNonMerge },
    { label: '付け替えたタグ', value: value.tagsRetargeted },
    { label: '検証の実行', value: value.verifyRuns },
    { label: '検証のスキップ', value: value.verifySkipped },
  ];
});

/**
 * 1. 処理名: 外部ツールで開く
 * 2. 処理概要: 出力リポジトリ・ワークスペースを外部エディタ・ファイラーで開く。
 * 3. 実装理由: 最終確認と手動 push を外部ツールで行うため（docs/specs/gui-views.md 2.4）。
 * @param target 開く対象
 * @param tool エディタまたはフォルダ
 * @returns 完了
 */
async function openExternal(target: OpenTarget, tool: OpenTool): Promise<void> {
  openError.value = null;
  try {
    await call('external:open', target, tool);
  } catch (error) {
    openError.value = errorMessage(error);
  }
}

/**
 * 1. 処理名: コマンドのコピー
 * 2. 処理概要: 確認・push 用のコマンドをクリップボードへ書き込む。
 * 3. 実装理由: 手動 push の手順をそのまま貼り付けられるようにするため。
 * @param command コマンド
 * @returns 完了
 */
async function copy(command: string): Promise<void> {
  await navigator.clipboard.writeText(command);
  copied.value = command;
}
</script>

<template>
  <div class="complete">
    <nav class="tabs">
      <button
        type="button"
        :class="{ active: tab === 'summary' }"
        @click="tab = 'summary'"
      >
        完了サマリ
      </button>
      <button
        type="button"
        :class="{ active: tab === 'history' }"
        @click="tab = 'history'"
      >
        履歴比較
      </button>
      <span class="spacer" />
      <button
        type="button"
        @click="session.close()"
      >
        ワークスペースを閉じる
      </button>
    </nav>
    <div
      v-if="tab === 'summary' && result && paths"
      class="summary"
    >
      <section
        class="safety-card"
        data-testid="safety-card"
      >
        <div class="safety-head">
          <div>
            <h3>出力リポジトリ（履歴書き換え完了）</h3>
            <code data-testid="output-path">{{ paths.outputRepo }}</code>
          </div>
          <div class="buttons">
            <button
              type="button"
              class="btn-primary"
              @click="openExternal('outputRepo', 'editor')"
            >
              外部エディタで開く
            </button>
            <button
              type="button"
              class="btn-secondary"
              @click="openExternal('outputRepo', 'folder')"
            >
              フォルダを開く
            </button>
            <button
              type="button"
              class="btn-secondary"
              data-testid="open-terminal"
              @click="openExternal('outputRepo', 'terminal')"
            >
              ターミナルで開く
            </button>
          </div>
        </div>
        <div class="badges">
          <span
            v-if="result.remoteVerifiedEmpty"
            class="badge ok"
            data-testid="remote-badge"
          >remote origin: 未設定（確認済み）</span>
          <span
            v-if="result.purgeVerified"
            class="badge ok"
            data-testid="purge-badge"
          >旧オブジェクト除去: 確認済み</span>
        </div>
      </section>
      <div class="dashboard-row">
        <section class="card">
          <h3>Summary Grid</h3>
          <div
            class="kpi-grid"
            data-testid="summary-grid"
          >
            <div
              v-for="item in counts"
              :key="item.label"
              class="kpi-tile"
            >
              <span class="kpi-label">{{ item.label }}</span>
              <strong class="kpi-value">{{ item.value }}</strong>
            </div>
          </div>
        </section>
        <section
          class="card"
          data-testid="push-guide"
        >
          <h3>確認と push（手動で実行してください）</h3>
          <div
            v-for="(command, index) in commands"
            :key="command"
            class="command-step"
          >
            <span class="step-num">{{ index + 1 }}</span>
            <code>{{ command }}</code>
            <button
              type="button"
              class="btn-secondary"
              @click="copy(command)"
            >
              {{ copied === command ? 'コピーしました' : 'コピー' }}
            </button>
          </div>
        </section>
      </div>
      <section class="card">
        <h3>参照の対応</h3>
        <table>
          <tbody>
            <tr
              v-for="entry in result.refMap"
              :key="entry.ref"
            >
              <th>{{ entry.ref }}</th>
              <td>{{ shortSha(entry.from) }} → {{ entry.to ? shortSha(entry.to) : '削除' }}</td>
            </tr>
          </tbody>
        </table>
        <h3>最初に変更されたコミット</h3>
        <ul>
          <li
            v-for="sha in result.firstChangedCommits"
            :key="sha"
          >
            <code>{{ shortSha(sha) }}</code>
          </li>
        </ul>
      </section>
      <section
        class="warning"
        data-testid="mirror-warning"
      >
        <span>ワークスペース内の <code>.source-mirror/</code> には、削除・置換する前の内容（秘密情報を含む）が残っています。共有・配布するときは、ワークスペースごとではなく出力リポジトリだけを渡してください。</span>
        <button
          type="button"
          class="btn-secondary"
          @click="openExternal('workspace', 'folder')"
        >
          ワークスペースフォルダを開く
        </button>
      </section>
      <p
        v-if="openError"
        class="error"
      >
        {{ openError }}
      </p>
    </div>
    <HistoryCompare
      v-else-if="tab === 'history'"
      class="history"
      source="output"
      right-title="出力リポジトリ"
    />
  </div>
</template>

<style scoped>
.complete {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}
.tabs {
  display: flex;
  gap: 4px;
  padding: 6px 8px;
  border-bottom: 1px solid #d0d7de;
}
.tabs .active {
  font-weight: bold;
}
.spacer {
  flex: 1;
}
.summary {
  overflow: auto;
  padding: 12px 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.safety-card {
  background: #f0fdf4;
  border: 1px solid #86efac;
  border-radius: var(--radius-lg);
  padding: 12px 16px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.safety-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.safety-card h3,
.card h3 {
  margin: 0 0 6px;
  font-size: 14px;
}
.card {
  background: var(--bg-surface);
  border: 1px solid var(--border-default);
  border-radius: var(--radius-lg);
  padding: 12px 16px;
}
.dashboard-row {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}
.kpi-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
}
.kpi-tile {
  background: var(--bg-canvas);
  border: 1px solid var(--border-muted);
  border-radius: var(--radius-md);
  padding: 8px 10px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.kpi-label {
  font-size: 11px;
  color: var(--text-secondary);
}
.kpi-value {
  font-size: 16px;
  color: var(--text-primary);
}
.command-step {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}
.command-step code {
  flex: 1;
  background: var(--bg-subtle);
  padding: 4px 8px;
  border-radius: var(--radius-sm);
  font-size: 12px;
}
.step-num {
  width: 20px;
  height: 20px;
  border-radius: 999px;
  background: var(--accent-soft);
  color: var(--accent-primary);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 11px;
  font-weight: 700;
  flex-shrink: 0;
}
.warning {
  background: var(--warning-bg);
  border: 1px solid #d4a72c;
  border-radius: var(--radius-md);
  padding: 10px 12px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  font-size: 12px;
}
.history {
  flex: 1;
  min-height: 0;
  padding: 8px;
}
.badges,
.buttons {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
.badge.ok {
  background: var(--success-bg);
  color: var(--success-fg);
  padding: 2px 10px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
}
th {
  text-align: left;
  font-weight: normal;
  color: #57606a;
  padding-right: 12px;
}
.command {
  display: flex;
  gap: 8px;
  align-items: center;
}
.error {
  color: #cf222e;
}
</style>
