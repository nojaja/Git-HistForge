<script setup lang="ts">
import { deleteRuleSchema, replaceRuleSchema } from '@shared/rule-schemas';
import { ref } from 'vue';
import { z } from 'zod';
import { errorMessage } from '../../api';
import { usePlanStore } from '../../stores/plan';

const props = defineProps<{ field: 'replaceRules' | 'deleteRules' }>();
const plan = usePlanStore();
const busy = ref(false);
const error = ref('');
const notice = ref('');

const clipboardSchema = z.union([
  z.strictObject({ replaceRules: z.array(replaceRuleSchema.omit({ id: true })) }),
  z.strictObject({ deleteRules: z.array(deleteRuleSchema.omit({ id: true })) }),
]);

/**
 * ルールを ID を除いた整形済み JSON にして、他のアプリでも編集できるようにする。
 * @returns コピー完了
 */
async function copy(): Promise<void> {
  const rules = plan.draft?.[props.field].map(({ id: _id, ...rule }) => rule);
  if (!rules?.length) return;
  await navigator.clipboard.writeText(JSON.stringify({ [props.field]: rules }, null, 2));
  notice.value = `${rules.length} 件の条件をコピーしました。`;
}

/**
 * 貼り付けた条件を一括で検査し、既存ルールの末尾に新しい ID で追加する。
 * @returns 貼り付け完了
 */
async function paste(): Promise<void> {
  const draft = plan.draft;
  const field = props.field;
  const text = await navigator.clipboard.readText();
  if (!draft || plan.draft !== draft) return;
  const data = clipboardSchema.parse(JSON.parse(text.replace(/^\uFEFF/u, '')) as unknown);
  if (!(field in data)) throw new Error('このタブの条件を貼り付けてください。');
  const imported = 'replaceRules' in data ? data.replaceRules : data.deleteRules;
  if (!imported.length) return;
  plan.edit((recipe) => {
    if ('replaceRules' in data) {
      recipe.replaceRules.push(...data.replaceRules.map((rule) => ({ ...rule, id: `replace-${crypto.randomUUID()}` })));
    } else {
      recipe.deleteRules.push(...data.deleteRules.map((rule) => ({ ...rule, id: `delete-${crypto.randomUUID()}` })));
    }
  });
  notice.value = `${imported.length} 件の条件を追加しました。`;
}

/**
 * 操作結果を表示し、クリップボード処理の二重実行を防ぐ。
 * @param action コピーまたは貼り付け
 * @returns 操作完了
 */
async function run(action: () => Promise<void>): Promise<void> {
  busy.value = true;
  error.value = '';
  notice.value = '';
  try {
    await action();
  } catch (caught) {
    error.value = caught instanceof SyntaxError || caught instanceof z.ZodError
      ? '条件の JSON 形式が正しくありません。コピーした条件の形式を確認してください。'
      : errorMessage(caught);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="clipboard-actions">
    <button
      type="button"
      :disabled="busy || !plan.draft?.[field].length"
      @click="run(copy)"
    >
      条件コピー
    </button>
    <button
      type="button"
      :disabled="busy || !plan.draft"
      title="クリップボードの条件を一覧の末尾に追加"
      @click="run(paste)"
    >
      条件貼り付け
    </button>
    <span
      v-if="error"
      role="alert"
    >{{ error }}</span>
    <span
      v-else-if="notice"
      role="status"
    >{{ notice }}</span>
  </div>
</template>

<style scoped>
.clipboard-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-bottom: 6px;
}
[role="alert"] {
  color: var(--danger-fg);
}
</style>
