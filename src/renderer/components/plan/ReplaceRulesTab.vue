<script setup lang="ts">
import type { ReplaceRule } from '@shared/types';
import { computed } from 'vue';
import { usePlanStore } from '../../stores/plan';

const plan = usePlanStore();
const rules = computed(() => plan.draft?.replaceRules ?? []);
type Target = keyof ReplaceRule['targets'];
const TARGETS: ReadonlyArray<{ key: Target; label: string }> = [
  { key: 'fileContent', label: '本文' },
  { key: 'filePath', label: 'パス' },
  { key: 'commitMessage', label: 'メッセージ' },
  { key: 'authorCommitter', label: '作成者・コミッター' },
];

/**
 * 1. 処理名: ルールの変更
 * 2. 処理概要: 指定したルールを下書き上で変更する。
 * 3. 実装理由: 変更をすべて下書き（未保存）として扱うため（docs/specs/gui-views.md 2.2）。
 * @param index ルールの位置
 * @param change 変更
 */
function update(index: number, change: (rule: ReplaceRule) => void): void {
  plan.edit((recipe) => {
    const rule = recipe.replaceRules[index];
    if (rule) change(rule);
  });
}

/**
 * 1. 処理名: ルールの追加
 * 2. 処理概要: 空の置換ルールを末尾に加える。
 * 3. 実装理由: 新しい置換ルールを登録するため。
 */
function add(): void {
  plan.edit((recipe) => {
    recipe.replaceRules.push({
      id: `replace-${crypto.randomUUID().slice(0, 8)}`,
      enabled: true,
      pattern: '',
      replacement: '',
      isRegex: false,
      caseSensitive: true,
      targets: { fileContent: true, filePath: false, commitMessage: false, authorCommitter: false },
    });
  });
}

/**
 * 1. 処理名: ルールの移動
 * 2. 処理概要: ルールの適用順を1つ上下へ入れ替える。
 * 3. 実装理由: 置換ルールは上から順に適用されるため。
 * @param index ルールの位置
 * @param offset -1 で上、1 で下
 */
function move(index: number, offset: number): void {
  plan.edit((recipe) => {
    const [rule] = recipe.replaceRules.splice(index, 1);
    if (rule) recipe.replaceRules.splice(index + offset, 0, rule);
  });
}

/**
 * 1. 処理名: ルールの削除
 * 2. 処理概要: 指定したルールを下書きから取り除く。
 * 3. 実装理由: 不要になった置換ルールを消すため。
 * @param index ルールの位置
 */
function remove(index: number): void {
  plan.edit((recipe) => {
    recipe.replaceRules.splice(index, 1);
  });
}

/**
 * 1. 処理名: 対象ファイルの絞り込みの設定
 * 2. 処理概要: 空欄なら絞り込みを取り除き、入力があれば glob として設定する。
 * 3. 実装理由: 空の glob を保存しないため。
 * @param index ルールの位置
 * @param glob 入力値
 */
function setGlob(index: number, glob: string): void {
  update(index, (rule) => {
    if (glob === '') delete rule.fileGlobFilter;
    else rule.fileGlobFilter = glob;
  });
}

const text = (event: Event): string => (event.target as HTMLInputElement).value;
const checked = (event: Event): boolean => (event.target as HTMLInputElement).checked;
const issuesFor = (id: string) => plan.issues.filter((issue) => issue.target === id);
</script>

<template>
  <div class="rules">
    <div
      v-for="(rule, index) in rules"
      :key="rule.id"
      class="rule"
      data-testid="replace-rule"
    >
      <div class="row">
        <input
          type="checkbox"
          :checked="rule.enabled"
          title="有効"
          @change="update(index, (r) => (r.enabled = checked($event)))"
        >
        <input
          type="text"
          :value="rule.pattern"
          placeholder="検索"
          @input="update(index, (r) => (r.pattern = text($event)))"
        >
        →
        <input
          type="text"
          :value="rule.replacement"
          placeholder="置換後"
          @input="update(index, (r) => (r.replacement = text($event)))"
        >
        <button
          type="button"
          :disabled="index === 0"
          @click="move(index, -1)"
        >
          ↑
        </button>
        <button
          type="button"
          :disabled="index === rules.length - 1"
          @click="move(index, 1)"
        >
          ↓
        </button>
        <button
          type="button"
          @click="remove(index)"
        >
          削除
        </button>
      </div>
      <div class="row options">
        <label><input
          type="checkbox"
          :checked="rule.isRegex"
          @change="update(index, (r) => (r.isRegex = checked($event)))"
        >正規表現</label>
        <label><input
          type="checkbox"
          :checked="rule.caseSensitive"
          @change="update(index, (r) => (r.caseSensitive = checked($event)))"
        >大小区別</label>
        <label
          v-for="target in TARGETS"
          :key="target.key"
        ><input
          type="checkbox"
          :checked="rule.targets[target.key]"
          @change="update(index, (r) => (r.targets[target.key] = checked($event)))"
        >{{ target.label }}</label>
        <input
          type="text"
          :value="rule.fileGlobFilter ?? ''"
          placeholder="対象ファイル（glob）"
          @input="setGlob(index, text($event))"
        >
        <span
          v-if="plan.dryRun?.ruleHits[rule.id]"
          class="hits"
        >{{ plan.dryRun.ruleHits[rule.id]?.commits }} コミット / {{ plan.dryRun.ruleHits[rule.id]?.occurrences }} 箇所</span>
      </div>
      <p
        v-for="issue in issuesFor(rule.id)"
        :key="issue.code + issue.message"
        class="issue"
      >
        {{ issue.message }}
      </p>
    </div>
    <button
      type="button"
      data-testid="add-replace-rule"
      @click="add"
    >
      置換ルールを追加
    </button>
  </div>
</template>

<style scoped>
.rule {
  border-bottom: 1px solid #d8dee4;
  padding: 6px 0;
}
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
.hits {
  color: #57606a;
}
.issue {
  color: #cf222e;
  font-size: 12px;
  margin: 2px 0;
}
</style>
