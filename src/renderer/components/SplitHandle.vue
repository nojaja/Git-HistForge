<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue';

/** キー操作 1 回で動かす量（px）。 */
const KEY_STEP = 16;

const props = defineProps<{
  /** vertical は縦の仕切り（左右の幅を変える）、horizontal は横の仕切り（上下の高さを変える）。 */
  orientation: 'vertical' | 'horizontal';
  label: string;
  value?: number;
  min?: number;
  max?: number;
}>();
const emit = defineEmits<{
  resize: [delta: number];
  dragStart: [];
  drag: [delta: number, symmetric: boolean];
  reset: [];
}>();
const dragging = ref(false);
let listeners: AbortController | null = null;

/** 仕切りを離したとき、または画面を閉じたときにドラッグを終了する。 */
function endDrag(): void {
  listeners?.abort();
  listeners = null;
  dragging.value = false;
}

onBeforeUnmount(endDrag);

/**
 * 1. 処理名: 仕切りのドラッグ
 * 2. 処理概要: 押してから離すまでのポインタの移動量を、動くたびに通知する。
 * 3. 実装理由: 隣り合う領域の幅・高さを利用者が調整できるようにするため。
 * @param event ポインターイベント
 */
function startDrag(event: PointerEvent): void {
  if (event.button !== 0 || dragging.value) return;
  event.preventDefault();
  const target = event.currentTarget as HTMLElement;
  target.focus({ preventScroll: true });
  const position = (pointer: PointerEvent): number => props.orientation === 'vertical' ? pointer.clientX : pointer.clientY;
  let origin = position(event);
  let previous = origin;
  let symmetric = event.altKey;
  listeners = new AbortController();
  const { signal } = listeners;
  dragging.value = true;
  emit('dragStart');
  window.addEventListener('pointermove', (pointer) => {
    if (pointer.pointerId !== event.pointerId) return;
    if (pointer.altKey !== symmetric) {
      symmetric = pointer.altKey;
      origin = previous;
      emit('dragStart');
    }
    previous = position(pointer);
    emit('drag', previous - origin, symmetric);
  }, { signal });
  const finish = (pointer: PointerEvent): void => {
    if (pointer.pointerId === event.pointerId) endDrag();
  };
  window.addEventListener('pointerup', finish, { signal });
  window.addEventListener('pointercancel', finish, { signal });
  window.addEventListener('blur', endDrag, { signal });
}

/**
 * 1. 処理名: キーでの調整
 * 2. 処理概要: 矢印キーで仕切りを一定量動かす。
 * 3. 実装理由: マウスを使わずに調整できるようにするため。
 * @param event キーイベント
 */
function onKey(event: KeyboardEvent): void {
  if (event.key === 'Enter') {
    event.preventDefault();
    emit('reset');
    return;
  }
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
  <hr
    tabindex="0"
    :class="['split-handle', orientation, { dragging }]"
    :title="label"
    :aria-label="label"
    :aria-orientation="orientation"
    :aria-valuenow="Math.round(value ?? 50)"
    :aria-valuemin="Math.round(min ?? 0)"
    :aria-valuemax="Math.round(max ?? 100)"
    data-testid="split-handle"
    @pointerdown="startDrag"
    @keydown="onKey"
    @dblclick="emit('reset')"
  >
</template>

<style scoped>
.split-handle {
  position: relative;
  flex: 0 0 auto;
  margin: 0;
  padding: 0;
  border: 0;
  touch-action: none;
  outline: none;
}
.split-handle::before {
  content: '';
  position: absolute;
  pointer-events: none;
  background: #d0d7de;
}
.split-handle:hover::before,
.split-handle:focus-visible::before,
.split-handle.dragging::before {
  background: #0969da;
}
.vertical {
  width: 6px;
  cursor: col-resize;
  align-self: stretch;
}
.vertical::before {
  inset: 0 2px;
}
.horizontal {
  height: 6px;
  cursor: row-resize;
  width: 100%;
}
.horizontal::before {
  inset: 2px 0;
}
:global(body:has(.split-handle.dragging)) {
  user-select: none;
}
:global(body:has(.split-handle.vertical.dragging) *) {
  cursor: col-resize;
}
:global(body:has(.split-handle.horizontal.dragging) *) {
  cursor: row-resize;
}
</style>
