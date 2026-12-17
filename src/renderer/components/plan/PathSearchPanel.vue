<script setup lang="ts">
import type { DeleteRule, PathSearchResult } from '@shared/types';
import { computed, ref } from 'vue';
import { call, errorMessage } from '../../api';

/** 1 回の検索で表示する件数の上限。 */
const SEARCH_LIMIT = 200;

const props = defineProps<{ rules: readonly DeleteRule[] }>();
const emit = defineEmits<{ add: [kind: DeleteRule['kind'], pattern: string] }>();

const query = ref('');
const result = ref<PathSearchResult | null>(null);
const error = ref<string | null>(null);
const searching = ref(false);

const registered = computed(() => new Set(props.rules.map((rule) => `${rule.kind}:${rule.pattern}`)));
const isGlob = computed(() => /[*?[\]{}]/.test(query.value.trim()));

/**
 * 1. 処理名: パスの検索
 * 2. 処理概要: 元の履歴に現れたファイルのパスを、検索語（部分一致または glob）で検索する。
 * 3. 実装理由: 履歴内の全ファイルから削除対象を探せるようにするため（docs/specs/gui-views.md 2.2）。
 * @returns 完了
 */
async function search(): Promise<void> {
  searching.value = true;
  error.value = null;
  try {
    result.value = await call('plan:searchPaths', { query: query.value, limit: SEARCH_LIMIT });
  } catch (caught) {
    result.value = null;
    error.value = errorMessage(caught);
  } finally {
    searching.value = false;
  }
}

const has = (kind: DeleteRule['kind'], pattern: string): boolean => registered.value.has(`${kind}:${pattern}`);
</script>

<template>
  <section class="path-search">
    <strong>履歴内のファイルを検索</strong>
    <form
      class="search-row"
      @submit.prevent="search"
    >
      <input
        v-model="query"
        type="text"
        placeholder="部分一致、または glob（例: **/*.key）"
        aria-label="履歴内のファイルを検索"
        data-testid="path-query"
      >
      <button
        type="submit"
        :disabled="searching"
        data-testid="path-search"
      >
        {{ searching ? '検索中…' : '検索' }}
      </button>
      <button
        v-if="isGlob"
        type="button"
        :disabled="has('glob', query.trim())"
        data-testid="add-glob-rule"
        @click="emit('add', 'glob', query.trim())"
      >
        この glob をルールに追加
      </button>
    </form>
    <p
      v-if="error"
      class="error"
    >
      {{ error }}
    </p>
    <template v-if="result">
      <p class="summary">
        {{ result.total }} 件{{ result.truncated ? `（先頭 ${result.paths.length} 件を表示）` : '' }}
      </p>
      <ul class="results">
        <li
          v-for="path in result.paths"
          :key="path"
          data-testid="path-result"
        >
          <code>{{ path }}</code>
          <button
            type="button"
            :disabled="has('path', path)"
            @click="emit('add', 'path', path)"
          >
            {{ has('path', path) ? '追加済み' : '削除ルールに追加' }}
          </button>
        </li>
      </ul>
    </template>
  </section>
</template>

<style scoped>
.path-search {
  margin-top: 12px;
  font-size: 12px;
}
.search-row {
  display: flex;
  gap: 6px;
  margin: 4px 0;
}
.search-row input {
  flex: 1;
}
.results {
  list-style: none;
  padding: 0;
  margin: 0;
  max-height: 240px;
  overflow: auto;
}
.results li {
  display: flex;
  justify-content: space-between;
  gap: 6px;
  padding: 1px 0;
}
.results code {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.summary {
  color: #57606a;
}
.error {
  color: #cf222e;
}
</style>
