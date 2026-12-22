<script setup lang="ts">
import type { CompareMode, HistoryRow, HistorySide, HistorySource, IntegrationHistoryScope, RewriteRecipe } from '@shared/types';
import { storeToRefs } from 'pinia';
import { computed, nextTick, ref, watch } from 'vue';
import { call, errorMessage } from '../api';
import { useHistoryView } from '../composables/useHistoryView';
import { usePreferencesStore } from '../stores/preferences';
import CommitDetailPanel from './CommitDetailPanel.vue';
import HistoryGraph from './HistoryGraph.vue';
import SplitHandle from './SplitHandle.vue';

/** 選択したグラフの行と、編集元の対応行。 */
export interface CommitSelection {
  viewId: number;
  side: HistorySide;
  index: number;
  leftIndex: number | null;
  origSha: string;
  compareFrom: number | null;
  correspondenceIndex: number | null;
}

const props = withDefaults(
  defineProps<{
    source: HistorySource;
    sourceId?: string | null;
    leftTitle?: string;
    /** 予測に使う編集中のレシピ（source: 'plan'）。 */
    recipe?: RewriteRecipe | null;
    /** 比較表示（false は編集元のみ）。 */
    compare?: boolean;
    /** 単独表示で表示する側。 */
    singleSide?: HistorySide;
    /** 変わると表示を作り直す値（レシピの版数・確定件数など）。 */
    reloadKey?: string | number;
    integrationFocus?: boolean;
    /** コミット詳細を親画面で表示する。 */
    externalDetails?: boolean;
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
    sourceId: null,
    compare: true,
    singleSide: 'left',
    reloadKey: 0,
    integrationFocus: false,
    externalDetails: false,
    currentSha: null,
    rightTitle: '編集後',
    leftTitle: '編集元',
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
  integrationFocused: [];
}>();

const view = useHistoryView();
const preparingGraph = computed(() => {
  const info = view.info.value;
  if (!info) return view.opening.value;
  if (view.error.value) return false;
  const sides: HistorySide[] = props.compare ? ['left', 'right'] : [props.singleSide];
  return sides.some((side) => info[side].rowCount > 0 && !view.hasRows(side));
});
const preferences = usePreferencesStore();
const { ui } = storeToRefs(preferences);
const mode = computed<CompareMode>(() => props.sourceId ? 'independent' : ui.value?.compareMode ?? 'aligned');
const leftGraph = ref<InstanceType<typeof HistoryGraph> | null>(null);
const rightGraph = ref<InstanceType<typeof HistoryGraph> | null>(null);
const integrationBase = computed(() => view.info.value?.integrationBaseIndex);
const integrationScope = defineModel<IntegrationHistoryScope>('integrationScope', { default: 'integrated' });
const leftScroll = defineModel<number>('leftScroll', { default: 0 });
const rightScroll = defineModel<number>('rightScroll', { default: 0 });
const leftHorizontal = defineModel<number>('leftHorizontal', { default: 0 });
const rightHorizontal = defineModel<number>('rightHorizontal', { default: 0 });
const selection = ref<{ side: HistorySide; index: number; leftIndex: number | null; sha: string | null; origSha: string; counterpart: number | null } | null>(null);
let reloadRequest = 0;
const compareFrom = ref<number | null>(null);
const following = ref(true);
const currentIndex = ref<number | null>(null);
const panes = ref<HTMLElement | null>(null);
const container = ref<HTMLElement | null>(null);
const DEFAULT_LEFT_RATIO = 0.5;
const DEFAULT_DETAIL_HEIGHT = 260;
/** 比較表示での左（編集元）の幅の割合。 */
const leftRatio = ref(DEFAULT_LEFT_RATIO);
let widthOrigin = DEFAULT_LEFT_RATIO;
/** コミット詳細の高さ（px）。 */
const detailHeight = ref(DEFAULT_DETAIL_HEIGHT);
let heightOrigin = DEFAULT_DETAIL_HEIGHT;
const HISTORY_SEARCH = 'history:search';
const MIN_RATIO = 0.15;
const MAX_RATIO = 0.85;
const MIN_DETAIL_HEIGHT = 80;
const leftStyle = computed(() => (props.compare ? { boxSizing: 'border-box' as const, flex: `0 0 ${(leftRatio.value * 100).toFixed(1)}%` } : {}));

/**
 * 1. 処理名: 左右のグラフの幅の調整
 * 2. 処理概要: 仕切りの移動量に合わせて左のグラフの幅の割合を変える（15〜85%）。
 * 3. 実装理由: 編集元と編集後のどちらを広く見るかを利用者が選べるようにするため。
 * @param delta 移動量（px）
 * @param origin 移動開始位置の比率
 */
function resizePanes(delta: number, origin = leftRatio.value): void {
  const width = panes.value?.clientWidth ?? 0;
  if (width <= 0) return;
  leftRatio.value = Math.min(MAX_RATIO, Math.max(MIN_RATIO, origin + delta / width));
}

/**
 * 1. 処理名: コミット詳細の高さの調整
 * 2. 処理概要: 仕切りの移動量に合わせてコミット詳細の高さを変える（上へ動かすと高くなる）。
 * 3. 実装理由: グラフとコミット詳細の表示の配分を利用者が選べるようにするため。
 * @param delta 移動量（px）
 * @param origin 移動開始時の高さ
 */
function resizeDetail(delta: number, origin = detailHeight.value): void {
  const maxHeight = (container.value?.clientHeight ?? 0) * 0.65;
  detailHeight.value = Math.max(MIN_DETAIL_HEIGHT, Math.min(maxHeight, origin - delta));
}

/**
 * 1. 処理名: ビューの再読み込み
 * 2. 処理概要: 現在の条件で履歴ビューを開き直す。
 * 3. 実装理由: レシピ・リプレイの進捗・表示モードの変化を反映するため。
 * @returns 完了
 */
async function reload(): Promise<void> {
  const request = ++reloadRequest;
  const previousView = view.info.value?.viewId;
  await view.open({
    source: props.source,
    mode: mode.value,
    ...(props.sourceId ? { sourceId: props.sourceId } : {}),
    ...(props.source === 'plan' && props.recipe ? { recipe: props.recipe } : {}),
    ...(integrationScope.value === 'integrated' ? {} : { integrationScope: integrationScope.value }),
  });
  const selected = selection.value;
  const info = view.info.value;
  if (request !== reloadRequest || !selected || !info || previousView === info.viewId) return;
  try {
    await restoreSelection(selected, info.viewId);
  } catch (error) {
    if (view.info.value?.viewId === info.viewId) view.error.value = errorMessage(error);
  }
}

/**
 * ビュー更新後も元コミットを基準に選択を維持する。
 * @param selected 更新前の選択
 * @param viewId 更新後のビュー
 */
async function restoreSelection(selected: NonNullable<typeof selection.value>, viewId: number): Promise<void> {
  if (selected.leftIndex === null) {
    await restoreIntegrationSelection(selected, viewId);
    return;
  }
  await view.ensure('left', selected.leftIndex, 1);
  const row = view.rowAt('left', selected.leftIndex);
  const index = row?.sha === selected.origSha ? selected.leftIndex : await locateCommit(viewId, 'left', selected.origSha);
  if (selection.value !== selected || view.info.value?.viewId !== viewId) return;
  if (index === null) {
    closeSelection();
    return;
  }
  const right = restoredRightIndex(selected.side, index);
  if (right !== null) await view.ensure('right', right, 1);
  if (selection.value !== selected || view.info.value?.viewId !== viewId) return;
  selectVisibleCounterpart(index, right);
}

/**
 * 統合後のコミットは正確な予測 SHA で選択を戻す。
 * @param selected 更新前の選択
 * @param viewId 更新後のビュー
 */
async function restoreIntegrationSelection(selected: NonNullable<typeof selection.value>, viewId: number): Promise<void> {
  const visible = props.compare || props.singleSide === 'right';
  const index = visible && selected.sha ? await locateCommit(viewId, 'right', selected.sha) : null;
  if (selection.value !== selected || view.info.value?.viewId !== viewId) return;
  if (index === null) closeSelection();
  else select('right', index, false);
}

/**
 * 選択していたコミットに対応する、表示中のグラフ行を選ぶ。
 * @param index 編集元の行番号
 * @param right 編集後の行番号
 */
function selectVisibleCounterpart(index: number, right: number | null): void {
  if (right !== null && view.rowAt('right', right)) select('right', right, false);
  else if (props.compare || props.singleSide === 'left') select('left', index, false);
  else closeSelection();
}

/**
 * 選択していた予測行を更新後の表示モードで特定する。
 * @param side 更新前に選択していた側
 * @param index 編集元の行番号
 * @returns 予測側の行番号
 */
function restoredRightIndex(side: HistorySide, index: number): number | null {
  const target = props.compare ? side : props.singleSide;
  if (target !== 'right') return null;
  const counterpartIndex = view.rowAt('left', index)?.counterpart;
  return counterpartIndex ?? (view.info.value?.mode === 'aligned' ? index : null);
}

/**
 * 行番号が変わった場合に SHA で選択したコミットを探す。
 * @param viewId ビュー
 * @param side 左右
 * @param sha コミット ID
 * @returns 新しい行番号
 */
async function locateCommit(viewId: number, side: HistorySide, sha: string): Promise<number | null> {
  const hits = await call(HISTORY_SEARCH, { viewId, side, query: sha, regex: false, caseSensitive: false });
  for (const index of hits) {
    await view.ensure(side, index, 1);
    if (view.rowAt(side, index)?.sha === sha) return index;
  }
  return null;
}

watch(
  () => [props.source, props.sourceId, props.reloadKey, mode.value, integrationScope.value],
  () => void reload(),
  { immediate: true },
);

/**
 * 1. 処理名: 統合の接続点を表示
 * 2. 処理概要: 予測グラフを先に残す履歴の最終コミットまでスクロールする。
 * 3. 実装理由: 長い履歴でも接続点とその前後を確認できるようにするため。
 */
function showIntegrationBase(): void {
  if (integrationBase.value !== undefined) rightGraph.value?.scrollToIndex(integrationBase.value);
}

watch([() => props.integrationFocus, view.opening, rightGraph], ([focus, opening, graph]) => {
  if (!focus || opening || !graph) return;
  showIntegrationBase();
  emit('integrationFocused');
}, { flush: 'post' });

watch(() => [props.compare, props.singleSide], () => {
  const selected = selection.value;
  const viewId = view.info.value?.viewId;
  if (!props.compare && selected && selected.side !== props.singleSide && viewId !== undefined) {
    void restoreSelection(selected, viewId).catch((error: unknown) => {
      if (view.info.value?.viewId === viewId) view.error.value = errorMessage(error);
    });
  }
});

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
  const found = await call(HISTORY_SEARCH, {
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
  if (props.compare && view.info.value?.mode === 'aligned') rightScroll.value = value;
});
watch(rightScroll, (value) => {
  if (props.compare && view.info.value?.mode === 'aligned') leftScroll.value = value;
});

const other = (side: HistorySide): HistorySide => (side === 'left' ? 'right' : 'left');
const counterpart = computed(() => selection.value?.counterpart ?? null);
const leftIndex = computed(() => selection.value?.leftIndex ?? null);
const rightIndex = computed(() => selection.value?.side === 'right' ? selection.value.index : counterpart.value);
const predictionDropIndex = computed(() => {
  const index = rightIndex.value;
  if (props.source !== 'plan' || index === null) return null;
  const row = view.rowAt('right', index);
  return row?.placeholder === 'dropped' && row.badges.some((badge) => badge === 'replacement' || badge === 'deletions')
    ? row.index
    : null;
});
const selectedCorrespondenceIndex = computed(() => {
  if (props.source === 'output') return leftIndex.value;
  return selection.value?.side === 'right' ? predictionDropIndex.value : null;
});


/** 詳細を閉じ、親画面の選択も解除する。 */
function closeSelection(): void {
  selection.value = null;
  emit('selectCommit', null);
}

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
  const row = view.rowAt(side, index);
  const leftIndex = side === 'left' ? index : (row?.counterpart ?? (view.info.value?.mode === 'aligned' ? index : null));
  const origSha = row?.origSha ?? (side === 'left' ? row?.sha : null);
  const viewId = view.info.value?.viewId;
  if (viewId === undefined || !origSha || (leftIndex === null && !row?.integration)) return;
  selection.value = { side, index, leftIndex, sha: row?.sha ?? null, origSha, counterpart: row?.counterpart ?? null };
  emit('selectCommit', {
    viewId, side, index, leftIndex, origSha,
    compareFrom: compareFrom.value,
    correspondenceIndex: selectedCorrespondenceIndex.value,
  });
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
  call(HISTORY_SEARCH, { viewId: view.info.value?.viewId ?? 0, side, query, regex, caseSensitive });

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

defineExpose({ reload, closeSelection });
</script>

<template>
  <div
    ref="container"
    class="history-compare"
  >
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
      <select
        v-if="view.info.value?.integrationScope && (compare || singleSide === 'right')"
        v-model="integrationScope"
        aria-label="予測の表示範囲"
      >
        <option value="integrated">
          統合後のブランチ
        </option>
        <option value="output">
          すべての出力ブランチ
        </option>
        <option value="before">
          統合前の A
        </option>
      </select>
      <button
        v-if="integrationBase !== undefined && (compare || singleSide === 'right')"
        type="button"
        @click="showIntegrationBase"
      >
        接続位置へ移動
      </button>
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
      v-if="preparingGraph"
      class="graph-progress"
      role="status"
      data-testid="graph-progress"
    >
      <span>履歴グラフの描画を準備中…</span>
      <progress aria-label="履歴グラフの描画準備" />
    </div>
    <div
      v-if="view.info.value"
      ref="panes"
      class="compare-panes"
      @wheel="following = false"
    >
      <HistoryGraph
        v-if="compare || singleSide === 'left'"
        ref="leftGraph"
        v-model:scroll-top="leftScroll"
        v-model:scroll-left="leftHorizontal"
        class="pane"
        :style="leftStyle"
        :view-key="view.info.value.viewId"
        :title="leftTitle"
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
        @close="closeSelection"
      />
      <SplitHandle
        v-if="compare"
        orientation="vertical"
        label="編集元と編集後の幅を調整"
        :value="leftRatio * 100"
        :min="MIN_RATIO * 100"
        :max="MAX_RATIO * 100"
        @resize="resizePanes"
        @drag-start="widthOrigin = leftRatio"
        @drag="(delta) => resizePanes(delta, widthOrigin)"
        @reset="leftRatio = DEFAULT_LEFT_RATIO"
      />
      <HistoryGraph
        v-if="compare || singleSide === 'right'"
        ref="rightGraph"
        v-model:scroll-top="rightScroll"
        v-model:scroll-left="rightHorizontal"
        class="pane"
        :view-key="view.info.value.viewId"
        :title="rightTitle"
        :row-count="view.info.value.right.rowCount"
        :commit-count="view.info.value.right.commitCount ?? view.info.value.right.rowCount"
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
        @close="closeSelection"
      />
    </div>
    <SplitHandle
      v-if="view.info.value && selection && !externalDetails"
      orientation="horizontal"
      label="グラフとコミット詳細の高さを調整"
      :value="Math.min(detailHeight, (container?.clientHeight ?? DEFAULT_DETAIL_HEIGHT / 0.65) * 0.65)"
      :min="MIN_DETAIL_HEIGHT"
      :max="(container?.clientHeight ?? DEFAULT_DETAIL_HEIGHT / 0.65) * 0.65"
      @resize="resizeDetail"
      @drag-start="heightOrigin = Math.min(detailHeight, (container?.clientHeight ?? 0) * 0.65)"
      @drag="(delta) => resizeDetail(delta, heightOrigin)"
      @reset="detailHeight = DEFAULT_DETAIL_HEIGHT"
    />
    <div
      v-if="view.info.value && selection && !externalDetails"
      class="detail"
      :style="{ height: detailHeight + 'px' }"
    >
      <CommitDetailPanel
        v-if="compare || singleSide === 'left'"
        class="pane"
        :style="leftStyle"
        :title="compare ? '編集元' : ''"
        :view-id="view.info.value.viewId"
        side="left"
        :index="leftIndex"
        :compare-from="selection.side === 'left' ? compareFrom : null"
        :correspondence-index="compare && source !== 'plan' ? leftIndex : null"
      />
      <SplitHandle
        v-if="compare"
        orientation="vertical"
        label="編集元と編集後の幅を調整"
        :value="leftRatio * 100"
        :min="MIN_RATIO * 100"
        :max="MAX_RATIO * 100"
        @resize="resizePanes"
        @drag-start="widthOrigin = leftRatio"
        @drag="(delta) => resizePanes(delta, widthOrigin)"
        @reset="leftRatio = DEFAULT_LEFT_RATIO"
      />
      <CommitDetailPanel
        v-if="compare || singleSide === 'right'"
        class="pane"
        :title="rightTitle"
        :view-id="view.info.value.viewId"
        side="right"
        :index="rightIndex"
        :compare-from="selection.side === 'right' ? compareFrom : null"
        :correspondence-index="predictionDropIndex"
        :predicted="source === 'plan'"
        :integrated="selection.leftIndex === null"
      />
    </div>
  </div>
</template>

<style scoped>
.graph-progress {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 8px;
  padding: 4px 8px;
  font-size: 12px;
}
.graph-progress progress {
  width: min(100%, 160px);
}
.history-compare {
  display: flex;
  flex-direction: column;
  min-height: 0;
  flex: 1;
}
.compare-toolbar {
  display: flex;
  gap: 12px;
  align-items: center;
  padding: 4px 0;
  font-size: 12px;
}
.compare-panes,
.detail {
  display: flex;
  gap: 4px;
  min-width: 0;
}
.compare-panes {
  flex: 1;
  min-height: 120px;
}
.pane {
  flex: 1;
  min-width: 0;
}
.compare-panes > .pane {
  overflow: hidden;
}
.detail {
  max-height: 65%;
  flex: 0 0 auto;
}
.error {
  color: #cf222e;
}
</style>
