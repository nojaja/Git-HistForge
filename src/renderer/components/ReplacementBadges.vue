<script setup lang="ts">
import type { FileReplacement } from '@shared/types';
import { ruleBadgeLabel } from '../format';

defineProps<{ replacement: FileReplacement }>();
const emit = defineEmits<{ select: [] }>();
</script>

<template>
  <button
    v-for="[label, numbers] in [
      ['本文置換', replacement.contentRuleNumbers] as const,
      ['パス置換', replacement.pathRuleNumbers] as const,
    ].filter(([, ids]) => ids.length)"
    :key="label"
    type="button"
    class="replacement-badge"
    :aria-label="replacement.path + ' の ' + ruleBadgeLabel(label, numbers)"
    @click="emit('select')"
  >
    {{ ruleBadgeLabel(label, numbers) }}
  </button>
</template>

<style scoped>
.replacement-badge {
  display: inline-block;
  margin: 0 4px;
  padding: 0 6px;
  border: 0;
  border-radius: 8px;
  color: #116329;
  background: #dafbe1;
  font: inherit;
  cursor: pointer;
}
</style>
