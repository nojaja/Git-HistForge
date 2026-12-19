<script setup lang="ts">
import type { ReplaceCondition } from '@shared/replace-pattern';
import type { FileContent, FileDiffRequest } from '@shared/types';
import { computed, defineAsyncComponent, ref, shallowRef, toRaw, watch } from 'vue';
import { call, errorMessage } from '../api';
import type { FileSearchResult, SearchableCommit } from '../file-search';
import { shortSha } from '../format';
import FileSearchPanel from './plan/FileSearchPanel.vue';

const MonacoDiff = defineAsyncComponent(() => import('./MonacoDiff.vue'));

/** 変更ファイル一覧で選んだ読み取り専用差分。 */
export interface FileSelection {
  request: FileDiffRequest;
  replacement: boolean;
  allowExternal: boolean;
  originalPath?: string;
  commit?: SearchableCommit;
}

const props = defineProps<{ selection: FileSelection | null; searchTools?: boolean; editablePlan?: boolean }>();
const emit = defineEmits<{ deleteFile: [path: string]; addRule: [condition: ReplaceCondition] }>();
const diff = shallowRef<FileContent | null>(null);
const highlights = shallowRef<FileSearchResult | null>(null);
const error = ref<string | null>(null);
const pathOnly = computed(() => {
  const selected = props.selection;
  return selected?.replacement && selected.request.before.blob === selected.request.after.blob;
});
const deletePath = computed(() => {
  const selected = props.selection;
  if (!selected) return '';
  return selected.originalPath ?? (selected.request.before.blob === null ? selected.request.after.path : selected.request.before.path);
});

watch(() => props.selection, async (selected, _previous, onCleanup) => {
  diff.value = null;
  highlights.value = null;
  error.value = null;
  if (!selected) return;
  let current = true;
  onCleanup(() => { current = false; });
  try {
    const loaded = await call('history:fileContent', toRaw(selected.request));
    if (current) diff.value = loaded;
  } catch (caught) {
    if (current) error.value = errorMessage(caught);
  }
}, { immediate: true });

const sizeText = (size: number | null): string => (size === null ? 'なし' : `${size.toLocaleString()} バイト`);

/** 現在の差分を外部ツールで開く。 */
async function openExternal(): Promise<void> {
  const selected = props.selection;
  if (!selected?.allowExternal) return;
  try {
    await call('history:openExternalDiff', toRaw(selected.request));
  } catch (caught) {
    if (props.selection === selected) error.value = errorMessage(caught);
  }
}
</script>

<template>
  <section v-if="selection">
    <h4 class="file-title">
      <span v-if="selection.replacement">置換差分</span>
      <span v-if="selection.request.before.path !== selection.request.after.path">
        {{ selection.request.before.path }} →
      </span>
      {{ selection.request.after.path }}
      <button
        v-if="searchTools"
        type="button"
        data-testid="file-delete-search"
        @click="emit('deleteFile', deletePath)"
      >
        ファイル削除
      </button>
      <button
        v-if="selection.allowExternal && diff"
        type="button"
        @click="openExternal"
      >
        外部ツールで開く
      </button>
    </h4>
    <FileSearchPanel
      v-if="searchTools"
      :request="selection.request"
      :content="diff"
      :commit="selection.commit"
      :loading="!diff && !error"
      :can-add="editablePlan ?? false"
      @highlights="highlights = $event"
      @add="emit('addRule', $event)"
    />
    <p
      v-if="error"
      role="alert"
    >
      {{ error }}
    </p>
    <p v-if="pathOnly">
      パスのみが変更されました。
    </p>
    <MonacoDiff
      v-if="diff?.kind === 'text'"
      :content="diff"
      :request="selection.request"
      :highlights="highlights"
    />
    <p
      v-else-if="diff"
      class="diff-summary"
      data-testid="diff-summary"
    >
      {{ diff.kind === 'binary' ? 'バイナリファイルのため本文差分は表示しません。' : '1 MiB を超えるため本文差分は表示しません。' }}
      変更前: {{ sizeText(diff.oldSize) }}（{{ shortSha(diff.oldBlob) || 'なし' }}） /
      変更後: {{ sizeText(diff.newSize) }}（{{ shortSha(diff.newBlob) || 'なし' }}）
    </p>
    <p v-else-if="!error">
      差分を読み込み中…
    </p>
  </section>
  <p v-else>
    変更ファイルを選択してください。
  </p>
</template>

<style scoped>
.file-title {
  overflow-wrap: anywhere;
}
.diff-summary {
  font-size: 12px;
  color: #57606a;
}
</style>
