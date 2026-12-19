<script setup lang="ts">
import type { ReplaceCondition } from '@shared/replace-pattern';

const model = defineModel<ReplaceCondition>({ required: true });
type Target = keyof ReplaceCondition['targets'];
const TARGETS: ReadonlyArray<{ key: Target; label: string }> = [
  { key: 'fileContent', label: '本文' },
  { key: 'filePath', label: 'パス' },
  { key: 'commitMessage', label: 'メッセージ' },
  { key: 'authorCommitter', label: '作成者・コミッター' },
];

/**
 * 検索条件を更新する。
 * @param patch 更新する項目
 */
function update(patch: Partial<ReplaceCondition>): void {
  model.value = { ...model.value, ...patch };
}

/**
 * ファイルの glob を設定する。空欄なら絞り込みを解除する。
 * @param event 入力イベント
 */
function setGlob(event: Event): void {
  const condition = { ...model.value };
  const value = text(event);
  if (value) condition.fileGlobFilter = value;
  else delete condition.fileGlobFilter;
  model.value = condition;
}

const text = (event: Event): string => (event.target as HTMLInputElement).value;
const checked = (event: Event): boolean => (event.target as HTMLInputElement).checked;
</script>

<template>
  <div class="row">
    <slot name="prefix" />
    <input
      type="text"
      :value="model.pattern"
      placeholder="検索"
      aria-label="検索パターン"
      data-testid="replace-pattern"
      @input="update({ pattern: text($event) })"
    >
    <slot name="actions" />
  </div>
  <div class="row options">
    <label><input
      type="checkbox"
      :checked="model.isRegex"
      @change="update({ isRegex: checked($event) })"
    >正規表現</label>
    <label><input
      type="checkbox"
      :checked="model.caseSensitive"
      @change="update({ caseSensitive: checked($event) })"
    >大小区別</label>
    <label
      v-for="target in TARGETS"
      :key="target.key"
    ><input
      type="checkbox"
      :checked="model.targets[target.key]"
      @change="update({ targets: { ...model.targets, [target.key]: checked($event) } })"
    >{{ target.label }}</label>
    <input
      type="text"
      :value="model.fileGlobFilter ?? ''"
      placeholder="対象ファイル（glob）"
      aria-label="対象ファイル（glob）"
      @input="setGlob"
    >
    <slot name="options" />
  </div>
</template>

<style scoped>
.row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}
.options {
  font-size: 12px;
  margin-top: 4px;
}
</style>
