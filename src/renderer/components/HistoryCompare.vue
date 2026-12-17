<script setup lang="ts">
import type { CompareMode, HistoryRow, HistorySide, HistorySource, RewriteRecipe } from '@shared/types';
import { storeToRefs } from 'pinia';
import { computed, nextTick, ref, watch } from 'vue';
import { call } from '../api';
import { useHistoryView } from '../composables/useHistoryView';
import { usePreferencesStore } from '../stores/preferences';
import CommitDetailPanel from './CommitDetailPanel.vue';
import HistoryGraph from './HistoryGraph.vue';
import SplitHandle from './SplitHandle.vue';

/** 選択した行に対応する編集元のコミット。 */
export interface CommitSelection {
  viewId: number;
  leftIndex: number;
  origSha: string;
}

const props = withDefaults(
  defineProps<{
    source: HistorySource;
    /** 予測に使う編集中のレシピ（source: 'plan'）。 */
    recipe?: RewriteRecipe | null;
    /** 比較表示（false は編集元のみ）。 */
    compare?: boolean;
    /** 変わると表示を作り直す値（レシピの版数・確定件数など）。 */
    reloadKey?: string | number;
    /** 処理中・一時停止中のコミット（編集元の SHA）。 */
    currentSha?: string | null;
    rightTitle?: string;
    rightExtra?: ((row: HistoryRow) => string) | null;
    rightExtraHeader?: string | null;
    /** 編集元の行に付ける補足（影響予定など）。 */
    leftExtra?: ((row: HistoryRow) => string) | null;
    leftExtraHeader?: string | null;
    /** 編集元の行のチェック状態（指定するとチェック欄を出す）。 */
    leftChecked?: ((row: HistoryRow) => boolean) | null;
    leftCheckHeader?: string;
  }>(),
  {
    recipe: null,
    compare: true,
    reloadKey: 0,
    currentSha: null,
    rightTitle: '編集後',
    rightExtra: null,
    rightExtraHeader: null,
    leftExtra: null,
    leftExtraHeader: null,
    leftChecked: null,
    leftCheckHeader: '',
  },
);

const emit = defineEmits<{
  selectCommit: [selection: CommitSelection | null];
  checkCommit: [sha: string, checked: boolean];
}>();

const view = useHistoryView();
const preferences = usePreferencesStore();
const { ui } = storeToRefs(preferences);
const mode = computed<CompareMode>(() => ui.value?.compareMode ?? 'aligned');
const leftGraph = ref<InstanceType<typeof HistoryGraph> | null>(null);
const rightGraph = ref<InstanceType<typeof HistoryGraph> | null>(null);
const leftScroll = ref(0);
const rightScroll = ref(0);
const selection = ref<{ side: HistorySide; index: number } | null>(null);
const compareFrom = ref<number | null>(null);
const following = ref(true);
const currentIndex = ref<number | null>(null);
const panes = ref<HTMLElement | null>(null);
/** 比較表示での左（編集元）の幅の割合。 */
const leftRatio = ref(0.5);
/** コミット詳細の高さ（px）。 */
const detailHeight = ref(260);
const MIN_RATIO = 0.15;
const MAX_RATIO = 0.85;
const MIN_DETAIL_HEIGHT = 80;
const leftStyle = computed(() => (props.compare ? { flex: `0 0 ${(leftRatio.value * 100).toFixed(1)}%` } : {}));

/**
 * 1. 処理名: 左右のグラフの幅の調整
 * 2. 処理概要: 仕切りの移動量に合わせて左のグラフの幅の割合を変える（15〜85%）。
 * 3. 実装理由: 編集元と編集後のどちらを広く見るかを利用者が選べるようにするため。
 * @param delta 移動量（px）
 */
function resizePanes(delta: number): void {
  const width = panes.value?.clientWidth ?? 0;
  if (width <= 0) return;
  leftRatio.value = Math.min(MAX_RATIO, Math.max(MIN_RATIO, leftRatio.value + delta / width));
}

/**
 * 1. 処理名: コミット詳細の高さの調整
 * 2. 処理概要: 仕切りの移動量に合わせてコミット詳細の高さを変える（上へ動かすと高くなる）。
 * 3. 実装理由: グラフとコミット詳細の表示の配分を利用者が選べるようにするため。
 * @param delta 移動量（px）
 */
function resizeDetail(delta: number): void {
  detailHeight.value = Math.max(MIN_DETAIL_HEIGHT, detailHeight.value - delta);
}

/**
 * 1. 処理名: ビューの再読み込み
 * 2. 処理概要: 現在の条件で履歴ビューを開き直す。
 * 3. 実装理由: レシピ・リプレイの進捗・表示モードの変化を反映するため。
 * @returns 完了
 */
async function reload(): Promise<void> {
  await view.open({
    source: props.source,
    mode: mode.value,
    ...(props.source === 'plan' && props.recipe ? { recipe: props.recipe } : {}),
  });
  if (selection.value && selection.value.index >= (view.info.value?.[selection.value.side].rowCount ?? 0))
    selection.value = null;
}

watch(
  () => [props.source, props.reloadKey, mode.value],
  () => void reload(),
  { immediate: true },
);

/**
 * 1. 処理名: 現在行の特定
 * 2. 処理概要: 処理中のコミットの行を SHA で探し、追従中ならその行へスクロールする。
 * 3. 実装理由: リプレイの進行に合わせて処理中の行を表示し続けるため（docs/specs/gui-views.md 2.3）。
 * @returns 完了
 */
async function locateCurrent(): Promise<void> {
  const viewId = view.info.value?.viewId;
  if (!props.currentSha || viewId === undefined) {
    currentIndex.value = null;
    return;
  }
  const found = await call('history:search', {
    viewId,
    side: 'left',
    query: props.currentSha,
    regex: false,
    caseSensitive: false,
  });
  currentIndex.value = found[0] ?? null;
  if (currentIndex.value === null || !following.value) return;
  await nextTick();
  leftGraph.value?.scrollToIndex(currentIndex.value);
}

watch(
  () => [props.currentSha, view.info.value?.viewId],
  () => void locateCurrent(),
);

watch(leftScroll, (value) => {
  if (mode.value === 'aligned') rightScroll.value = value;
});
watch(rightScroll, (value) => {
  if (mode.value === 'aligned') leftScroll.value = value;
});

const other = (side: HistorySide): HistorySide => (side === 'left' ? 'right' : 'left');
const counterpart = computed(() => {
  if (!selection.value) return null;
  return view.rowAt(selection.value.side, selection.value.index)?.counterpart ?? null;
});
const correspondenceIndex = computed(() => {
  if (!props.compare || !selection.value) return null;
  return selection.value.side === 'left' ? selection.value.index : counterpart.value;
});

/**
 * 1. 処理名: 行の選択
 * 2. 処理概要: 行を選択し、反対側の対応行を表示範囲へ移す。Ctrl+クリックは同じ側の2コミット比較とする。
 * 3. 実装理由: 片側の選択で対応するコミットを確認できるようにするため（docs/specs/gui-views.md 2.5.2）。
 * @param side 左右
 * @param index 行番号
 * @param withCtrl Ctrl キーを押していた
 */
function select(side: HistorySide, index: number, withCtrl: boolean): void {
  const previous = selection.value;
  compareFrom.value = withCtrl && previous?.side === side ? previous.index : null;
  selection.value = { side, index };
  const row = view.rowAt(side, index);
  const leftIndex = side === 'left' ? index : (row?.counterpart ?? null);
  const origSha = row?.origSha ?? (side === 'left' ? row?.sha : null);
  const viewId = view.info.value?.viewId;
  emit('selectCommit', viewId !== undefined && leftIndex !== null && origSha ? { viewId, leftIndex, origSha } : null);
  const target = row?.counterpart;
  if (target === null || target === undefined) return;
  const graph = other(side) === 'left' ? leftGraph.value : rightGraph.value;
  void nextTick().then(() => graph?.scrollToIndex(target));
}

/**
 * 1. 処理名: 現在行へ戻る
 * 2. 処理概要: 自動追従を再開し、処理中の行へスクロールする。
 * 3. 実装理由: 利用者がスクロールして追従が外れた後に、現在行へ戻れるようにするため。
 */
function followCurrent(): void {
  following.value = true;
  if (currentIndex.value !== null) leftGraph.value?.scrollToIndex(currentIndex.value);
}

/**
 * 1. 処理名: 表示モードの切り替え
 * 2. 処理概要: 行揃えと独立表示を切り替えて保存する。
 * 3. 実装理由: 表示モードをアプリ単位で保持するため（docs/architecture.md 3.2）。
 * @param next 表示モード
 * @returns 完了
 */
function setMode(next: CompareMode): Promise<void> {
  return preferences.updateUi((value) => {
    value.compareMode = next;
  });
}

const search = (side: HistorySide) => (query: string, regex: boolean, caseSensitive: boolean) =>
  call('history:search', { viewId: view.info.value?.viewId ?? 0, side, query, regex, caseSensitive });

/**
 * 1. 処理名: 編集元の行のチェック
 * 2. 処理概要: チェックした行の編集元のコミットを通知する。
 * 3. 実装理由: 検証対象の手動指定をグラフから行えるようにするため（docs/specs/gui-views.md 2.2）。
 * @param index 行番号
 * @param checked チェックした
 */
function checkLeft(index: number, checked: boolean): void {
  const sha = view.rowAt('left', index)?.sha;
  if (sha) emit('checkCommit', sha, checked);
}

defineExpose({ reload });
</script>

<template>
  <div class="history-compare">
    <div class="compare-toolbar">
      <template v-if="compare">
        <label><input
          type="radio"
          :checked="mode === 'aligned'"
          @change="setMode('aligned')"
        >行揃え</label>
        <label><input
          type="radio"
          :checked="mode === 'independent'"
          @change="setMode('independent')"
        >独立表示</label>
      </template>
      <button
        v-if="currentIndex !== null && !following"
        type="button"
        @click="followCurrent"
      >
        現在行へ戻る
      </button>
      <span
        v-if="view.error.value"
        class="error"
        data-testid="history-error"
      >{{ view.error.value }}</span>
    </div>
    <div
      v-if="view.info.value"
      ref="panes"
      class="compare-panes"
      @wheel="following = false"
    >
      <HistoryGraph
        ref="leftGraph"
        class="pane"
        :style="leftStyle"
        :view-key="view.info.value.viewId"
        v-model:scroll-top="leftScroll"
        title="編集元"
        :row-count="view.info.value.left.rowCount"
        :lane-count="view.info.value.left.laneCount"
        :row-at="(index: number) => view.rowAt('left', index)"
        :ensure="(start: number, count: number) => view.ensure('left', start, count)"
        :search="search('left')"
        :selected="selection?.side === 'left' ? selection.index : null"
        :compare-to="selection?.side === 'left' ? compareFrom : null"
        :highlighted="selection?.side === 'right' ? counterpart : null"
        :current="currentIndex"
        :extra="leftExtra"
        :extra-header="leftExtraHeader"
        :checked="leftChecked"
        :check-header="leftCheckHeader"
        @check="checkLeft"
        @select="(index: number, withCtrl: boolean) => select('left', index, withCtrl)"
        @close="selection = null"
      />
      <SplitHandle
        v-if="compare"
        orientation="vertical"
        label="編集元と編集後の幅を調整"
        @resize="resizePanes"
      />
      <HistoryGraph
        v-if="compare"
        ref="rightGraph"
        class="pane"
        :view-key="view.info.value.viewId"
        v-model:scroll-top="rightScroll"
        :title="rightTitle"
        :row-count="view.info.value.right.rowCount"
        :lane-count="view.info.value.right.laneCount"
        :row-at="(index: number) => view.rowAt('right', index)"
        :ensure="(start: number, count: number) => view.ensure('right', start, count)"
        :search="search('right')"
        :selected="selection?.side === 'right' ? selection.index : null"
        :compare-to="selection?.side === 'right' ? compareFrom : null"
        :highlighted="selection?.side === 'left' ? counterpart : null"
        :current="mode === 'aligned' ? currentIndex : null"
        :extra="rightExtra"
        :extra-header="rightExtraHeader"
        @select="(index: number, withCtrl: boolean) => select('right', index, withCtrl)"
        @close="selection = null"
      />
    </div>
    <SplitHandle
      v-if="view.info.value && selection"
      orientation="horizontal"
      label="グラフとコミット詳細の高さを調整"
      @resize="resizeDetail"
    />
    <CommitDetailPanel
      v-if="view.info.value && selection"
      class="detail"
      :style="{ height: `${detailHeight}px` }"
      :view-id="view.info.value.viewId"
      :side="selection.side"
      :index="selection.index"
      :compare-from="compareFrom"
      :correspondence-index="correspondenceIndex"
      @close="selection = null"
    />
  </div>
</template>

<style scoped>
.history-compare {
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
}
.compare-toolbar {
  display: flex;
  gap: 12px;
  align-items: center;
  padding: 4px 0;
  font-size: 12px;
}
.compare-panes {
  display: flex;
  gap: 4px;
  flex: 1;
  min-height: 120px;
  min-width: 0;
}
.pane {
  flex: 1;
  min-width: 0;
  overflow: hidden;
}
.detail {
  flex: 0 0 auto;
}
.error {
  color: #cf222e;
}
</style>
