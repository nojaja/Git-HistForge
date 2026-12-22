<script setup lang="ts">
import {
  type HistoryIntegrationMode, type HistoryIntegrationRequest, sameIntegrationRequest, usesAddedBase,
} from '@shared/types/integration';
import { computed, ref } from 'vue';
import { call, errorMessage } from '../../api';
import { useSessionStore } from '../../stores/session';

const props = defineProps<{ sourceName: string; branches: string[] }>();
const emit = defineEmits<{ saved: [] }>();
const form = defineModel<HistoryIntegrationRequest>({ required: true });
const session = useSessionStore();
const confirmed = ref(session.view?.session.historyIntegration?.request);
const busy = ref(false);
const error = ref('');
const OID = /^[0-9a-f]{40}$/i;
const ADDED_TAIL = 'added-tail';
const MODES = {
  'primary-insert': { label: 'A の途中に B を挿入', order: ['A の前半', 'B の指定範囲', 'A の後続を再適用'] },
  'primary-tail': { label: 'A の末尾に B を追加', order: ['A のブランチ先端まで', 'B の指定範囲'] },
  'added-cutoff': { label: 'B の途中で区切って A を追加', order: ['B の選択位置まで', 'A の予測の指定範囲'] },
  'added-tail': { label: 'B の末尾に A を追加', order: ['B のブランチ先端まで', 'A の選択ブランチの予測履歴全体'] },
} satisfies Record<HistoryIntegrationMode, { label: string; order: string[] }>;

const reversed = computed(() => usesAddedBase(form.value.mode));
const full = computed(() => form.value.mode === ADDED_TAIL);
const steps = computed(() => MODES[form.value.mode ?? 'primary-tail'].order);
const current = computed(() => confirmed.value !== undefined && sameIntegrationRequest(confirmed.value, form.value));
const valid = computed(() => {
  const { mode, sourceId, branch, base, start, end, continueThrough } = form.value;
  const hasRange = full.value || (OID.test(start) && OID.test(end ?? ''));
  const hasTail = mode !== 'primary-insert' || OID.test(continueThrough ?? '');
  return Boolean(sourceId && branch.trim() && OID.test(base) && hasRange && hasTail);
});

/**
 * 1. 処理名: つなぎ方の変更
 * 2. 処理概要: 新しい役割に合わせて接続点と取り込み範囲を更新する。
 * 3. 実装理由: 別のリポジトリのコミットを参照しないため。
 * @param event つなぎ方の選択
 */
function changeMode(event: Event): void {
  const mode = (event.target as HTMLSelectElement).value as HistoryIntegrationMode;
  const currentForm = form.value;
  if (usesAddedBase(currentForm.mode) !== usesAddedBase(mode)) {
    const next = { ...currentForm, mode, usePrediction: true, base: '', start: '', sourceBranch: '' };
    delete next.end;
    delete next.continueThrough;
    form.value = next;
    return;
  }
  const next = { ...currentForm, mode, usePrediction: true };
  if (mode !== 'primary-insert') delete next.continueThrough;
  if (mode === ADDED_TAIL) {
    next.start = '';
    delete next.end;
  }
  form.value = next;
}

/**
 * 1. 処理名: 統合先ブランチの切り替え
 * 2. 処理概要: 選択した A のブランチ名を出力先に設定する。
 * 3. 実装理由: 既存の予測ブランチと新規出力の指定を区別するため。
 * @param event ブランチ選択イベント
 */
function changeDestination(event: Event): void {
  const targetBranch = (event.target as HTMLSelectElement).value;
  const next = { ...form.value };
  if (targetBranch) {
    next.targetBranch = targetBranch;
    next.branch = targetBranch;
    if (next.mode === ADDED_TAIL) delete next.end;
  } else {
    delete next.targetBranch;
    next.branch = '';
  }
  form.value = next;
}

/**
 * 1. 処理名: 統合設定の保存
 * 2. 処理概要: 通常の計画とリプレイで使用する統合設定を保存する。
 * 3. 実装理由: プレビューと出力で同じ選択を利用するため。
 * @returns 保存の完了
 */
async function save(): Promise<void> {
  busy.value = true;
  error.value = '';
  try {
    const request = { ...form.value, usePrediction: true };
    await call('plan:configureIntegration', request);
    form.value = request;
    confirmed.value = request;
    emit('saved');
  } catch (cause) {
    error.value = errorMessage(cause);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="integration">
    <label>
      履歴のつなぎ方
      <select
        :value="form.mode ?? 'primary-tail'"
        :disabled="busy"
        data-testid="integration-mode"
        @change="changeMode"
      >
        <option
          v-for="(option, mode) in MODES"
          :key="mode"
          :value="mode"
        >{{ option.label }}</option>
      </select>
    </label>
    <fieldset
      class="chips"
      aria-label="出力の履歴順"
    >
      <span
        v-for="step in steps"
        :key="step"
      >{{ step }}</span>
    </fieldset>
    <fieldset>
      <legend>先に残す履歴（{{ reversed ? 'B' : 'A の予測' }}）</legend>
      <label>
        このコミットの直後につなぐ
        <input
          :value="form.base"
          data-testid="integration-base"
          placeholder="コミット詳細から設定"
          readonly
        >
      </label>
      <label v-if="form.mode === 'primary-insert'">
        A の後続をここまで残す
        <input
          :value="form.continueThrough"
          placeholder="A の予測ブランチ先端から設定"
          readonly
        >
      </label>
    </fieldset>
    <fieldset v-if="!full">
      <legend>取り込む履歴（{{ reversed ? 'A の予測' : props.sourceName || 'B' }}）</legend>
      <label>
        取り込む最初のコミット
        <input
          :value="form.start"
          data-testid="integration-start"
          placeholder="コミット詳細から設定"
          readonly
        >
      </label>
      <label>
        取り込む最後のコミット
        <input
          :value="form.end || form.sourceBranch"
          data-testid="integration-end"
          placeholder="コミット詳細から設定"
          readonly
        >
      </label>
    </fieldset>
    <fieldset v-else-if="form.targetBranch">
      <legend>取り込む履歴（A の予測）</legend>
      <label>
        取り込む最初のコミット（任意）
        <input
          :value="form.start"
          data-testid="integration-start"
          placeholder="未指定なら選択したブランチの全履歴"
          readonly
        >
      </label>
      <button
        v-if="form.start"
        type="button"
        @click="form.start = ''"
      >
        開始指定を解除
      </button>
    </fieldset>
    <p v-else>
      編集中のレシピで選択した A の全ブランチを取り込みます。
    </p>
    <label>
      統合先ブランチ
      <select
        :value="form.targetBranch ?? ''"
        :disabled="busy"
        data-testid="integration-destination"
        @change="changeDestination"
      >
        <option value="">新規ブランチを作成</option>
        <option
          v-for="branch in branches"
          :key="branch"
          :value="branch"
        >{{ branch }}（A の予測）</option>
      </select>
    </label>
    <label v-if="!form.targetBranch">
      出力ブランチ名
      <input
        v-model.trim="form.branch"
        data-testid="integration-branch"
        :disabled="busy"
        spellcheck="false"
      >
    </label>
    <button
      type="button"
      class="btn-secondary"
      data-testid="integration-save"
      :disabled="busy || !valid || current"
      @click="save"
    >
      統合設定を保存
    </button>
    <p v-if="current">
      通常のドライランとリプレイに統合を含めます。
    </p>
    <p
      v-if="error"
      role="alert"
    >
      {{ error }}
    </p>
  </div>
</template>

<style scoped>
.integration, .integration fieldset, .integration label {
  display: grid;
  gap: 0.5rem;
  min-width: 0;
}
.integration input, .integration select {
  min-width: 0;
}
.integration .chips {
  display: flex;
  flex-wrap: wrap;
  margin: 0;
  padding: 0;
  border: 0;
}
.chips span {
  border-radius: 999px;
  padding: 2px 8px;
  background: var(--bg-subtle);
  font-size: 12px;
}
.chips span + span::before {
  content: '→ ';
}
</style>
