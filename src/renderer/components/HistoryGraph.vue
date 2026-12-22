<script setup lang="ts">
import type { ChangeBadge, HistoryColumn, HistoryRow, RowPlaceholder } from '@shared/types';
import { storeToRefs } from 'pinia';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { errorMessage } from '../api';
import { BADGE_LABELS, formatTime, ruleBadgeLabel, shortSha } from '../format';
import { usePreferencesStore } from '../stores/preferences';
import GraphCell from './GraphCell.vue';

const props = withDefaults(
  defineProps<{
    title: string;
    rowCount: number;
    commitCount?: number | null;
    laneCount: number;
    rowAt: (index: number) => HistoryRow | undefined;
    ensure: (start: number, count: number) => Promise<void> | void;
    search?: ((query: string, regex: boolean, caseSensitive: boolean) => Promise<number[]>) | null;
    selected?: number | null;
    compareTo?: number | null;
    highlighted?: number | null;
    current?: number | null;
    extraHeader?: string | null;
    extra?: ((row: HistoryRow) => string) | null;
    /** 行のチェック状態（指定すると先頭にチェック欄を出す。空欄行には出さない）。 */
    checked?: ((row: HistoryRow) => boolean) | null;
    checkHeader?: string;
    scrollTop?: number;
    scrollLeft?: number;
    /** 表示の識別子（変わったら表示範囲の行を取り直す）。 */
    viewKey?: number | string;
  }>(),
  {
    commitCount: null,
    search: null,
    selected: null,
    compareTo: null,
    highlighted: null,
    current: null,
    extraHeader: null,
    extra: null,
    checked: null,
    checkHeader: '',
    scrollTop: 0,
    scrollLeft: 0,
    viewKey: 0,
  },
);

const emit = defineEmits<{
  select: [index: number, withCtrl: boolean];
  check: [index: number, checked: boolean];
  'update:scrollTop': [value: number];
  'update:scrollLeft': [value: number];
  close: [];
}>();

/** 行の高さ（px、固定）。 */
const ROW_HEIGHT = 24;
/** 表示範囲の前後に余分に描画する行数。 */
const OVERSCAN = 20;

const PLACEHOLDER_LABELS: Readonly<Record<RowPlaceholder, string>> = {
  squashed: '↓統合',
  dropped: 'ドロップ',
  pending: '待機',
};

const { ui } = storeToRefs(usePreferencesStore());
const preferences = usePreferencesStore();
const viewport = ref<HTMLElement | null>(null);
const viewportHeight = ref(480);
const header = ref<HTMLElement | null>(null);
let observer: ResizeObserver | undefined;
const localScroll = ref(props.scrollTop);
const searchOpen = ref(false);
const query = ref('');
const regex = ref(false);
const caseSensitive = ref(false);
const hits = ref<number[]>([]);
const hitCursor = ref(-1);
const searchError = ref<string | null>(null);
const searchInput = ref<HTMLInputElement | null>(null);

const columns = computed(() => {
  const visible = ui.value?.visibleColumns ?? { date: true, author: true, commit: true };
  const all: HistoryColumn[] = ['description', 'date', 'author', 'commit'];
  return all.filter((column) => column === 'description' || visible[column]);
});
const widthOf = (column: HistoryColumn): number => ui.value?.columnWidths[column] ?? 120;
const graphWidth = computed(() => Math.max(42, Math.max(1, props.laneCount) * 14 + 4));
const first = computed(() => Math.max(0, Math.floor(localScroll.value / ROW_HEIGHT) - OVERSCAN));
const last = computed(() =>
  Math.min(props.rowCount - 1, Math.ceil((localScroll.value + viewportHeight.value) / ROW_HEIGHT) + OVERSCAN),
);
const visibleIndices = computed(() =>
  last.value < first.value
    ? []
    : Array.from({ length: last.value - first.value + 1 }, (_, offset) => first.value + offset),
);
const hitSet = computed(() => new Set(hits.value));
const badgeLabel = (badge: ChangeBadge, index: number): string =>
  ruleBadgeLabel(BADGE_LABELS[badge], badge === 'replacement' ? props.rowAt(index)?.replacementRuleNumbers : undefined);

watch([first, last, () => props.rowCount, () => props.viewKey], () => void props.ensure(first.value, last.value - first.value + 1), {
  immediate: true,
});
watch(
  () => props.scrollTop,
  (value) => {
    if (viewport.value && Math.abs(viewport.value.scrollTop - value) > 1) viewport.value.scrollTop = value;
    localScroll.value = value;
  },
);
watch(() => props.scrollLeft, (value) => {
  if (viewport.value) viewport.value.scrollLeft = value;
});

onMounted(() => {
  const element = viewport.value;
  if (!element) return;
  element.scrollTop = props.scrollTop;
  element.scrollLeft = props.scrollLeft;
  const measure = (): void => {
    viewportHeight.value = Math.max(0, element.clientHeight - (header.value?.offsetHeight ?? 0));
  };
  measure();
  if (typeof ResizeObserver === 'undefined') return;
  observer = new ResizeObserver(measure);
  observer.observe(element);
});
onBeforeUnmount(() => observer?.disconnect());

/**
 * 1. 処理名: スクロールの反映
 * 2. 処理概要: スクロール位置を記録し、比較表示の同期のために通知する。
 * 3. 実装理由: 表示範囲の行だけを描画し、左右の縦スクロールを同期するため。
 * @param event スクロールイベント
 */
function onScroll(event: Event): void {
  const target = event.target as HTMLElement;
  localScroll.value = target.scrollTop;
  emit('update:scrollTop', target.scrollTop);
  emit('update:scrollLeft', target.scrollLeft);
}

/**
 * 1. 処理名: 行を表示範囲へ
 * 2. 処理概要: 指定した行が表示範囲外なら、中央付近に来るようスクロールする。
 * 3. 実装理由: 選択の同期・検索結果・現在行への移動で行を見せるため。
 * @param index 行番号
 */
function scrollToIndex(index: number): void {
  const top = index * ROW_HEIGHT;
  const view = viewport.value;
  if (!view) return;
  if (top >= view.scrollTop && top + ROW_HEIGHT <= view.scrollTop + viewportHeight.value) return;
  // scroll イベント（onScroll）で位置の記録と通知を行う
  view.scrollTop = Math.max(0, top - viewportHeight.value / 2);
}

/**
 * 1. 処理名: 同じ系統の行
 * 2. 処理概要: 選択行と同じレーンにコミットを持つ、上（子）または下（親）の最寄りの取得済みの行を返す。
 * 3. 実装理由: Ctrl+上下キーで同じ系統の子・親へ移動するため（docs/specs/gui-views.md 2.5.1）。
 * @param from 選択行
 * @param step 1 は下（親）、-1 は上（子）
 * @returns 行番号（なければ null）
 */
function sameLane(from: number, step: 1 | -1): number | null {
  const lane = props.rowAt(from)?.layout.lane;
  if (lane === null || lane === undefined) return null;
  for (let index = from + step; index >= 0 && index < props.rowCount; index += step) {
    if (props.rowAt(index)?.layout.lane === lane) return index;
  }
  return null;
}

/**
 * 1. 処理名: 選択の移動
 * 2. 処理概要: 選択行を移動し、表示範囲へスクロールする。
 * 3. 実装理由: キーボード操作で行を選べるようにするため。
 * @param index 移動先
 */
function moveTo(index: number | null): void {
  if (index === null || index < 0 || index >= props.rowCount) return;
  emit('select', index, false);
  scrollToIndex(index);
  void nextTick().then(() => viewport.value?.querySelector<HTMLElement>(`[data-index="${index}"]`)?.focus());
}

/**
 * 1. 処理名: キー操作
 * 2. 処理概要: 上下キーで選択移動、Ctrl+上下で同じ系統へ移動、Ctrl+F で検索、Esc で閉じる。
 * 3. 実装理由: 履歴グラフをキーボードで操作できるようにするため（docs/specs/gui-views.md 2.5.1）。
 * @param event キーイベント
 */
function onKeydown(event: KeyboardEvent): void {
  const selected = props.selected ?? -1;
  if (event.ctrlKey && event.key.toLowerCase() === 'f') {
    event.preventDefault();
    searchOpen.value = true;
    void nextTick().then(() => searchInput.value?.focus());
  } else if (event.key === 'Escape') {
    searchOpen.value = false;
    emit('close');
  } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    const step = event.key === 'ArrowDown' ? 1 : -1;
    moveTo(event.ctrlKey ? sameLane(selected, step) : selected + step);
  }
}

/**
 * 1. 処理名: 検索の実行
 * 2. 処理概要: Enter で検索（条件が同じなら次の結果へ、Shift+Enter で前へ）し、該当行を選択する。
 * 3. 実装理由: メッセージ・Author・SHA・参照名で行を探すため。
 * @param event キーイベント
 * @returns 完了
 */
async function onSearchKey(event: KeyboardEvent): Promise<void> {
  if (event.key === 'Escape') {
    searchOpen.value = false;
    return;
  }
  if (event.key !== 'Enter' || !props.search) return;
  if (hitCursor.value < 0 || hits.value.length === 0) {
    try {
      searchError.value = null;
      hits.value = await props.search(query.value, regex.value, caseSensitive.value);
    } catch (error) {
      searchError.value = errorMessage(error);
      hits.value = [];
    }
    hitCursor.value = hits.value.length > 0 ? 0 : -1;
  } else {
    const step = event.shiftKey ? -1 : 1;
    hitCursor.value = (hitCursor.value + step + hits.value.length) % hits.value.length;
  }
  moveTo(hits.value[hitCursor.value] ?? null);
}

watch([query, regex, caseSensitive, () => props.viewKey], () => {
  hits.value = [];
  hitCursor.value = -1;
});

/**
 * 1. 処理名: 列幅のドラッグ変更
 * 2. 処理概要: 列見出しの端をドラッグした量だけ列幅を変え、離したときに保存する。
 * 3. 実装理由: 列幅を変更でき、再起動後も保つため。
 * @param column 列
 * @param event マウスイベント
 */
function startResize(column: HistoryColumn, event: MouseEvent): void {
  const startX = event.clientX;
  const startWidth = widthOf(column);
  let width = startWidth;
  const move = (moveEvent: MouseEvent): void => {
    width = Math.max(40, startWidth + moveEvent.clientX - startX);
    if (ui.value) ui.value.columnWidths[column] = width;
  };
  const up = (): void => {
    window.removeEventListener('mousemove', move);
    window.removeEventListener('mouseup', up);
    void preferences.setColumnWidth(column, width);
  };
  window.addEventListener('mousemove', move);
  window.addEventListener('mouseup', up);
}

/**
 * 1. 処理名: 表示する参照
 * 2. 処理概要: 行の参照のうち、表示設定でタグを隠す場合はタグを除いて返す。
 * 3. 実装理由: タグの多いリポジトリでブランチのラベルを見やすくするため（docs/specs/gui-views.md 2.2）。
 * @param row 行
 * @returns 表示する参照
 */
function visibleRefs(row: HistoryRow): string[] {
  return ui.value?.showTags === false ? row.refs.filter((ref) => !ref.startsWith('refs/tags/')) : row.refs;
}

/**
 * 1. 処理名: 行の説明欄
 * 2. 処理概要: 件名、または空欄行の理由を返す。
 * 3. 実装理由: 統合・ドロップ・待機の空欄行を区別して表示するため（docs/domain.md 6.3）。
 * @param row 行
 * @returns 表示文字列
 */
function description(row: HistoryRow): string {
  return row.placeholder ? PLACEHOLDER_LABELS[row.placeholder] : row.subject;
}

/**
 * 1. 処理名: ツールチップ
 * 2. 処理概要: 短縮 SHA と参照名を返す（多い場合は省略）。
 * 3. 実装理由: コミット点にホバーしたときに所属を確認できるようにするため。
 * @param row 行
 * @returns ツールチップ文字列
 */
function tooltip(row: HistoryRow): string {
  const refs = row.refs.slice(0, 5).map((ref) => ref.replace(/^refs\/(heads|tags)\//, ''));
  const more = row.refs.length > 5 ? ` 他 ${row.refs.length - 5} 件` : '';
  const orig = row.origSha && row.origSha !== row.sha ? ` ← ${shortSha(row.origSha)}` : '';
  return `${shortSha(row.sha)}${orig}${refs.length > 0 ? ` (${refs.join(', ')}${more})` : ''}`;
}

defineExpose({ scrollToIndex });
</script>

<template>
  <section
    class="history-graph"
    :aria-label="title"
  >
    <header class="graph-title">
      <span>{{ title }}</span>
      <span class="row-count">{{ commitCount ?? rowCount }} コミット</span>
    </header>
    <div
      v-if="searchOpen"
      class="graph-search"
    >
      <input
        ref="searchInput"
        v-model="query"
        placeholder="メッセージ・Author・SHA・ブランチ／タグ名"
        data-testid="search-input"
        @keydown.stop="onSearchKey"
      >
      <label><input
        v-model="caseSensitive"
        type="checkbox"
      >Aa</label>
      <label><input
        v-model="regex"
        type="checkbox"
      >.*</label>
      <span class="search-status">{{ searchError ?? (hits.length > 0 ? `${hitCursor + 1} / ${hits.length}` : '') }}</span>
    </div>
    <div
      ref="viewport"
      class="graph-viewport"
      data-testid="graph-viewport"
      @scroll="onScroll"
    >
      <div class="graph-content">
        <div
          ref="header"
          class="graph-header"
        >
          <span
            v-if="checked"
            class="col-check"
            :title="checkHeader"
          >✓</span>
          <span
            class="col-graph"
            :style="{ width: `${graphWidth}px` }"
          >Graph</span>
          <span
            v-for="column in columns"
            :key="column"
            :class="`col-${column}`"
            :style="{ width: `${widthOf(column)}px` }"
          >
            {{ { description: 'Description', date: 'Date', author: 'Author', commit: 'Commit' }[column] }}
            <button
              type="button"
              class="resize-handle"
              aria-label="列幅を変更"
              tabindex="-1"
              @mousedown.prevent="startResize(column, $event)"
            />
          </span>
          <span
            v-if="extraHeader"
            class="col-extra"
          >{{ extraHeader }}</span>
        </div>
        <div
          class="graph-spacer"
          :style="{ height: `${rowCount * ROW_HEIGHT}px` }"
        >
          <div
            v-for="index in visibleIndices"
            :key="index"
            class="graph-line"
            :style="{ transform: `translateY(${index * ROW_HEIGHT}px)`, height: `${ROW_HEIGHT}px` }"
          >
            <span
              v-if="checked"
              class="col-check"
            >
              <input
                v-if="rowAt(index) && !rowAt(index)?.placeholder"
                type="checkbox"
                :checked="checked(rowAt(index) as HistoryRow)"
                :aria-label="`${shortSha((rowAt(index) as HistoryRow).sha)}: ${checkHeader}`"
                data-testid="row-check"
                @change="emit('check', index, ($event.target as HTMLInputElement).checked)"
              >
            </span>
            <button
              type="button"
              class="graph-row"
              :data-index="index"
              :aria-pressed="index === selected"
              data-testid="graph-row"
              :class="{
                selected: index === selected,
                'compare-to': index === compareTo,
                highlighted: index === highlighted,
                current: index === current,
                hit: hitSet.has(index),
                placeholder: rowAt(index)?.placeholder,
              }"
              @click="emit('select', index, $event.ctrlKey || $event.metaKey)"
              @keydown="onKeydown"
            >
              <template v-if="rowAt(index)">
                <span
                  class="col-graph"
                  :style="{ width: graphWidth + 'px' }"
                  :title="tooltip(rowAt(index) as HistoryRow)"
                >
                  <GraphCell
                    :layout="(rowAt(index) as HistoryRow).layout"
                    :lane-count="laneCount"
                    :height="ROW_HEIGHT"
                  />
                </span>
                <span
                  v-for="column in columns"
                  :key="column"
                  :class="`col-${column}`"
                  :style="{ width: `${widthOf(column)}px` }"
                >
                  <template v-if="column === 'description'">
                    <span
                      v-for="badge in (rowAt(index) as HistoryRow).badges"
                      :key="badge"
                      class="badge"
                      :data-badge="badge"
                      :title="badgeLabel(badge, index)"
                    >{{ badgeLabel(badge, index) }}</span>
                    <span
                      v-for="refName in visibleRefs(rowAt(index) as HistoryRow)"
                      :key="refName"
                      class="ref-label"
                      :class="refName.startsWith('refs/tags/') ? 'tag' : 'branch'"
                    >{{ refName.replace(/^refs\/(heads|tags)\//, '') }}</span>
                    {{ description(rowAt(index) as HistoryRow) }}
                  </template>
                  <template v-else-if="column === 'date'">{{ formatTime((rowAt(index) as HistoryRow).authorTime) }}</template>
                  <template v-else-if="column === 'author'">{{ (rowAt(index) as HistoryRow).authorName }}</template>
                  <template v-else>{{ shortSha((rowAt(index) as HistoryRow).sha) }}</template>
                </span>
                <span
                  v-if="extra"
                  class="col-extra"
                >{{ extra(rowAt(index) as HistoryRow) }}</span>
              </template>
            </button>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.history-graph {
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
  border: 1px solid #d0d7de;
  outline: none;
  font-size: 12px;
}
.history-graph:focus-visible {
  border-color: #0969da;
}
.graph-title {
  display: flex;
  justify-content: space-between;
  padding: 4px 8px;
  background: #f6f8fa;
  font-weight: 600;
}
.row-count {
  font-weight: normal;
  color: #57606a;
}
.graph-search {
  display: flex;
  gap: 6px;
  align-items: center;
  padding: 4px 8px;
  border-bottom: 1px solid #d0d7de;
}
.graph-search input:first-child {
  flex: 1;
}
.graph-header,
.graph-row {
  display: flex;
  align-items: center;
  white-space: nowrap;
}
.graph-header {
  position: sticky;
  top: 0;
  z-index: 1;
  background: #fff;
  border-bottom: 1px solid #d0d7de;
  color: #57606a;
}
.graph-header > span {
  flex: none;
  position: relative;
  padding: 2px 4px;
  box-sizing: border-box;
}
.resize-handle {
  padding: 0;
  border: none;
  background: transparent;
  position: absolute;
  right: 0;
  top: 0;
  bottom: 0;
  width: 5px;
  cursor: col-resize;
}
.graph-viewport {
  flex: 1;
  overflow: scroll auto;
  position: relative;
  min-height: 0;
}
.graph-content {
  width: max-content;
  min-width: 100%;
}
.graph-spacer {
  position: relative;
}
.graph-line {
  position: absolute;
  left: 0;
  right: 0;
  top: 0;
  display: flex;
}
.col-check {
  flex: none;
  width: 22px;
  text-align: center;
}
.graph-row {
  position: relative;
  flex: 1;
  min-width: 0;
  height: 100%;
  cursor: default;
  padding: 0;
  border: none;
  background: transparent;
  font: inherit;
  color: inherit;
  text-align: left;
}
.graph-row > span {
  overflow: hidden;
  text-overflow: ellipsis;
  padding: 0 4px;
  box-sizing: border-box;
  flex: none;
}
.graph-row.selected {
  background: #ddf4ff;
}
.graph-row.compare-to {
  background: #fff8c5;
}
.graph-row.highlighted {
  outline: 1px dashed #0969da;
  outline-offset: -1px;
}
.graph-row.current {
  background: #fbefff;
  font-weight: 600;
}
.graph-row.hit .col-description {
  text-decoration: underline;
}
.graph-row.placeholder {
  color: #8c959f;
  font-style: italic;
}
.graph-row > .col-graph {
  padding: 0;
}
.col-extra {
  flex: none;
  width: 110px;
}
.ref-label,
.badge {
  display: inline-block;
  margin-right: 4px;
  padding: 0 4px;
  border-radius: 8px;
  font-size: 11px;
  line-height: 16px;
}
.ref-label.branch {
  background: #ddf4ff;
  color: #0550ae;
}
.ref-label.tag {
  background: #fff8c5;
  color: #7d4e00;
}
.badge {
  background: #eaeef2;
  color: #24292f;
}
.badge[data-badge='dropped'],
.badge[data-badge='deletions'] {
  background: #ffebe9;
  color: #a40e26;
}
.badge[data-badge='replacement'] {
  background: #dafbe1;
  color: #116329;
}
.badge[data-badge='edited'],
.badge[data-badge='manual'] {
  background: #fbefff;
  color: #6639ba;
}
</style>
