<script setup lang="ts">
import type { ReplaceCondition } from '@shared/replace-pattern';
import type { FileContent, FileDiffRequest } from '@shared/types';
import { computed, shallowRef, watch } from 'vue';
import { errorMessage } from '../../api';
import { type FileSearchResult, highlightText, type SearchableCommit, searchFile } from '../../file-search';
import { newReplaceCondition } from '../../replace-condition';
import ReplaceConditionFields from './ReplaceConditionFields.vue';

const props = defineProps<{
  request: FileDiffRequest;
  content: FileContent | null;
  commit: SearchableCommit | undefined;
  loading: boolean;
  canAdd: boolean;
}>();
const emit = defineEmits<{ highlights: [result: FileSearchResult | null]; add: [condition: ReplaceCondition] }>();

const condition = shallowRef(newReplaceCondition());
const found = shallowRef<FileSearchResult | null>(null);
const error = shallowRef<string | null>(null);
const fields = computed(() => found.value?.fields.map((field) => ({ label: field.label, pieces: highlightText(field) })) ?? []);
const count = computed(() => {
  const result = found.value;
  return result ? result.before.length + result.after.length + result.fields.reduce((total, field) => total + field.matches.length, 0) : 0;
});

/** 現在の条件で本文と選択中のコミット情報を検索する。 */
function search(): void {
  error.value = null;
  try {
    found.value = searchFile(condition.value, props.request, props.content, props.commit);
  } catch (caught) {
    found.value = null;
    error.value = errorMessage(caught);
  }
  emit('highlights', found.value);
}

watch([condition, () => props.request, () => props.content], () => {
  found.value = null;
  error.value = null;
  emit('highlights', null);
}, { flush: 'sync' });
</script>

<template>
  <form
    class="file-search"
    aria-label="検索検証"
    @submit.prevent="search"
  >
    <strong>検索検証</strong>
    <ReplaceConditionFields v-model="condition">
      <template #actions>
        <button
          type="submit"
          :disabled="loading"
          data-testid="file-search-submit"
        >
          検索
        </button>
        <button
          v-if="canAdd"
          type="button"
          :disabled="count === 0"
          data-testid="add-file-search-rule"
          @click="emit('add', condition)"
        >
          追加
        </button>
      </template>
    </ReplaceConditionFields>
    <p
      v-if="error"
      role="alert"
      class="file-search-error"
    >
      {{ error }}
    </p>
    <p
      v-if="found"
      role="status"
      data-testid="file-search-count"
    >
      {{ count }}{{ found.truncated ? ' 以上' : '' }} 箇所
      <span v-if="found.before.length || found.after.length">（本文 変更前 {{ found.before.length }} / 変更後 {{ found.after.length }}）</span>
    </p>
    <dl
      v-if="fields.length"
      class="field-matches"
    >
      <template
        v-for="field in fields"
        :key="field.label"
      >
        <dt>{{ field.label }}</dt>
        <dd>
          <template
            v-for="(piece, index) in field.pieces"
            :key="index"
          >
            <mark v-if="piece.matched">{{ piece.text }}</mark><template v-else>
              {{ piece.text }}
            </template>
          </template>
        </dd>
      </template>
    </dl>
  </form>
</template>

<style scoped>
.file-search {
  display: grid;
  gap: 4px;
  margin: 0 0 10px;
  padding: 8px;
  border: 1px solid var(--border, #d0d7de);
}
.file-search p, .field-matches, .field-matches dd {
  margin: 0;
  font-size: 12px;
}
.file-search-error {
  color: var(--danger-fg, #cf222e);
}
.field-matches {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: 4px 8px;
  max-height: 160px;
  overflow: auto;
}
.field-matches dd {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.field-matches mark {
  background: #ffdf79;
}
.field-matches mark:empty {
  border-left: 2px solid #9a6700;
}
</style>
