<script setup lang="ts">
import type { CommitDetail, Correspondence, FileChangeEntry, FileDiff, HistorySide } from '@shared/types';
import { ref, watch } from 'vue';
import { call, errorMessage } from '../api';
import { shortSha } from '../format';
import DiffViewer from './DiffViewer.vue';

const props = defineProps<{
  viewId: number;
  side: HistorySide;
  index: number;
  /** 2コミット比較の比較元（Ctrl+クリックで選んだ行）。 */
  compareFrom: number | null;
  /** 対応比較に使う左側の行（比較表示時のみ）。 */
  correspondenceIndex: number | null;
}>();

const emit = defineEmits<{ close: [] }>();

const detail = ref<CommitDetail | null>(null);
const correspondence = ref<Correspondence | null>(null);
const compared = ref<FileChangeEntry[] | null>(null);
const diff = ref<FileDiff | null>(null);
const diffTarget = ref<{ entry: FileChangeEntry; sides: [HistorySide, HistorySide] } | null>(null);
const error = ref<string | null>(null);

/**
 * 1. 処理名: 詳細の読み込み
 * 2. 処理概要: コミット詳細、2コミット比較、対応比較を読み込む。
 * 3. 実装理由: 選択が変わるたびに詳細パネルを更新するため（docs/specs/gui-views.md 2.5.3）。
 * @returns 完了
 */
async function load(): Promise<void> {
  error.value = null;
  diff.value = null;
  diffTarget.value = null;
  try {
    detail.value = await call('history:detail', props.viewId, props.side, props.index);
    compared.value =
      props.compareFrom === null
        ? null
        : await call('history:compareRows', props.viewId, props.side, props.compareFrom, props.index);
    correspondence.value =
      props.correspondenceIndex === null
        ? null
        : await call('history:correspondence', props.viewId, props.correspondenceIndex);
  } catch (caught) {
    error.value = errorMessage(caught);
  }
}

watch(
  () => [props.viewId, props.side, props.index, props.compareFrom, props.correspondenceIndex],
  () => void load(),
  {
    immediate: true,
  },
);

/**
 * 1. 処理名: 差分の表示
 * 2. 処理概要: 変更ファイルの読み取り専用差分を読み込む。
 * 3. 実装理由: ファイルを選んだときに本文差分を表示するため。
 * @param entry 変更ファイル
 * @param sides 変更前・変更後の側（対応比較は左右をまたぐ）
 * @returns 完了
 */
async function showDiff(entry: FileChangeEntry, sides: [HistorySide, HistorySide]): Promise<void> {
  diffTarget.value = { entry, sides };
  try {
    diff.value = await call('history:fileDiff', request(entry, sides));
  } catch (caught) {
    error.value = errorMessage(caught);
  }
}

/**
 * 1. 処理名: 差分要求の組み立て
 * 2. 処理概要: 変更ファイルから差分の要求を作る。
 * 3. 実装理由: 本文差分と外部ツールで同じ要求を使うため。
 * @param entry 変更ファイル
 * @param sides 変更前・変更後の側
 * @returns 差分の要求
 */
function request(entry: FileChangeEntry, sides: [HistorySide, HistorySide]) {
  return {
    viewId: props.viewId,
    before: { side: sides[0], blob: entry.oldBlob, path: entry.oldPath ?? entry.path },
    after: { side: sides[1], blob: entry.newBlob, path: entry.path },
  };
}

/**
 * 1. 処理名: 外部ツールで開く
 * 2. 処理概要: 選択中のファイルの差分を git difftool で開く。
 * 3. 実装理由: 読み取り専用差分では足りない場合に利用者の差分ツールで確認するため。
 * @returns 完了
 */
async function openExternal(): Promise<void> {
  if (!diffTarget.value) return;
  try {
    await call('history:openExternalDiff', request(diffTarget.value.entry, diffTarget.value.sides));
  } catch (caught) {
    error.value = errorMessage(caught);
  }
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
      <strong>コミット詳細</strong>
      <button
        type="button"
        @click="emit('close')"
      >
        閉じる
      </button>
    </header>
    <p
      v-if="error"
      class="error"
    >
      {{ error }}
    </p>
    <section v-if="detail">
      <dl>
        <dt>SHA</dt>
        <dd>{{ detail.sha }}</dd>
        <dt>親</dt>
        <dd>{{ detail.parents.map(shortSha).join(', ') || '（ルート）' }}</dd>
        <dt>Author</dt>
        <dd>{{ detail.author.name }} &lt;{{ detail.author.email }}&gt; {{ detail.author.date }}</dd>
        <dt>Committer</dt>
        <dd>{{ detail.committer.name }} &lt;{{ detail.committer.email }}&gt; {{ detail.committer.date }}</dd>
        <dt>参照</dt>
        <dd>{{ detail.refs.join(', ') }}</dd>
      </dl>
      <pre class="message">{{ detail.message }}</pre>
      <h4>{{ compared ? '2コミット間の変更ファイル' : '変更ファイル' }}</h4>
      <ul class="files">
        <li
          v-for="entry in compared ?? detail.files"
          :key="entry.path"
        >
          <button
            type="button"
            @click="showDiff(entry, [side, side])"
          >
            <span class="status">{{ entry.status }}</span>
            {{ entry.oldPath ? `${entry.oldPath} → ` : '' }}{{ entry.path }}
            <span class="stat">{{ statLabel(entry) }}</span>
          </button>
        </li>
      </ul>
    </section>
    <p v-else-if="!error">
      予測グラフのコミット・空欄行には詳細がありません。
    </p>
    <section
      v-if="correspondence"
      data-testid="correspondence"
    >
      <h4>元コミットとの対応（{{ shortSha(correspondence.origSha) }} → {{ shortSha(correspondence.newSha) || 'なし' }}）</h4>
      <p v-if="correspondence.predicted">
        予測のため、メタデータ・本文の差分は表示できません。ルールの影響を受けるファイルのみ示します。
      </p>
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
            :disabled="correspondence.predicted"
            @click="showDiff(entry, ['left', 'right'])"
          >
            <span class="status">{{ entry.status }}</span> {{ entry.path }}
          </button>
        </li>
      </ul>
    </section>
    <section v-if="diff">
      <h4>
        {{ diffTarget?.entry.path }}
        <button
          type="button"
          @click="openExternal"
        >
          外部ツールで開く
        </button>
      </h4>
      <DiffViewer :diff="diff" />
    </section>
  </aside>
</template>

<style scoped>
.detail-panel {
  border-top: 1px solid #d0d7de;
  padding: 8px;
  overflow: auto;
  font-size: 12px;
  max-height: 45vh;
}
.detail-panel header {
  display: flex;
  justify-content: space-between;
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
.files button {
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
