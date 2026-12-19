<script setup lang="ts">
import type { FileChangeEntry } from '@shared/types';
import { computed, reactive, ref } from 'vue';

/** ディレクトリ直下のファイルとサブディレクトリ。 */
interface Directory {
  files: FileChangeEntry[];
  folders: Map<string, Directory>;
}

/** 一覧に表示する開閉可能なフォルダーとファイル。 */
type TreeRow =
  | { kind: 'folder'; path: string; name: string; depth: number }
  | { kind: 'file'; path: string; name: string; depth: number; entry: FileChangeEntry };

const props = defineProps<{ files: FileChangeEntry[]; selectedPath: string | null }>();
const emit = defineEmits<{ select: [entry: FileChangeEntry] }>();
const expandByDefault = ref(true);
const exceptions = reactive(new Set<string>());
const focusKey = ref('');
const list = ref<HTMLElement | null>(null);

const isExpanded = (path: string): boolean => expandByDefault.value !== exceptions.has(path);
const rowKey = (row: TreeRow): string => `${row.kind}:${row.path}`;

/**
 * ファイルパスをフォルダーの階層にまとめる。
 * @param files 表示するファイル
 * @returns ルートディレクトリ
 */
function buildTree(files: FileChangeEntry[]): Directory {
  const root: Directory = { files: [], folders: new Map() };
  for (const entry of files) {
    let parent = root;
    for (const name of entry.path.split('/').slice(0, -1)) {
      let folder = parent.folders.get(name);
      if (!folder) {
        folder = { files: [], folders: new Map() };
        parent.folders.set(name, folder);
      }
      parent = folder;
    }
    parent.files.push(entry);
  }
  return root;
}

/**
 * 開いているフォルダーの行を、フォルダー優先の名前順に並べる。
 * @param directory 表示するディレクトリ
 * @param prefix 親のパス
 * @param depth インデントの深さ
 * @param rows 出力先
 */
function appendRows(directory: Directory, prefix: string, depth: number, rows: TreeRow[]): void {
  for (const name of [...directory.folders.keys()].sort()) {
    const path = prefix + name;
    rows.push({ kind: 'folder', path, name, depth });
    const folder = directory.folders.get(name);
    if (folder && isExpanded(path)) appendRows(folder, path + '/', depth + 1, rows);
  }
  for (const entry of [...directory.files].sort((a, b) => a.path.localeCompare(b.path))) {
    rows.push({ kind: 'file', path: entry.path, name: entry.path.slice(prefix.length), depth, entry });
  }
}

const tree = computed(() => buildTree(props.files));
const rows = computed(() => {
  const visible: TreeRow[] = [];
  appendRows(tree.value, '', 0, visible);
  return visible;
});
const tabStop = computed(() => {
  const index = rows.value.findIndex((row) => rowKey(row) === focusKey.value);
  return Math.max(index, 0);
});

/**
 * フォルダーの開閉状態を切り替える。
 * @param path フォルダーのパス
 */
function toggle(path: string): void {
  if (exceptions.has(path)) exceptions.delete(path);
  else exceptions.add(path);
}

/**
 * ツリー全体の既定状態を切り替え、個別の開閉状態を消去する。
 * @param expanded 全展開する場合は true
 */
function setAll(expanded: boolean): void {
  expandByDefault.value = expanded;
  exceptions.clear();
}

/**
 * ファイルの選択とフォルダーの開閉をクリック・キー操作で共有する。
 * @param row 操作する行
 */
function activate(row: TreeRow): void {
  if (row.kind === 'folder') toggle(row.path);
  else emit('select', row.entry);
}

/**
 * 指定した表示行へフォーカスを移し、必要に応じてスクロールする。
 * @param index 表示中の行の位置
 */
function focusRow(index: number): void {
  const element = list.value?.children.item(index);
  if (element instanceof HTMLElement) element.focus();
}

/**
 * 左右キーでフォルダーを開閉し、既に開いている場合は階層を移動する。
 * @param row 操作する行
 * @param index 行の位置
 * @param right 右キーなら true
 */
function navigateLevel(row: TreeRow, index: number, right: boolean): void {
  if (row.kind === 'folder' && isExpanded(row.path) !== right) {
    toggle(row.path);
    return;
  }
  if (right) {
    if (row.kind === 'folder' && rows.value[index + 1]?.depth === row.depth + 1) focusRow(index + 1);
    return;
  }
  focusRow(rows.value.findLastIndex((candidate, position) => position < index && candidate.depth < row.depth));
}

/**
 * 表示行を矢印・Home・End で移動し、Enter・Space で操作する。
 * @param event キー入力
 * @param row 操作する行
 * @param index 行の位置
 */
function onKey(event: KeyboardEvent, row: TreeRow, index: number): void {
  if (event.target !== event.currentTarget) return;
  switch (event.key) {
    case 'ArrowDown': focusRow(index + 1); break;
    case 'ArrowUp': focusRow(index - 1); break;
    case 'Home': focusRow(0); break;
    case 'End': focusRow(rows.value.length - 1); break;
    case 'ArrowRight':
    case 'ArrowLeft': navigateLevel(row, index, event.key === 'ArrowRight'); break;
    case 'Enter':
    case ' ': activate(row); break;
    default: return;
  }
  event.preventDefault();
}
</script>

<template>
  <div
    v-if="tree.folders.size"
    class="tree-actions"
  >
    <button
      type="button"
      @click="setAll(true)"
    >
      全展開
    </button>
    <button
      type="button"
      @click="setAll(false)"
    >
      全折りたたみ
    </button>
  </div>
  <div
    ref="list"
    class="file-tree"
    role="tree"
    aria-label="ファイル一覧"
  >
    <div
      v-for="(row, index) in rows"
      :key="rowKey(row)"
      role="treeitem"
      :aria-level="row.depth + 1"
      :aria-expanded="row.kind === 'folder' ? isExpanded(row.path) : undefined"
      :aria-selected="row.kind === 'file' ? row.path === selectedPath : undefined"
      :tabindex="index === tabStop ? 0 : -1"
      :style="{ paddingInlineStart: row.depth * 16 + 'px' }"
      @focusin="focusKey = rowKey(row)"
      @keydown="onKey($event, row, index)"
      @click="focusRow(index); activate(row)"
    >
      <span
        v-if="row.kind === 'folder'"
        class="folder"
      >
        <span aria-hidden="true">{{ isExpanded(row.path) ? '▾' : '▸' }}</span>
        {{ row.name }}
      </span>
      <slot
        v-else
        :entry="row.entry"
        :basename="row.name"
        :badge-tab-index="index === tabStop ? 0 : -1"
      />
    </div>
  </div>
</template>

<style scoped>
.file-tree {
  padding: 0;
  margin: 0;
}
.tree-actions {
  display: flex;
  gap: 6px;
  margin-bottom: 4px;
}
.file-tree [role="treeitem"] {
  cursor: pointer;
}
.file-tree [aria-selected="true"] {
  background: var(--accent-soft);
}
.file-tree [role="treeitem"]:focus-visible {
  outline: 2px solid var(--accent-primary);
  outline-offset: -2px;
}
.folder {
  background: none;
  border: 0;
  padding: 1px 0;
  text-align: left;
  font: inherit;
  font-weight: 600;
  cursor: pointer;
}
.folder span {
  display: inline-block;
  width: 1em;
}
.folder:hover {
  text-decoration: underline;
}
</style>
