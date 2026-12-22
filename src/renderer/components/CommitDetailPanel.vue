<script setup lang="ts">
import type { CommitDetail, Correspondence, FileChangeEntry, FileDiffRequest, FileReplacement, HistorySide, ReplacementRuleStep } from '@shared/types';
import { computed, ref, useId, watch } from 'vue';
import { call, errorMessage } from '../api';
import { formatTime, shortSha } from '../format';
import FileDiffPanel, { type FileSelection } from './FileDiffPanel.vue';
import FileTree from './FileTree.vue';
import CommitMetadataEditor from './plan/CommitMetadataEditor.vue';
import ReplacementBadges from './ReplacementBadges.vue';
import SplitHandle from './SplitHandle.vue';

const props = withDefaults(defineProps<{
  viewId: number;
  side: HistorySide;
  index: number | null;
  title?: string;
  predicted?: boolean;
  integrated?: boolean;
  externalFileView?: boolean;
  activeTab?: 'metadata' | 'files' | null;
  /** 2コミット比較の比較元（Ctrl+クリックで選んだ行）。 */
  compareFrom: number | null;
  /** 対応比較に使う左側の行（比較表示時のみ）。 */
  correspondenceIndex: number | null;
}>(), { title: '', predicted: false, integrated: false, externalFileView: false, activeTab: null });

const emit = defineEmits<{ selectFile: [selection: FileSelection] }>();

const detail = ref<CommitDetail | null>(null);
const editSha = computed(() => props.predicted ? detail.value?.origSha ?? null : null);
const correspondence = ref<Correspondence | null>(null);
const compared = ref<FileChangeEntry[] | null>(null);
type DiffEntry = Pick<FileChangeEntry, 'path' | 'oldPath' | 'oldBlob' | 'newBlob'>;
const fileSelection = ref<FileSelection | null>(null);
const selectedPath = ref<string | null>(null);
const fileFilter = ref<'rewrite' | 'source' | 'all'>('source');
watch(() => props.integrated, (integrated) => {
  if (integrated && fileFilter.value === 'rewrite') fileFilter.value = 'source';
});
const fileFilterName = useId();
const snapshot = ref<FileChangeEntry[] | null>(null);
const treeError = ref<string | null>(null);
const baseFiles = computed(() => compared.value ?? detail.value?.sourceFiles ?? detail.value?.files ?? []);
const originalEntries = computed(() => new Map(baseFiles.value.map((entry) => [entry.path, entry])));
const originalSide = computed(() =>
  compared.value || (props.side === 'right' && !detail.value?.sourceFiles) ? props.side : 'left',
);
const originalLabel = computed(() => {
  if (compared.value) return '2コミット間の差分';
  return originalSide.value === 'left' ? '編集元の差分' : '編集後の差分';
});
const correspondenceFiles = computed(() => new Map(
  correspondence.value?.predicted ? [] : correspondence.value?.files.map((entry) => [entry.path, entry]),
));
const rewriteFiles = computed(() => {
  const removed = detail.value?.removedFiles ?? correspondence.value?.files.filter((entry) => entry.recipeDeletion) ?? [];
  const replaced = detail.value?.otherReplacements ?? correspondence.value?.replacements ?? [];
  const rows = new Map(replaced.map((replacement) => [replacement.oldPath, replacementEntry(replacement)]));
  for (const entry of [...correspondenceFiles.value.values(), ...removed]) rows.set(entry.path, entry);
  for (const entry of [...baseFiles.value, ...(detail.value?.files ?? [])]) {
    if (entry.replacement || entry.recipeDeletion) rows.set(entry.replacement?.oldPath ?? entry.path, entry);
  }
  return rows;
});
const fileRows = computed(() => {
  if (fileFilter.value === 'all') return snapshot.value ?? [];
  if (fileFilter.value === 'rewrite') return [...rewriteFiles.value.values()];
  return baseFiles.value;
});
const error = ref<string | null>(null);
const content = ref<HTMLElement | null>(null);
const metadataPane = ref<HTMLElement | null>(null);
const filesPane = ref<HTMLElement | null>(null);
const metadataScroll = defineModel<{ top: number; left: number }>('metadataScroll', { default: () => ({ top: 0, left: 0 }) });
const filesScroll = defineModel<{ top: number; left: number }>('filesScroll', { default: () => ({ top: 0, left: 0 }) });
watch([metadataPane, filesPane, () => props.activeTab, detail, fileRows], () => {
  if (props.activeTab !== 'files') metadataPane.value?.scrollTo(metadataScroll.value);
  if (props.activeTab !== 'metadata') filesPane.value?.scrollTo(filesScroll.value);
}, { flush: 'post' });

/**
 * 1. 処理名: 中央ペインのスクロール位置
 * 2. 処理概要: 変更後の縦横位置を保持する。
 * 3. 実装理由: 選択中のペインのスクロールを復元するため。
 * @param event スクロールイベント
 * @returns 縦横の位置
 */
function panePosition(event: Event) {
  const element = event.currentTarget as HTMLElement;
  return { top: element.scrollTop, left: element.scrollLeft };
}
const DEFAULT_METADATA_RATIO = 0.55;
const metadataRatio = ref(DEFAULT_METADATA_RATIO);
let metadataOrigin = DEFAULT_METADATA_RATIO;
const MIN_METADATA_RATIO = 0.2;
const MAX_METADATA_RATIO = 0.8;

/**
 * コミット詳細と変更ファイルの間の仕切りを上下に動かす。
 * @param delta 移動量（px）
 * @param origin 移動開始位置の比率
 */
function resizeMetadata(delta: number, origin = metadataRatio.value): void {
  const height = content.value?.clientHeight ?? 0;
  if (height <= 0) return;
  metadataRatio.value = Math.min(MAX_METADATA_RATIO, Math.max(MIN_METADATA_RATIO, origin + delta / height));
}

/**
 * 1. 処理名: 詳細の読み込み
 * 2. 処理概要: コミット詳細、2コミット比較、対応比較を読み込む。
 * 3. 実装理由: 選択が変わるたびに詳細パネルを更新するため（docs/specs/gui-views.md 2.5.3）。
 * @param isCurrent 要求がまだ有効かを判定する関数
 * @returns 完了
 */
async function load(isCurrent: () => boolean): Promise<void> {
  error.value = null;
  fileSelection.value = null;
  selectedPath.value = null;
  const { viewId, index, side, compareFrom, correspondenceIndex } = props;
  if (index === null) {
    detail.value = null;
    compared.value = null;
    correspondence.value = null;
    return;
  }
  try {
    const [nextDetail, nextCompared, nextCorrespondence] = await Promise.all([
      call('history:detail', viewId, side, index),
      compareFrom === null ? null : call('history:compareRows', viewId, side, compareFrom, index),
      correspondenceIndex === null ? null : call('history:correspondence', viewId, correspondenceIndex),
    ]);
    if (!isCurrent()) return;
    detail.value = nextDetail;
    compared.value = nextCompared;
    correspondence.value = nextCorrespondence;
  } catch (caught) {
    if (isCurrent()) error.value = errorMessage(caught);
  }
}

watch(
  () => [props.viewId, props.side, props.index, props.compareFrom, props.correspondenceIndex],
  ([, side, index], previous, onCleanup) => {
    if (previous && (previous[1] !== side || previous[2] !== index)) {
      detail.value = null;
      compared.value = null;
      correspondence.value = null;
    }
    let current = true;
    onCleanup(() => { current = false; });
    void load(() => current);
  },
  {
    immediate: true,
  },
);

watch(
  () => [fileFilter.value, props.viewId, props.side, props.index, props.activeTab] as const,
  async ([filter, viewId, side, index, tab], _previous, onCleanup) => {
    snapshot.value = null;
    treeError.value = null;
    if (filter !== 'all' || index === null || tab === 'metadata') return;
    let current = true;
    onCleanup(() => { current = false; });
    try {
      const files = await call('history:treeFiles', viewId, side, index);
      if (current) snapshot.value = files;
    } catch (caught) {
      if (current) treeError.value = errorMessage(caught);
    }
  },
  { immediate: true },
);

/**
 * 親との差分に現れない置換を一覧に載せる。
 * @param replacement 置換前後
 * @returns 置換を持つファイル行
 */
function replacementEntry(replacement: FileReplacement): FileChangeEntry {
  return {
    ...replacement, status: replacement.oldPath === replacement.path ? 'M' : 'R',
    added: null, deleted: null, replacement,
  };
}

/**
 * ビュー内の blob を使う差分要求を組み立てる。
 * @param entry 変更前後のファイル
 * @param before 変更前の側
 * @param after 変更後の側
 * @returns ファイルの読み出し要求
 */
function diffRequest(entry: DiffEntry, before: HistorySide, after = before): FileDiffRequest {
  return {
    viewId: props.viewId,
    before: { side: before, blob: entry.oldBlob, path: entry.oldPath ?? entry.path },
    after: { side: after, blob: entry.newBlob, path: entry.path },
  };
}

/**
 * 対応する編集元の変更か、断面に存在するファイルを選ぶ。
 * @param entry 一覧で選択したファイル
 * @returns ファイル内容の表示対象
 */
function fileRequest(entry: FileChangeEntry): Pick<FileSelection, 'request' | 'label'> {
  const path = entry.replacement?.oldPath ?? entry.path;
  const source = originalEntries.value.get(path);
  if (source && (fileFilter.value !== 'all' || source.newBlob !== null)) {
    return { request: diffRequest(source, originalSide.value), label: originalLabel.value };
  }
  if (fileFilter.value === 'all') return { request: diffRequest(entry, props.side), label: '断面のファイル内容' };
  if (entry.replacement || entry.recipeDeletion) {
    const blob = entry.replacement?.oldBlob ?? entry.oldBlob;
    return { request: diffRequest({ path, oldPath: null, oldBlob: blob, newBlob: blob }, 'left'), label: '編集元の差分（変更なし）' };
  }
  return { request: diffRequest(entry, 'left', 'right'), label: '編集前後の差分' };
}

/**
 * 選んだファイルを詳細内または右ペインの差分ビューへ渡す。
 * @param entry 一覧で選んだファイル
 * @param step 最初に表示する置換ルール
 */
function showDiff(entry: FileChangeEntry, step?: ReplacementRuleStep): void {
  selectedPath.value = entry.path;
  const revision = detail.value;
  const actual = correspondenceFiles.value.get(entry.path);
  const selected: FileSelection = {
    ...fileRequest(entry),
    replacement: false,
    allowExternal: !props.predicted,
    originalPath: entry.replacement?.oldPath ?? entry.oldPath ?? entry.path,
    ...(entry.replacement
      ? { badges: entry.replacement, replacementRequest: diffRequest(entry.replacement, 'left', 'right') }
      : {}),
    ...(step ? { step } : {}),
    ...(actual ? { comparisonRequest: diffRequest(actual, 'left', 'right') } : {}),
    ...(revision ? { commit: { author: revision.author, committer: revision.committer, message: revision.message } } : {}),
  };
  if (props.externalFileView) emit('selectFile', selected);
  else fileSelection.value = selected;
}

const statLabel = (entry: FileChangeEntry): string =>
  entry.added === null ? '' : `+${entry.added} -${entry.deleted ?? 0}`;
</script>

<template>
  <aside
    class="detail-panel"
    data-testid="detail-panel"
  >
    <header>
      <strong>コミット詳細{{ title ? '（' + title + '）' : '' }}</strong>
    </header>
    <slot name="actions" />
    <p
      v-if="error"
      class="error"
    >
      {{ error }}
    </p>
    <div
      v-if="detail || correspondence"
      ref="content"
      class="detail-content"
      :style="detail && !activeTab ? { gridTemplateRows: `minmax(0, ${metadataRatio}fr) auto minmax(0, ${1 - metadataRatio}fr)` } : undefined"
    >
      <section
        v-if="detail"
        v-show="activeTab !== 'files'"
        ref="metadataPane"
        class="metadata-pane"
        @scroll="metadataScroll = panePosition($event)"
      >
        <dl>
          <dt>SHA</dt>
          <dd>{{ detail.sha }}</dd>
          <dt>親</dt>
          <dd>{{ detail.parents.map(shortSha).join(', ') || '（ルート）' }}</dd>
          <template v-if="!editSha">
            <dt>Author</dt>
            <dd>{{ detail.author.name }} &lt;{{ detail.author.email }}&gt; {{ formatTime(Number.parseInt(detail.author.date, 10)) }}</dd>
            <dt>Committer</dt>
            <dd>{{ detail.committer.name }} &lt;{{ detail.committer.email }}&gt; {{ formatTime(Number.parseInt(detail.committer.date, 10)) }}</dd>
          </template>
          <dt>参照</dt>
          <dd>{{ detail.refs.join(', ') }}</dd>
        </dl>
        <CommitMetadataEditor
          v-if="editSha"
          :key="editSha"
          :detail="detail"
          :orig-sha="editSha"
        />
        <pre
          v-else
          class="message"
        >{{ detail.message }}</pre>
      </section>
      <SplitHandle
        v-if="detail && !activeTab"
        orientation="horizontal"
        label="コミット詳細と変更ファイルの高さを調整"
        :value="metadataRatio * 100"
        :min="MIN_METADATA_RATIO * 100"
        :max="MAX_METADATA_RATIO * 100"
        @resize="resizeMetadata"
        @drag-start="metadataOrigin = metadataRatio"
        @drag="(delta) => resizeMetadata(delta, metadataOrigin)"
        @reset="metadataRatio = DEFAULT_METADATA_RATIO"
      />
      <section
        v-show="activeTab !== 'metadata'"
        ref="filesPane"
        class="files-pane"
        @scroll="filesScroll = panePosition($event)"
      >
        <fieldset class="file-filters">
          <legend>ファイルの表示範囲</legend>
          <label v-if="!integrated"><input
            v-model="fileFilter"
            type="radio"
            :name="fileFilterName"
            value="rewrite"
            data-testid="only-rewrite-files"
          >今回の変更のみ</label>
          <label><input
            v-model="fileFilter"
            type="radio"
            :name="fileFilterName"
            value="source"
            data-testid="only-source-files"
          >{{ integrated ? 'このコミットの変更' : '編集元の変更のみ' }}</label>
          <label><input
            v-model="fileFilter"
            type="radio"
            :name="fileFilterName"
            value="all"
            data-testid="all-files"
          >全ファイル</label>
        </fieldset>
        <h4 v-if="compared && fileFilter === 'source'">
          2コミット間の変更ファイル
        </h4>
        <p
          v-if="treeError"
          role="alert"
        >
          {{ treeError }}
        </p>
        <p
          v-else-if="fileFilter === 'all' && snapshot === null"
          role="status"
        >
          全ファイルを読み込み中…
        </p>
        <p v-else-if="!fileRows.length">
          表示するファイルがありません。
        </p>
        <FileTree
          v-else
          :files="fileRows"
          :selected-path="selectedPath"
          @select="showDiff"
        >
          <template #default="{ entry, basename, badgeTabIndex }">
            <button
              type="button"
              class="file-link"
              tabindex="-1"
              :title="entry.oldPath ? entry.oldPath + ' → ' + entry.path : entry.path"
            >
              <span
                v-if="entry.status"
                class="status"
              >{{ entry.status }}</span>
              {{ basename }}
              <span
                v-if="entry.added !== null"
                class="stat"
              >{{ statLabel(entry) }}</span>
            </button>
            <button
              v-if="entry.recipeDeletion"
              type="button"
              :tabindex="badgeTabIndex"
              class="change-badge"
            >
              ファイル削除
            </button>
            <ReplacementBadges
              v-if="entry.replacement"
              :replacement="entry.replacement"
              :tabindex="badgeTabIndex"
              @select="(step) => showDiff(entry, step)"
            />
          </template>
        </FileTree>
        <p v-if="correspondence?.predicted && !detail">
          このコミットはドロップ予定です。
        </p>
        <section
          v-if="correspondence && !correspondence.predicted"
          data-testid="correspondence"
        >
          <h4>元コミットとの対応（{{ shortSha(correspondence.origSha) }} → {{ shortSha(correspondence.newSha) || 'なし' }}）</h4>
          <ul>
            <li
              v-for="item in correspondence.metadata"
              :key="item.field"
            >
              {{ item.field }}: <del>{{ item.before }}</del> → <ins>{{ item.after }}</ins>
            </li>
          </ul>
        </section>
        <FileDiffPanel
          v-if="fileSelection"
          :selection="fileSelection"
        />
      </section>
    </div>
    <p v-else-if="!error">
      対応するコミットがありません。
    </p>
  </aside>
</template>

<style scoped>
.detail-panel {
  display: flex;
  flex-direction: column;
  box-sizing: border-box;
  border-top: 1px solid #d0d7de;
  padding: 8px;
  min-height: 0;
  font-size: 12px;
}
.detail-panel header {
  display: flex;
  justify-content: space-between;
}
.detail-content {
  display: grid;
  flex: 1;
  min-height: 0;
}
.metadata-pane,
.files-pane {
  min-width: 0;
  overflow: auto;
}
.files-pane > h4 {
  margin: 6px 0;
}
.change-badge {
  display: inline-block;
  margin-left: 4px;
  padding: 0 6px;
  border: 0;
  border-radius: 8px;
  color: #a40e26;
  background: #ffebe9;
  font: inherit;
  cursor: pointer;
}
.file-filters {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 10px;
  border: 0;
  padding: 0;
  margin: 0 0 6px;
  min-inline-size: 0;
}
.file-filters legend {
  position: absolute;
  clip-path: inset(50%);
}
.file-filters label {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
dl {
  display: grid;
  grid-template-columns: max-content 1fr;
  gap: 2px 8px;
  margin: 4px 0;
}
dt {
  color: #57606a;
}
dd {
  margin: 0;
  word-break: break-all;
}
.message {
  white-space: pre-wrap;
  background: #f6f8fa;
  padding: 4px;
  margin: 4px 0;
}
.file-link {
  background: none;
  border: none;
  text-align: left;
  cursor: pointer;
  padding: 1px 0;
  font: inherit;
}
.status {
  display: inline-block;
  width: 1.5em;
  font-weight: 600;
}
.stat {
  color: #57606a;
  margin-left: 6px;
}
.error {
  color: #cf222e;
}
</style>
