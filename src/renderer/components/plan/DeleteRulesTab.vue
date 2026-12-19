<script setup lang="ts">
import type { DeleteRule, EmptyCommitPolicy } from '@shared/types';
import { computed, useId } from 'vue';
import { usePlanStore } from '../../stores/plan';
import PathSearchPanel from './PathSearchPanel.vue';
import RuleClipboard from './RuleClipboard.vue';

const plan = usePlanStore();
const props = defineProps<{ searchPath?: string | undefined }>();
const rules = computed(() => plan.draft?.deleteRules ?? []);
const wildcardHelpId = useId();

/**
 * 1. 処理名: 削除ルールの変更
 * 2. 処理概要: 指定した削除ルールを下書き上で変更する。
 * 3. 実装理由: 変更をすべて下書き（未保存）として扱うため。
 * @param index ルールの位置
 * @param change 変更
 */
function update(index: number, change: (rule: DeleteRule) => void): void {
  plan.edit((recipe) => {
    const rule = recipe.deleteRules[index];
    if (rule) change(rule);
  });
}

/**
 * 1. 処理名: 削除ルールの追加
 * 2. 処理概要: 削除ルールを重複を除いてまとめて末尾に加える。手入力用の空欄も作成できる。
 * 3. 実装理由: 不要ファイルを履歴から削除するルールを登録するため。
 * @param kind ルールの種類
 * @param patterns パターンの一覧
 */
function add(kind: DeleteRule['kind'] = 'glob', patterns: readonly string[] = ['']): void {
  const existing = new Set(rules.value.filter((rule) => rule.kind === kind).map((rule) => rule.pattern));
  const additions = [...new Set(patterns)].filter((pattern) => pattern === '' || !existing.has(pattern));
  if (!additions.length) return;
  plan.edit((recipe) => {
    for (const pattern of additions) {
      recipe.deleteRules.push({ id: `delete-${crypto.randomUUID()}`, enabled: true, kind, pattern });
    }
  });
}

/**
 * 1. 処理名: 削除ルールの削除
 * 2. 処理概要: 指定した削除ルールを下書きから取り除く。
 * 3. 実装理由: 不要になったルールを消すため。
 * @param index ルールの位置
 */
function remove(index: number): void {
  plan.edit((recipe) => {
    recipe.deleteRules.splice(index, 1);
  });
}

/**
 * 1. 処理名: 空コミットの扱いの変更
 * 2. 処理概要: 変更の無くなったコミットを残すか落とすかを設定する。
 * 3. 実装理由: 削除の結果空になるコミットの扱いを利用者が選べるようにするため。
 * @param policy 空コミットの扱い
 */
function setPolicy(policy: EmptyCommitPolicy): void {
  plan.edit((recipe) => {
    recipe.emptyCommitPolicy = policy;
  });
}

const text = (event: Event): string => (event.target as HTMLInputElement).value;
const issuesFor = (id: string) => plan.issues.filter((issue) => issue.target === id);
</script>

<template>
  <div class="rules">
    <RuleClipboard field="deleteRules" />
    <div
      v-for="(rule, index) in rules"
      :key="rule.id"
      class="rule"
      data-testid="delete-rule"
    >
      <input
        type="checkbox"
        :checked="rule.enabled"
        title="有効"
        @change="update(index, (r) => (r.enabled = ($event.target as HTMLInputElement).checked))"
      >
      <select
        :value="rule.kind"
        aria-label="削除対象の指定方法"
        @change="update(index, (r) => (r.kind = text($event) === 'path' ? 'path' : 'glob'))"
      >
        <option value="glob">
          ワイルドカード（glob）
        </option>
        <option value="path">
          完全一致パス
        </option>
      </select>
      <input
        type="text"
        :value="rule.pattern"
        :placeholder="rule.kind === 'glob' ? '例: **/*.{log,tmp}' : '例: logs/app.log'"
        aria-label="削除対象"
        :aria-describedby="rule.kind === 'glob' ? wildcardHelpId : undefined"
        @input="update(index, (r) => (r.pattern = text($event)))"
      >
      <button
        type="button"
        @click="remove(index)"
      >
        削除
      </button>
      <span
        v-for="issue in issuesFor(rule.id)"
        :key="issue.code + issue.message"
        class="issue"
      >{{ issue.message }}</span>
    </div>
    <button
      type="button"
      data-testid="add-delete-rule"
      @click="add()"
    >
      削除ルールを追加
    </button>
    <p
      :id="wildcardHelpId"
      class="wildcard-help"
    >
      ワイルドカードは履歴内検索と同じです。* は / をまたがず、**/ は全階層が対象です。例は **/*.{log,tmp} です。
    </p>
    <PathSearchPanel
      :rules="rules"
      :search-path="props.searchPath"
      @add="add"
    />
    <fieldset>
      <legend>変更の無くなったコミット</legend>
      <label><input
        type="radio"
        :checked="plan.draft?.emptyCommitPolicy === 'drop'"
        @change="setPolicy('drop')"
      >ドロップする</label>
      <label><input
        type="radio"
        :checked="plan.draft?.emptyCommitPolicy === 'keep'"
        @change="setPolicy('keep')"
      >空コミットとして残す</label>
    </fieldset>
    <div
      v-if="plan.dryRun && plan.dryRun.deletedPaths.length > 0"
      class="deleted"
    >
      <strong>削除されるファイル（Dry-Run）</strong>
      <ul>
        <li
          v-for="entry in plan.dryRun.deletedPaths"
          :key="entry.path"
        >
          {{ entry.path }}（{{ entry.commits }} コミット）
        </li>
      </ul>
    </div>
  </div>
</template>

<style scoped>
.rule {
  display: flex;
  gap: 6px;
  align-items: center;
  padding: 4px 0;
}
.rule input[type="text"] {
  flex: 1;
  min-width: 0;
}
.issue {
  color: #cf222e;
  font-size: 12px;
}
.wildcard-help {
  margin: 4px 0;
  font-size: 12px;
}
fieldset {
  margin-top: 12px;
}
.deleted {
  margin-top: 12px;
  font-size: 12px;
}
</style>
