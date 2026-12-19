<script setup lang="ts">
import type { FileReplacement, ReplacementRuleStep } from '@shared/types';
import { ruleBadgeLabel } from '../format';

defineProps<{ replacement: FileReplacement; active?: ReplacementRuleStep | undefined; tabindex?: number }>();
const emit = defineEmits<{ select: [step: ReplacementRuleStep] }>();
</script>

<template>
  <template
    v-for="[target, label, numbers] in [
      ['fileContent', '本文置換', replacement.contentRuleNumbers] as const,
      ['filePath', 'パス置換', replacement.pathRuleNumbers] as const,
    ]"
    :key="target"
  >
    <button
      v-for="number in numbers"
      :key="number"
      type="button"
      class="replacement-badge"
      :tabindex="tabindex"
      :aria-label="replacement.path + ' の ' + ruleBadgeLabel(label, [number])"
      :aria-pressed="active?.target === target && active.number === number"
      @click.stop="emit('select', { target, number })"
    >
      {{ ruleBadgeLabel(label, [number]) }}
    </button>
  </template>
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
.replacement-badge[aria-pressed="true"] {
  box-shadow: inset 0 0 0 1px currentColor;
}
</style>
