<script setup lang="ts">
import type { CommitDetail, CommitMetadataOverride } from '@shared/types';
import { computed } from 'vue';
import { formatTime } from '../../format';
import { usePlanStore } from '../../stores/plan';

const props = defineProps<{ detail: CommitDetail; origSha: string }>();

const plan = usePlanStore();
type Field = keyof CommitMetadataOverride;
const FIELDS: ReadonlyArray<{ key: Field; label: string }> = [
  { key: 'authorName', label: '作成者名' },
  { key: 'authorEmail', label: '作成者メール' },
  { key: 'authorDate', label: '作成日時' },
  { key: 'committerName', label: 'コミッター名' },
  { key: 'committerEmail', label: 'コミッターメール' },
  { key: 'committerDate', label: 'コミット日時' },
];
const override = computed<CommitMetadataOverride>(() => plan.draft?.commitEdits[props.origSha] ?? {});

/**
 * 1. 処理名: 予測値
 * 2. 処理概要: 項目に対応する予測コミットの値を返す。
 * 3. 実装理由: 未編集の項目にルール適用後の値を表示するため。
 * @param field 項目
 * @returns 予測値
 */
function predictedValue(field: Field): string {
  const detail = props.detail;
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
 * 2. 処理概要: 入力値をレシピの個別編集として記録する。
 * 3. 実装理由: 置換ルール適用後のメタデータを上書きするため。
 * @param field 項目
 * @param value 入力値
 */
function set(field: Field, value: string): void {
  if (value === displayValue(field)) return;
  const raw = field.endsWith('Date') ? toGitDate(value) : value;
  if (raw === currentValue(field)) return;
  plan.edit((recipe) => {
    recipe.commitEdits[props.origSha] = { ...override.value, [field]: raw };
  });
}

/**
 * 1. 処理名: 元の値へ戻す
 * 2. 処理概要: 選択中のコミットの個別編集をすべて取り除く。
 * 3. 実装理由: 個別編集を一括で取り消せるようにするため。
 */
function resetAll(): void {
  plan.edit((recipe) => {
    recipe.commitEdits = withoutCommit(recipe.commitEdits, props.origSha);
  });
}

const currentValue = (field: Field): string => override.value[field] ?? predictedValue(field);

/**
 * ローカル時刻の入力を Git 日時へ変換する。不正な値はレシピの検証に渡す。
 * @param input 入力値
 * @returns Git 日時または編集中の入力値
 */
function toGitDate(input: string): string {
  if (!/^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2}$/.test(input)) return input;
  const date = new Date(input.replaceAll('/', '-').replace(' ', 'T'));
  const seconds = date.getTime() / 1000;
  if (formatTime(seconds) !== input) return input;
  const offset = -date.getTimezoneOffset();
  const hours = String(Math.floor(Math.abs(offset) / 60)).padStart(2, '0');
  const minutes = String(Math.abs(offset) % 60).padStart(2, '0');
  return seconds + ' ' + (offset < 0 ? '-' : '+') + hours + minutes;
}

/**
 * 日時フィールドをローカル時刻で表示する。
 * @param field 項目
 * @returns 入力欄に表示する値
 */
function displayValue(field: Field): string {
  const value = currentValue(field);
  return field.endsWith('Date') && /^-?\d+ [+-]\d{4}$/.test(value) ? formatTime(Number.parseInt(value, 10)) : value;
}
const text = (event: Event): string => (event.target as HTMLInputElement).value;
</script>

<template>
  <div class="commit-edit">
    <label
      v-for="field in FIELDS"
      :key="field.key"
      :class="{ edited: override[field.key] !== undefined }"
    >{{ field.label }}
      <input
        type="text"
        :value="displayValue(field.key)"
        :placeholder="field.key.endsWith('Date') ? 'yyyy/mm/dd hh:mm:ss' : undefined"
        @change="set(field.key, text($event))"
      >
    </label>
    <label :class="{ edited: override.message !== undefined }">メッセージ
      <textarea
        :value="currentValue('message')"
        rows="6"
        data-testid="edit-message"
        @input="set('message', text($event))"
      />
    </label>
    <button
      type="button"
      :disabled="Object.keys(override).length === 0"
      @click="resetAll"
    >
      メタデータ編集を取り消す
    </button>
    <ul
      v-if="plan.issues.some((issue) => issue.target === origSha)"
      class="errors"
    >
      <li
        v-for="issue in plan.issues.filter((entry) => entry.target === origSha)"
        :key="issue.message"
      >
        {{ issue.message }}
      </li>
    </ul>
  </div>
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
.errors { color: #cf222e; }
.edited {
  color: #9a6700;
}
</style>
