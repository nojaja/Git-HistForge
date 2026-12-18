<script setup lang="ts">
import type { ExecutionLogRecord } from '@shared/types';
import { computed, nextTick, ref, watch } from 'vue';
import { describeLog } from '../format';

const props = defineProps<{ records: readonly ExecutionLogRecord[] }>();

const container = ref<HTMLElement | null>(null);
const autoScroll = ref(true);
const copied = ref(false);
const lines = computed(() => props.records.map((record) => ({ at: record.at.slice(11, 19), ...describeLog(record) })));

watch(
  () => props.records.length,
  async () => {
    if (!autoScroll.value) return;
    await nextTick();
    if (container.value) container.value.scrollTop = container.value.scrollHeight;
  },
  { immediate: true },
);

/**
 * 1. 処理名: ログのコピー
 * 2. 処理概要: 表示中のログをテキストとしてクリップボードへ書き込む。
 * 3. 実装理由: 検証失敗の出力を外部ツールや報告へ貼り付けられるようにするため（docs/specs/gui-views.md 2.3）。
 * @returns 完了
 */
async function copy(): Promise<void> {
  const text = lines.value.map((line) => `${line.at} ${line.label ? `[${line.label}] ` : ''}${line.text}`).join('\n');
  await navigator.clipboard.writeText(text);
  copied.value = true;
  setTimeout(() => {
    copied.value = false;
  }, 1500);
}
</script>

<template>
  <section class="log-viewer log-dark">
    <header>
      <strong>実行ログ</strong>
      <label><input
        v-model="autoScroll"
        type="checkbox"
        data-testid="log-autoscroll"
      >自動スクロール</label>
      <button
        type="button"
        @click="copy"
      >
        {{ copied ? 'コピーしました' : 'コピー' }}
      </button>
    </header>
    <div
      ref="container"
      class="log-lines"
      data-testid="log-lines"
    >
      <div
        v-for="(line, index) in lines"
        :key="index"
        :class="['log-line', `tone-${line.tone}`]"
      >
        <span class="at">{{ line.at }}</span>
        <span
          v-if="line.label"
          class="label"
        >{{ line.label }}</span>
        <span class="text">{{ line.text }}</span>
      </div>
    </div>
  </section>
</template>

<style scoped>
.log-viewer {
  display: flex;
  flex-direction: column;
  min-height: 0;
  border: 1px solid #334155;
  border-radius: var(--radius-md);
  overflow: hidden;
  background: #0f172a;
  color: #e2e8f0;
}
header {
  display: flex;
  gap: 12px;
  align-items: center;
  padding: 6px 10px;
  font-size: 12px;
  background: #1e293b;
  border-bottom: 1px solid #334155;
}
header button {
  background: #334155;
  border-color: #475569;
  color: #f8fafc;
  padding: 2px 8px;
}
.log-lines {
  flex: 1;
  overflow: auto;
  font-family: Consolas, 'Courier New', monospace;
  font-size: 12px;
  white-space: pre-wrap;
  padding: 8px 10px;
  line-height: 1.45;
}
.at {
  color: #94a3b8;
  margin-right: 6px;
}
.label {
  font-weight: bold;
  margin-right: 6px;
}
.tone-stderr,
.tone-warn {
  color: #fbbf24;
}
.tone-error {
  color: #f87171;
  font-weight: 600;
}
.tone-mcp {
  color: #c084fc;
}
.tone-state {
  color: #60a5fa;
}
</style>
