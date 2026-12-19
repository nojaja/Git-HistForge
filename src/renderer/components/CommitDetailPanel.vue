<script setup lang="ts">
import type { CommitDetail, Correspondence, FileChangeEntry, HistorySide } from '@shared/types';
import { computed, ref, watch } from 'vue';
import { call, errorMessage } from '../api';
import { formatTime, shortSha } from '../format';
import FileDiffPanel, { type FileSelection } from './FileDiffPanel.vue';
import CommitMetadataEditor from './plan/CommitMetadataEditor.vue';
import ReplacementBadges from './ReplacementBadges.vue';
import SplitHandle from './SplitHandle.vue';

const props = withDefaults(defineProps<{
  viewId: number;
  side: HistorySide;
  index: number | null;
  title?: string;
  predicted?: boolean;
  externalFileView?: boolean;
  activeTab?: 'metadata' | 'files' | null;
  /** 2コミット比較の比較元（Ctrl+クリックで選んだ行）。 */
  compareFrom: number | null;
  /** 対応比較に使う左側の行（比較表示時のみ）。 */
  correspondenceIndex: number | null;
}>(), { title: '', predicted: false, externalFileView: false, activeTab: null });

const emit = defineEmits<{ selectFile: [selection: FileSelection] }>();

const detail = ref<CommitDetail | null>(null);
const editSha = computed(() => props.predicted ? detail.value?.origSha ?? null : null);
const correspondence = ref<Correspondence | null>(null);
const compared = ref<FileChangeEntry[] | null>(null);
type DiffEntry = Pick<FileChangeEntry, 'path' | 'oldPath' | 'oldBlob' | 'newBlob' | 'replacement'>;
const fileSelection = ref<FileSelection | null>(null);
const replacementSides: [HistorySide, HistorySide] = ['left', 'right'];
const otherReplacements = computed(() => detail.value?.otherReplacements ?? correspondence.value?.replacements ?? []);
const removedFiles = computed(() => detail.value?.removedFiles ?? correspondence.value?.files.filter((entry) => entry.recipeDeletion) ?? []);
const onlyRewriteFiles = ref(false);
const rewrittenPaths = computed(() => new Set(correspondence.value?.predicted ? [] : correspondence.value?.files.map((entry) => entry.path)));
const fileRows = computed(() => {
  const files = compared.value ?? detail.value?.files ?? [];
  return onlyRewriteFiles.value
    ? files.filter((entry) => entry.replacement || entry.recipeDeletion || rewrittenPaths.value.has(entry.path))
    : files;
});
const error = ref<string | null>(null);
const content = ref<HTMLElement | null>(null);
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

/**
 * 選んだファイルを詳細内または右ペインの差分ビューへ渡す。
 * @param entry 変更前後のファイル
 * @param sides 変更前・変更後の側
 * @param replacement 文字列置換前後の比較
 */
function showDiff(entry: DiffEntry, sides: [HistorySide, HistorySide], replacement = false): void {
  const revision = detail.value;
  const selected: FileSelection = {
    request: {
      viewId: props.viewId,
      before: { side: sides[0], blob: entry.oldBlob, path: entry.oldPath ?? entry.path },
      after: { side: sides[1], blob: entry.newBlob, path: entry.path },
    },
    replacement,
    allowExternal: !props.predicted && !replacement,
    originalPath: entry.replacement?.oldPath ?? entry.oldPath ?? entry.path,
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
        class="metadata-pane"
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
        class="files-pane"
      >
        <label class="rewrite-filter"><input
          v-model="onlyRewriteFiles"
          type="checkbox"
          data-testid="only-rewrite-files"
        >今回の変更のみ</label>
        <template v-if="detail">
          <h4>{{ compared ? '2コミット間の変更ファイル' : '変更ファイル' }}</h4>
          <ul class="files">
            <li
              v-for="entry in fileRows"
              :key="entry.path"
            >
              <button
                type="button"
                class="file-link"
                @click="showDiff(entry, [side, side])"
              >
                <span class="status">{{ entry.status }}</span>
                {{ entry.oldPath ? `${entry.oldPath} → ` : '' }}{{ entry.path }}
                <span class="stat">{{ statLabel(entry) }}</span>
              </button>
              <span
                v-if="entry.recipeDeletion"
                class="change-badge"
              >ファイル削除</span>
              <span
                v-else-if="rewrittenPaths.has(entry.path)"
                class="change-badge"
              >今回の変更</span>
              <ReplacementBadges
                v-if="entry.replacement"
                :replacement="entry.replacement"
                @select="showDiff(entry.replacement, replacementSides, true)"
              />
            </li>
          </ul>
        </template>
        <p v-if="correspondence?.predicted && !detail">
          このコミットはドロップ予定です。
        </p>
        <section v-if="otherReplacements.length">
          <h4>置換箇所</h4>
          <ul class="files">
            <li
              v-for="entry in otherReplacements"
              :key="JSON.stringify(entry)"
            >
              <button
                type="button"
                class="file-link"
                @click="showDiff(entry, replacementSides, true)"
              >
                {{ entry.oldPath === entry.path ? entry.path : entry.oldPath + ' → ' + entry.path }}
              </button>
              <ReplacementBadges
                :replacement="entry"
                @select="showDiff(entry, replacementSides, true)"
              />
            </li>
          </ul>
        </section>
        <section v-if="removedFiles.length">
          <h4>削除対象</h4>
          <ul class="files">
            <li
              v-for="entry in removedFiles"
              :key="entry.path"
            >
              <button
                type="button"
                class="file-link"
                @click="showDiff(entry, replacementSides)"
              >
                {{ entry.path }}
              </button>
              <span class="change-badge">ファイル削除</span>
            </li>
          </ul>
        </section>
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
          <ul class="files">
            <li
              v-for="entry in correspondence.files"
              :key="entry.path"
            >
              <button
                type="button"
                class="file-link"
                @click="showDiff(entry, ['left', 'right'])"
              >
                <span class="status">{{ entry.status }}</span> {{ entry.path }}
              </button>
              <span class="change-badge">今回の変更</span>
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
  border-radius: 8px;
  color: #a40e26;
  background: #ffebe9;
}
.rewrite-filter {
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
.files {
  list-style: none;
  padding: 0;
  margin: 0;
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
