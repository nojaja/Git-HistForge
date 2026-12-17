<script setup lang="ts">
import type { CommitDetail, CommitMetadataOverride } from '@shared/types';
import { computed, ref } from 'vue';
import { shortSha } from '../../format';
import { usePlanStore } from '../../stores/plan';

const props = defineProps<{ detail: CommitDetail | null }>();

const plan = usePlanStore();
const form = ref<HTMLElement | null>(null);
type Field = keyof CommitMetadataOverride;
const FIELDS: ReadonlyArray<{ key: Field; label: string }> = [
  { key: 'authorName', label: '作成者名' },
  { key: 'authorEmail', label: '作成者メール' },
  { key: 'authorDate', label: '作成日時（UNIX秒 ±hhmm）' },
  { key: 'committerName', label: 'コミッター名' },
  { key: 'committerEmail', label: 'コミッターメール' },
  { key: 'committerDate', label: 'コミット日時（UNIX秒 ±hhmm）' },
];
const override = computed<CommitMetadataOverride>(() =>
  props.detail ? (plan.draft?.commitEdits[props.detail.sha] ?? {}) : {},
);

/**
 * 1. 処理名: 元の値
 * 2. 処理概要: 項目に対応する元のコミットの値を返す。
 * 3. 実装理由: 未編集の項目に元の値を表示するため。
 * @param field 項目
 * @returns 元の値
 */
function original(field: Field): string {
  const detail = props.detail;
  if (!detail) return '';
  const values: Record<Field, string> = {
    authorName: detail.author.name,
    authorEmail: detail.author.email,
    authorDate: detail.author.date,
    committerName: detail.committer.name,
    committerEmail: detail.committer.email,
    committerDate: detail.committer.date,
    message: detail.message,
  };
  return values[field];
}

/**
 * 1. 処理名: コミットの個別編集を除く
 * 2. 処理概要: 指定したコミットを除いた個別編集の対応表を返す。
 * 3. 実装理由: 計算したキーの delete を使わずに編集を取り除くため。
 * @param edits 個別編集
 * @param sha 除くコミット
 * @returns 新しい対応表
 */
function withoutCommit(
  edits: Record<string, CommitMetadataOverride>,
  sha: string,
): Record<string, CommitMetadataOverride> {
  return Object.fromEntries(Object.entries(edits).filter(([key]) => key !== sha));
}

/**
 * 1. 処理名: 項目の編集
 * 2. 処理概要: 元の値と同じなら上書きを取り除き、違えば上書きとして記録する。項目が無くなったコミットは編集から外す。
 * 3. 実装理由: 元の値に戻したときに不要な上書きを残さないため。
 * @param field 項目
 * @param value 入力値
 */
function set(field: Field, value: string): void {
  const sha = props.detail?.sha;
  if (!sha) return;
  plan.edit((recipe) => {
    const others = Object.entries(recipe.commitEdits[sha] ?? {}).filter(([key]) => key !== field);
    const next: CommitMetadataOverride = Object.fromEntries(
      value === original(field) ? others : [...others, [field, value]],
    );
    recipe.commitEdits = withoutCommit(recipe.commitEdits, sha);
    if (Object.keys(next).length > 0) recipe.commitEdits[sha] = next;
  });
}

/**
 * 1. 処理名: 元の値へ戻す
 * 2. 処理概要: 選択中のコミットの個別編集をすべて取り除く。
 * 3. 実装理由: 個別編集を一括で取り消せるようにするため。
 */
function resetAll(): void {
  const sha = props.detail?.sha;
  if (!sha) return;
  plan.edit((recipe) => {
    recipe.commitEdits = withoutCommit(recipe.commitEdits, sha);
  });
}

/**
 * 1. 処理名: 入力欄へのフォーカス
 * 2. 処理概要: 最初の入力欄へフォーカスし、表示範囲へスクロールする。
 * 3. 実装理由: 「メタデータを編集」からすぐ入力を始められるようにするため。
 */
function focus(): void {
  const input = form.value?.querySelector<HTMLInputElement>('input');
  input?.focus();
  input?.scrollIntoView({ block: 'nearest' });
}

defineExpose({ focus });

const currentValue = (field: Field): string => override.value[field] ?? original(field);
const text = (event: Event): string => (event.target as HTMLInputElement).value;
</script>

<template>
  <div
    v-if="detail"
    ref="form"
    class="commit-edit"
  >
    <p>コミット {{ shortSha(detail.sha) }}</p>
    <label
      v-for="field in FIELDS"
      :key="field.key"
      :class="{ edited: override[field.key] !== undefined }"
    >{{ field.label }}
      <input
        type="text"
        :value="currentValue(field.key)"
        @change="set(field.key, text($event))"
      >
    </label>
    <label :class="{ edited: override.message !== undefined }">メッセージ
      <textarea
        :value="currentValue('message')"
        rows="6"
        data-testid="edit-message"
        @change="set('message', text($event))"
      />
    </label>
    <button
      type="button"
      @click="resetAll"
    >
      元の値に戻す
    </button>
  </div>
  <p v-else>
    履歴グラフでコミットを選択してください。
  </p>
</template>

<style scoped>
.commit-edit {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
label {
  display: flex;
  flex-direction: column;
  font-size: 12px;
}
.edited {
  color: #9a6700;
}
</style>
