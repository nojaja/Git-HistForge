<script setup lang="ts">
import type { GraphLayoutRow } from '@shared/types';
import { computed } from 'vue';

const props = defineProps<{
  layout: GraphLayoutRow;
  laneCount: number;
  height: number;
}>();

/** レーンの幅（px）。 */
const LANE_WIDTH = 14;
/** 系統ごとの色（docs/domain.md 6.2 のパレット番号に対応）。 */
const PALETTE = ['#0969da', '#1a7f37', '#bc4c00', '#8250df', '#cf222e', '#0a7ea4', '#9a6700', '#bf3989'];

const width = computed(() => Math.max(1, props.laneCount) * LANE_WIDTH + 4);
const x = (lane: number): number => lane * LANE_WIDTH + LANE_WIDTH / 2 + 2;
const color = (index: number | null): string => PALETTE[(index ?? 0) % PALETTE.length] ?? '#57606a';

const paths = computed(() =>
  props.layout.segments.map((segment) => {
    const half = props.height / 2;
    const top = segment.half === 'top' ? 0 : half;
    const x1 = x(segment.from);
    const x2 = x(segment.to);
    return {
      d: `M ${x1} ${top} C ${x1} ${top + half / 2}, ${x2} ${top + half / 2}, ${x2} ${top + half}`,
      stroke: color(segment.color),
    };
  }),
);
</script>

<template>
  <svg
    class="graph-cell"
    :width="width"
    :height="height"
    aria-hidden="true"
  >
    <path
      v-for="(path, index) in paths"
      :key="index"
      :d="path.d"
      :stroke="path.stroke"
      fill="none"
      stroke-width="2"
    />
    <circle
      v-if="layout.lane !== null"
      :cx="x(layout.lane)"
      :cy="height / 2"
      :r="layout.hasRefs ? 5 : 4"
      :fill="layout.isMerge ? '#ffffff' : color(layout.color)"
      :stroke="color(layout.color)"
      :stroke-width="layout.isMerge || layout.hasRefs ? 2 : 0"
      data-testid="commit-dot"
    />
  </svg>
</template>

<style scoped>
.graph-cell {
  display: block;
  flex: none;
}
</style>
