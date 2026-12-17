<script setup lang="ts">
/** キー操作 1 回で動かす量（px）。 */
const KEY_STEP = 16;

const props = defineProps<{
  /** vertical は縦の仕切り（左右の幅を変える）、horizontal は横の仕切り（上下の高さを変える）。 */
  orientation: 'vertical' | 'horizontal';
  label: string;
}>();
const emit = defineEmits<{ resize: [delta: number] }>();

/**
 * 1. 処理名: 仕切りのドラッグ
 * 2. 処理概要: 押してから離すまでのポインタの移動量を、動くたびに通知する。
 * 3. 実装理由: 隣り合う領域の幅・高さを利用者が調整できるようにするため。
 * @param event マウスイベント
 */
function startDrag(event: MouseEvent): void {
  const position = (target: MouseEvent): number => (props.orientation === 'vertical' ? target.clientX : target.clientY);
  let last = position(event);
  const move = (moveEvent: MouseEvent): void => {
    const next = position(moveEvent);
    emit('resize', next - last);
    last = next;
  };
  const up = (): void => {
    window.removeEventListener('mousemove', move);
    window.removeEventListener('mouseup', up);
    document.body.style.removeProperty('user-select');
  };
  document.body.style.userSelect = 'none';
  window.addEventListener('mousemove', move);
  window.addEventListener('mouseup', up);
}

/**
 * 1. 処理名: キーでの調整
 * 2. 処理概要: 矢印キーで仕切りを一定量動かす。
 * 3. 実装理由: マウスを使わずに調整できるようにするため。
 * @param event キーイベント
 */
function onKey(event: KeyboardEvent): void {
  const keys: Record<string, number> =
    props.orientation === 'vertical'
      ? { ArrowLeft: -KEY_STEP, ArrowRight: KEY_STEP }
      : { ArrowUp: -KEY_STEP, ArrowDown: KEY_STEP };
  const delta = keys[event.key];
  if (delta === undefined) return;
  event.preventDefault();
  emit('resize', delta);
}
</script>

<template>
  <button
    type="button"
    :class="['split-handle', orientation]"
    :title="label"
    :aria-label="label"
    data-testid="split-handle"
    @mousedown.prevent="startDrag"
    @keydown="onKey"
  />
</template>

<style scoped>
.split-handle {
  flex: 0 0 auto;
  padding: 0;
  border: none;
  background: #d0d7de;
}
.split-handle:hover,
.split-handle:focus-visible {
  background: #0969da;
  outline: none;
}
.vertical {
  width: 5px;
  cursor: col-resize;
  align-self: stretch;
}
.horizontal {
  height: 5px;
  cursor: row-resize;
  width: 100%;
}
</style>
