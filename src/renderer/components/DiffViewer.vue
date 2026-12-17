<script setup lang="ts">
import type { FileDiff } from '@shared/types';
import { computed } from 'vue';
import { shortSha } from '../format';

const props = defineProps<{ diff: FileDiff }>();

const lines = computed(() =>
  props.diff.kind === 'text'
    ? props.diff.patch
        .split('\n')
        .filter((line) => !line.startsWith('====='))
        .map((text) => ({
          text,
          kind: text.startsWith('@@') ? 'hunk' : text.startsWith('+') ? 'add' : text.startsWith('-') ? 'del' : 'ctx',
        }))
    : [],
);
const sizeText = (size: number | null): string => (size === null ? 'なし' : `${size.toLocaleString()} バイト`);
</script>

<template>
  <div class="diff-viewer">
    <div
      v-if="diff.kind === 'text'"
      class="patch"
      data-testid="diff-text"
    >
      <div
        v-for="(line, index) in lines"
        :key="index"
        :class="`line-${line.kind}`"
      >
        {{ line.text }}
      </div>
    </div>
    <p
      v-else
      class="diff-summary"
      data-testid="diff-summary"
    >
      {{ diff.kind === 'binary' ? 'バイナリファイルのため本文差分は表示しません。' : '1 MiB を超えるため本文差分は表示しません。' }}
      変更前: {{ sizeText(diff.oldSize) }}（{{ shortSha(diff.oldBlob) || 'なし' }}） /
      変更後: {{ sizeText(diff.newSize) }}（{{ shortSha(diff.newBlob) || 'なし' }}）
    </p>
  </div>
</template>

<style scoped>
.patch {
  margin: 0;
  font-family: Consolas, 'Courier New', monospace;
  white-space: pre;
  max-height: 320px;
  overflow: auto;
  font-size: 12px;
  background: #f6f8fa;
  padding: 4px;
}
.line-add {
  background: #dafbe1;
}
.line-del {
  background: #ffebe9;
}
.line-hunk {
  color: #0550ae;
}
.diff-summary {
  font-size: 12px;
  color: #57606a;
}
</style>
