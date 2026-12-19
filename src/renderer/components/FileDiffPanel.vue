<script setup lang="ts">
import type { ReplaceCondition } from '@shared/replace-pattern';
import type { FileContent, FileDiffRequest, FileReplacement, ReplacementRuleStep } from '@shared/types';
import { computed, defineAsyncComponent, ref, shallowRef, toRaw, watch } from 'vue';
import { call, errorMessage } from '../api';
import type { FileSearchResult, SearchableCommit } from '../file-search';
import { ruleBadgeLabel, shortSha } from '../format';
import FileSearchPanel from './plan/FileSearchPanel.vue';
import ReplacementBadges from './ReplacementBadges.vue';

const MonacoDiff = defineAsyncComponent(() => import('./MonacoDiff.vue'));

/** 変更ファイル一覧で選んだ読み取り専用差分。 */
export interface FileSelection {
  request: FileDiffRequest;
  replacement: boolean;
  allowExternal: boolean;
  originalPath?: string;
  commit?: SearchableCommit;
  label?: string;
  badges?: FileReplacement;
  replacementRequest?: FileDiffRequest;
  comparisonRequest?: FileDiffRequest;
  step?: ReplacementRuleStep;
}

const props = defineProps<{ selection: FileSelection | null; searchTools?: boolean; editablePlan?: boolean }>();
const emit = defineEmits<{ deleteFile: [path: string]; addRule: [condition: ReplaceCondition] }>();
const diff = shallowRef<FileContent | null>(null);
const highlights = shallowRef<FileSearchResult | null>(null);
const error = ref<string | null>(null);
const step = shallowRef<ReplacementRuleStep>();
const comparing = ref(false);
watch(() => props.selection, (selected) => {
  step.value = selected?.step;
  comparing.value = false;
}, { immediate: true });
const request = computed(() => {
  const selected = props.selection;
  if (!selected) return null;
  if (comparing.value && selected.comparisonRequest) return toRaw(selected.comparisonRequest);
  if (!step.value || !selected.replacementRequest) return toRaw(selected.request);
  return { ...toRaw(selected.replacementRequest), rule: toRaw(step.value) };
});
const displayRequest = computed(() => {
  const current = request.value;
  const paths = diff.value?.paths;
  return current && paths ? {
    ...current,
    before: { ...current.before, path: paths.before },
    after: { ...current.after, path: paths.after },
  } : current;
});
const baseLabel = computed(() => props.selection?.label ?? (props.selection?.replacement ? '置換差分' : '編集元の差分'));
const activeLabel = computed(() => {
  if (comparing.value) return '編集前後の差分';
  if (!step.value) return baseLabel.value;
  return ruleBadgeLabel(step.value.target === 'fileContent' ? '本文置換' : 'パス置換', [step.value.number]) + ' の差分';
});
const pathOnly = computed(() => {
  const selected = props.selection;
  return step.value?.target === 'filePath' || (selected?.replacement && selected.request.before.blob === selected.request.after.blob);
});
const deletePath = computed(() => {
  const selected = props.selection;
  if (!selected) return '';
  return selected.originalPath ?? (selected.request.before.blob === null ? selected.request.after.path : selected.request.before.path);
});

watch([request, () => props.selection], async ([currentRequest], _previous, onCleanup) => {
  diff.value = null;
  highlights.value = null;
  error.value = null;
  if (!currentRequest) return;
  let current = true;
  onCleanup(() => { current = false; });
  try {
    const loaded = await call('history:fileContent', currentRequest);
    if (current) diff.value = loaded;
  } catch (caught) {
    if (current) error.value = errorMessage(caught);
  }
}, { immediate: true });

const sizeText = (size: number | null): string => (size === null ? 'なし' : `${size.toLocaleString()} バイト`);

/** 現在の差分を外部ツールで開く。 */
async function openExternal(): Promise<void> {
  const current = request.value;
  if (!props.selection?.allowExternal || step.value || !current) return;
  try {
    await call('history:openExternalDiff', current);
  } catch (caught) {
    if (request.value === current) error.value = errorMessage(caught);
  }
}
</script>

<template>
  <section v-if="selection && displayRequest">
    <h4 class="file-title">
      <span v-if="displayRequest.before.path !== displayRequest.after.path">
        {{ displayRequest.before.path }} →
      </span>
      {{ displayRequest.after.path }}
      <button
        v-if="searchTools"
        type="button"
        data-testid="file-delete-search"
        @click="emit('deleteFile', deletePath)"
      >
        ファイル削除
      </button>
      <button
        v-if="selection.allowExternal && diff && !step"
        type="button"
        @click="openExternal"
      >
        外部ツールで開く
      </button>
    </h4>
    <div class="diff-options">
      <button
        v-if="selection.badges || selection.comparisonRequest"
        type="button"
        :aria-pressed="!step && !comparing"
        @click="step = undefined; comparing = false"
      >
        {{ baseLabel }}
      </button>
      <ReplacementBadges
        v-if="selection.badges"
        :replacement="selection.badges"
        :active="step"
        @select="step = $event; comparing = false"
      />
      <button
        v-if="selection.comparisonRequest"
        type="button"
        :aria-pressed="comparing"
        @click="comparing = true; step = undefined"
      >
        編集前後の差分
      </button>
      <strong
        role="status"
        data-testid="file-diff-kind"
      >{{ activeLabel }}</strong>
    </div>
    <FileSearchPanel
      v-if="searchTools"
      :request="displayRequest"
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
    <p v-if="pathOnly && diff">
      パスのみが変更されました。
    </p>
    <MonacoDiff
      v-if="diff?.kind === 'text'"
      :content="diff"
      :request="displayRequest"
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
.diff-options {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  margin-bottom: 8px;
}
.diff-summary {
  font-size: 12px;
  color: #57606a;
}
</style>
