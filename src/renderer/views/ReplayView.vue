<script setup lang="ts">
import type { HistoryRow } from '@shared/types';
import { storeToRefs } from 'pinia';
import { computed, onMounted, ref } from 'vue';
import HistoryCompare from '../components/HistoryCompare.vue';
import InterventionPanel from '../components/InterventionPanel.vue';
import LogViewer from '../components/LogViewer.vue';
import SplitHandle from '../components/SplitHandle.vue';
import { STATE_LABELS, shortSha } from '../format';
import { useReplayStore } from '../stores/replay';
import { useSessionStore } from '../stores/session';

const DEFAULT_TIMELINE_RATIO = 0.6;
const MIN_TIMELINE_RATIO = 0.3;
const MAX_TIMELINE_RATIO = 0.8;
const panes = ref<HTMLElement | null>(null);
const timelineRatio = ref(DEFAULT_TIMELINE_RATIO);
let widthOrigin = DEFAULT_TIMELINE_RATIO;

/**
 * 履歴とターミナル・手動介入の境界を左右に移動する。
 * @param delta 移動量（px）
 * @param origin 移動開始位置の比率
 */
function resizeTimeline(delta: number, origin = timelineRatio.value): void {
  const width = panes.value?.clientWidth ?? 0;
  if (width <= 0) return;
  timelineRatio.value = Math.min(MAX_TIMELINE_RATIO, Math.max(MIN_TIMELINE_RATIO, origin + delta / width));
}

/** 一時停止の要求を受け付ける状態。 */
const PAUSABLE = new Set(['REPLAYING', 'VERIFYING']);
/** 中止できる状態。 */
const ABORTABLE = new Set(['PAUSED_CONFLICT', 'PAUSED_VERIFY_FAILED', 'PAUSED_USER', 'READY_TO_FINALIZE']);
/** 一時停止中の行に表示する状態。 */
const PAUSED_LABELS: Readonly<Record<string, string>> = {
  PAUSED_CONFLICT: 'コンフリクト停止',
  PAUSED_VERIFY_FAILED: '失敗停止',
  PAUSED_USER: '一時停止',
};

const session = useSessionStore();
const replay = useReplayStore();
const { logs, changes, running, error } = storeToRefs(replay);

const sessionFile = computed(() => session.view?.session ?? null);
const state = computed(() => sessionFile.value?.state ?? 'PLANNING');
const progress = computed(() => sessionFile.value?.replay ?? null);
const current = computed(() => progress.value?.current ?? null);
const percent = computed(() => {
  const value = progress.value;
  return value && value.totalCommits > 0 ? Math.round((value.confirmedCount / value.totalCommits) * 100) : 0;
});
const finalizeFailed = computed(() => state.value === 'FAILED' && sessionFile.value?.lastError?.stage === 'finalizing');
const reloadKey = computed(() => `${state.value}:${progress.value?.confirmedCount ?? 0}:${current.value?.phase ?? ''}`);
const currentMessage = computed(
  () => sessionFile.value?.recipe.commitEdits[current.value?.origSha ?? '']?.message ?? null,
);

onMounted(() => void replay.refreshChanges());

/**
 * 1. 処理名: 処理ステータスの表示
 * 2. 処理概要: 編集後グラフの行に表示する処理ステータスを返す。
 * 3. 実装理由: 各行の処理状況（待機・実行中・成功・ドロップ・停止・手動修正）を示すため（docs/specs/gui-views.md 2.3）。
 * @param row 編集後の行
 * @returns 表示文字列
 */
function rowStatus(row: HistoryRow): string {
  if (row.origSha !== null && row.origSha === current.value?.origSha) {
    const paused = PAUSED_LABELS[state.value];
    if (!paused) return '実行中';
    return changes.value.length > 0 ? `${paused}・手動修正中（${changes.value.length} ファイル）` : paused;
  }
  if (row.placeholder === 'pending') return '待機';
  if (row.placeholder === 'dropped') return 'ドロップ';
  if (row.badges.includes('manual')) return '手動修正済み';
  return row.placeholder === 'squashed' ? '統合' : '成功';
}

/**
 * 1. 処理名: 最終化
 * 2. 処理概要: 確認のうえ旧オブジェクトを除去して最終化する。
 * 3. 実装理由: 最終化は取り消せないため（docs/specs/gui-views.md 2.3）。
 * @returns 完了
 */
async function finalize(): Promise<void> {
  if (window.confirm('出力リポジトリから旧オブジェクトを除去します（.source-mirror/ と元リポジトリは保持されます）。この操作は取り消せません')) {
    await replay.act('replay:finalize');
  }
}

/**
 * 1. 処理名: 中止
 * 2. 処理概要: 確認のうえリプレイを中止する。
 * 3. 実装理由: 確定済みの結果を破棄して再計画に戻るため。
 * @returns 完了
 */
async function abort(): Promise<void> {
  if (window.confirm('リプレイを中止します。よろしいですか？')) await replay.act('replay:abort');
}

/**
 * 1. 処理名: 再計画へ戻る
 * 2. 処理概要: 確認のうえ出力リポジトリをリセットし、計画画面へ戻る。
 * 3. 実装理由: 中止後にレシピを見直して再実行するため。
 * @returns 完了
 */
async function resetToPlanning(): Promise<void> {
  if (!window.confirm('出力リポジトリと実行結果を破棄して計画に戻ります。よろしいですか？')) return;
  if (ABORTABLE.has(state.value) && !(await replay.act('replay:abort'))) return;
  await replay.act('replay:reset');
}
</script>

<template>
  <div
    v-if="sessionFile"
    class="replay"
  >
    <header class="progress-header">
      <span
        class="badge"
        data-testid="replay-state"
      >{{ STATE_LABELS[state] }}</span>
      <progress
        :value="progress?.confirmedCount ?? 0"
        :max="progress?.totalCommits || 1"
      />
      <span data-testid="replay-progress">{{ progress?.confirmedCount ?? 0 }} / {{ progress?.totalCommits ?? 0 }}（{{ percent }}%）</span>
      <span
        v-if="current"
        class="current"
      >{{ shortSha(current.origSha) }}（{{ current.replayIndex + 1 }} 番目）</span>
      <span class="spacer" />
      <button
        v-if="PAUSABLE.has(state)"
        type="button"
        data-testid="pause"
        @click="replay.pause()"
      >
        一時停止
      </button>
      <button
        v-if="ABORTABLE.has(state) || finalizeFailed"
        type="button"
        :disabled="running !== null"
        data-testid="abort"
        @click="abort"
      >
        中止
      </button>
      <button
        v-if="state === 'READY_TO_FINALIZE' || finalizeFailed"
        type="button"
        :disabled="running !== null"
        data-testid="finalize"
        @click="finalize"
      >
        最終化
      </button>
      <button
        v-if="state === 'ABORTED' || ABORTABLE.has(state)"
        type="button"
        :disabled="running !== null"
        data-testid="reset"
        @click="resetToPlanning"
      >
        作り直す
      </button>
    </header>
    <p
      v-if="sessionFile.lastError"
      class="error"
    >
      {{ sessionFile.lastError.message }}
    </p>
    <p
      v-if="error"
      class="error"
    >
      {{ error }}
    </p>
    <div
      ref="panes"
      class="panes"
      :style="{ gridTemplateColumns: `minmax(0, ${timelineRatio}fr) auto minmax(0, ${1 - timelineRatio}fr)` }"
    >
      <HistoryCompare
        class="timeline"
        source="replay"
        :reload-key="reloadKey"
        :current-sha="current?.origSha ?? null"
        right-title="編集後"
        right-extra-header="状態"
        :right-extra="rowStatus"
      />
      <SplitHandle
        orientation="vertical"
        label="履歴とターミナル・手動介入の幅を調整"
        :value="timelineRatio * 100"
        :min="MIN_TIMELINE_RATIO * 100"
        :max="MAX_TIMELINE_RATIO * 100"
        @resize="resizeTimeline"
        @drag-start="widthOrigin = timelineRatio"
        @drag="(delta) => resizeTimeline(delta, widthOrigin)"
        @reset="timelineRatio = DEFAULT_TIMELINE_RATIO"
      />
      <div class="side">
        <LogViewer
          class="log"
          :records="logs"
        />
        <InterventionPanel
          :state="state"
          :pause="progress?.pause ?? null"
          :current-message="currentMessage"
        />
      </div>
    </div>
  </div>
</template>

<style scoped>
.replay {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}
.progress-header {
  display: flex;
  gap: 10px;
  align-items: center;
  padding: 8px;
  border-bottom: 1px solid #d0d7de;
}
.badge {
  font-weight: bold;
}
.current {
  font-family: Consolas, monospace;
}
.spacer {
  flex: 1;
}
.panes {
  display: grid;
  flex: 1;
  min-height: 0;
  padding: 8px;
}
.side {
  display: grid;
  grid-template-rows: 1fr auto;
  gap: 8px;
  min-height: 0;
  min-width: 0;
  overflow: auto;
}
.log {
  min-height: 160px;
}
.error {
  color: #cf222e;
  margin: 4px 8px;
}
</style>
