<script setup lang="ts">
import { hasGlobWildcard } from '@shared/git-glob';
import type { DeleteRule, PathSearchRequest, PathSearchResult } from '@shared/types';
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import { call, errorMessage } from '../../api';

/** 1 回の検索で表示する件数の上限。 */
const SEARCH_LIMIT = 200;

const props = defineProps<{ rules: readonly DeleteRule[]; searchPath?: string | undefined }>();
const emit = defineEmits<{ add: [kind: DeleteRule['kind'], patterns: readonly string[]] }>();

const query = ref('');
const result = shallowRef<PathSearchResult | null>(null);
const allPaths = shallowRef<readonly string[] | null>(null);
const selected = ref(new Set<string>());
const error = ref<string | null>(null);
const searching = ref(false);
const exact = ref(false);
let currentRequest = 0;

const registered = computed(() => new Set(props.rules.map((rule) => `${rule.kind}:${rule.pattern}`)));
const glob = computed(() => !exact.value && hasGlobWildcard(query.value) ? query.value.trim() : null);
const has = (kind: DeleteRule['kind'], pattern: string): boolean => registered.value.has(`${kind}:${pattern}`);
const isNewPath = (path: string): boolean => !has('path', path);
const visiblePaths = computed(() => result.value?.paths.filter(isNewPath) ?? []);
const selectedPaths = computed(() => visiblePaths.value.filter((path) => selected.value.has(path)));
const canAddAll = computed(() => {
  if (!result.value?.total || searching.value) return false;
  if (glob.value) return !has('glob', glob.value);
  return allPaths.value?.some(isNewPath) ?? true;
});

/**
 * 入力を変更したときは以前の結果と選択を消し、処理中の応答を無効にする。
 */
function clearSearch(): void {
  currentRequest++;
  result.value = null;
  allPaths.value = null;
  selected.value = new Set();
  searching.value = false;
  error.value = null;
}

/**
 * 検索中の表示を管理し、最新の検索への応答だけを適用する。
 * @param request 検索語と取得上限
 * @param accept 現在の応答を反映する処理
 * @returns 検索完了
 */
async function fetchPaths(request: PathSearchRequest, accept: (found: PathSearchResult) => void): Promise<void> {
  const version = ++currentRequest;
  searching.value = true;
  error.value = null;
  try {
    const found = await call('plan:searchPaths', request);
    if (version === currentRequest) accept(found);
  } catch (caught) {
    if (version === currentRequest) error.value = errorMessage(caught);
  } finally {
    if (version === currentRequest) searching.value = false;
  }
}

/**
 * 1. 処理名: パスの検索
 * 2. 処理概要: 元の履歴に現れたファイルのパスを、検索語（部分一致または glob）で検索する。
 * 3. 実装理由: 履歴内の全ファイルから削除対象を探せるようにするため（docs/specs/gui-views.md 2.2）。
 * @returns 完了
 */
async function search(): Promise<void> {
  clearSearch();
  await fetchPaths({ query: query.value, limit: SEARCH_LIMIT, ...(exact.value ? { mode: 'exact' } : {}) }, (found) => {
    result.value = found;
    if (!found.truncated) allPaths.value = found.paths;
  });
}

/**
 * 完全一致パスをまとめて登録し、追加済みの行のチェックを外す。
 * @param paths 登録するパス
 */
function addExact(paths: readonly string[]): void {
  for (const path of paths) selected.value.delete(path);
  emit('add', 'path', paths);
}

/**
 * 検索に一致した全件を、glob なら検索条件1件、それ以外は完全一致パスとして追加する。
 * @returns 追加完了
 */
async function addAll(): Promise<void> {
  if (!result.value || !canAddAll.value) return;
  if (glob.value) {
    selected.value.clear();
    emit('add', 'glob', [glob.value]);
  } else if (allPaths.value) {
    addExact(allPaths.value.filter(isNewPath));
  } else {
    await fetchPaths({ query: query.value, limit: result.value.total }, (found) => {
      if (found.truncated) throw new Error('検索結果が変わりました。再検索してください。');
      allPaths.value = found.paths;
      addExact(found.paths.filter(isNewPath));
    });
  }
}

/**
 * 選択したパスを一括登録し、glob の一致全件を選んだ場合は検索条件を登録する。
 * @returns 追加完了
 */
async function addSelected(): Promise<void> {
  if (glob.value && selectedPaths.value.length === result.value?.total) {
    await addAll();
  } else {
    addExact(selectedPaths.value);
  }
}

watch(() => props.searchPath, (path) => {
  if (path === undefined) return;
  query.value = path;
  exact.value = true;
  void search();
}, { immediate: true });
onBeforeUnmount(clearSearch);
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
        placeholder="部分一致またはワイルドカード（例: **/*.key）"
        aria-label="履歴内のファイルを検索"
        data-testid="path-query"
        @input="exact = false; clearSearch()"
      >
      <button
        type="submit"
        :disabled="searching"
        data-testid="path-search"
      >
        {{ searching ? '検索中…' : '検索' }}
      </button>
      <button
        v-if="glob && !result?.total"
        type="button"
        :disabled="searching || has('glob', glob)"
        data-testid="add-glob-rule"
        @click="emit('add', 'glob', [glob])"
      >
        このワイルドカードを追加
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
      <div
        v-if="result.total"
        class="result-actions"
      >
        <button
          type="button"
          :disabled="searching || !visiblePaths.length"
          @click="selected = new Set(selectedPaths.length === visiblePaths.length ? [] : visiblePaths)"
        >
          {{ selectedPaths.length && selectedPaths.length === visiblePaths.length ? '選択を解除' : '表示中の未追加分を選択' }}
        </button>
        <button
          type="button"
          :disabled="searching || !selectedPaths.length || (glob !== null && selectedPaths.length === result.total && !canAddAll)"
          data-testid="add-selected-paths"
          @click="addSelected"
        >
          選択した {{ selectedPaths.length }} 件を追加
        </button>
        <button
          type="button"
          :disabled="!canAddAll"
          data-testid="add-all-paths"
          @click="addAll"
        >
          {{ glob ? `全 ${result.total} 件をワイルドカードで追加` : `全 ${result.total} 件を追加` }}
        </button>
      </div>
      <ul class="results">
        <li
          v-for="path in result.paths"
          :key="path"
          data-testid="path-result"
        >
          <label class="result-path">
            <input
              v-model="selected"
              type="checkbox"
              :value="path"
              :disabled="searching || !isNewPath(path)"
            >
            <code :title="path">{{ path }}</code>
          </label>
          <button
            type="button"
            :disabled="searching || !isNewPath(path)"
            @click="addExact([path])"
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
  flex-wrap: wrap;
  gap: 6px;
  margin: 4px 0;
}
.search-row input {
  flex: 1;
  min-width: 8em;
}
.result-actions,
.result-path {
  display: flex;
  align-items: center;
  gap: 6px;
}
.result-actions {
  flex-wrap: wrap;
  margin-bottom: 4px;
}
.result-path {
  min-width: 0;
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
.results button {
  flex-shrink: 0;
}
.summary {
  color: #57606a;
}
.error {
  color: #cf222e;
}
</style>
