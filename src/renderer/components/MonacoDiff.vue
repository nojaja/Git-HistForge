<script setup lang="ts">
import type { FileContent, FileDiffRequest } from '@shared/types';
import { editor, Uri } from 'monaco-editor/editor';
import EditorWorker from 'monaco-editor/editor/editor.worker?worker';
import 'monaco-editor/languages/definitions/css/register';
import 'monaco-editor/languages/definitions/html/register';
import 'monaco-editor/languages/definitions/javascript/register';
import 'monaco-editor/languages/definitions/markdown/register';
import 'monaco-editor/languages/definitions/python/register';
import 'monaco-editor/languages/definitions/shell/register';
import 'monaco-editor/languages/definitions/typescript/register';
import 'monaco-editor/languages/definitions/yaml/register';
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { FileSearchResult, TextMatch } from '../file-search';

const props = defineProps<{
  content: Extract<FileContent, { kind: 'text' }>;
  request: FileDiffRequest;
  highlights: FileSearchResult | null;
}>();

const container = ref<HTMLElement | null>(null);
let viewer: editor.IStandaloneDiffEditor | undefined;
let viewModel: editor.IDiffEditorViewModel | undefined;
let beforeDecorations: editor.IEditorDecorationsCollection | undefined;
let afterDecorations: editor.IEditorDecorationsCollection | undefined;

/**
 * 元の改行文字を含むオフセットを、Monaco の行と列へ変換する。
 * @param text 元のファイル内容
 * @returns オフセットから行と列を求める関数（一致位置を昇順で処理する）
 */
function textPositions(text: string): (offset: number) => { line: number; column: number } {
  const starts = [text.charCodeAt(0) === 0xfeff ? 1 : 0];
  for (const lineBreak of text.matchAll(/\r\n|\r|\n/g)) starts.push(lineBreak.index + lineBreak[0].length);
  let line = 0;
  return (offset) => {
    while ((starts[line + 1] ?? Number.POSITIVE_INFINITY) <= offset) line++;
    return { line: line + 1, column: Math.max(1, offset - (starts[line] ?? 0) + 1) };
  };
}

/**
 * 一致した文字の範囲を Monaco の装飾に変換する。
 * @param model 対象の本文モデル
 * @param text 元の文字列
 * @param matches 昇順の一致位置
 * @returns 差分ビューに渡す装飾
 */
function changeDecorations(model: editor.ITextModel, text: string, matches: readonly TextMatch[]): editor.IModelDeltaDecoration[] {
  const position = textPositions(text);
  return matches.map(({ start, end }) => {
    const from = position(start);
    const to = position(end);
    return {
      range: model.validateRange({ startLineNumber: from.line, startColumn: from.column, endLineNumber: to.line, endColumn: to.column }),
      options: start === end
        ? { beforeContentClassName: 'file-search-empty', showIfCollapsed: true }
        : { inlineClassName: 'file-search-hit' },
    };
  });
}

/** 差分の両側の検索結果を更新し、最初の一致へ移動する。 */
function renderHighlights(): void {
  const models = viewModel?.model;
  if (!models || !viewer || !beforeDecorations || !afterDecorations) return;
  const { before, after } = props.content;
  const oldRanges = changeDecorations(models.original, before?.text ?? '', props.highlights?.before ?? []);
  const newRanges = changeDecorations(models.modified, after?.text ?? '', props.highlights?.after ?? []);
  beforeDecorations.set(oldRanges);
  afterDecorations.set(newRanges);
  if (newRanges[0]) viewer.getModifiedEditor().revealRangeInCenterIfOutsideViewport(newRanges[0].range);
  else if (oldRanges[0]) viewer.getOriginalEditor().revealRangeInCenterIfOutsideViewport(oldRanges[0].range);
}

/** 差分計算を停止してから、変更前後のテキストモデルを解放する。 */
function disposeContent(): void {
  if (!viewModel) return;
  const { original, modified } = viewModel.model;
  viewer?.setModel(null);
  viewModel.dispose();
  viewModel = undefined;
  original.dispose();
  modified.dispose();
}

/** 選択中のファイルに合わせ、URI から言語を選ぶ変更前後のモデルを作る。 */
function renderContent(): void {
  if (!viewer) return;
  disposeContent();
  const id = crypto.randomUUID();
  const { before, after } = props.request;
  const uri = (side: string, path: string): Uri => Uri.from({ scheme: 'histforge', path: `/${id}/${side}/${path}` });
  viewModel = viewer.createViewModel({
    original: editor.createModel(props.content.before?.text ?? '', undefined, uri('before', before.path)),
    modified: editor.createModel(props.content.after?.text ?? '', undefined, uri('after', after.path)),
  });
  viewer.setModel(viewModel);
  renderHighlights();
}

onMounted(() => {
  if (!container.value) return;
  globalThis.MonacoEnvironment = { getWorker: () => new EditorWorker() };
  viewer = editor.createDiffEditor(container.value, {
    automaticLayout: true,
    readOnly: true,
    domReadOnly: true,
    originalEditable: false,
    renderMarginRevertIcon: false,
    renderGutterMenu: false,
    minimap: { enabled: false },
    scrollBeyondLastLine: false,
    diffAlgorithm: 'advanced',
    tabIndex: 0,
    originalAriaLabel: '変更前の本文',
    modifiedAriaLabel: '変更後の本文',
  });
  beforeDecorations = viewer.getOriginalEditor().createDecorationsCollection();
  afterDecorations = viewer.getModifiedEditor().createDecorationsCollection();
  renderContent();
});

watch(() => props.content, renderContent);
watch(() => props.highlights, renderHighlights);
onBeforeUnmount(() => {
  disposeContent();
  viewer?.dispose();
});
</script>

<template>
  <div
    ref="container"
    class="monaco-diff"
    data-testid="monaco-diff"
  />
</template>

<style>
.monaco-diff {
  height: clamp(260px, 55vh, 700px);
  min-width: 0;
  border: 1px solid var(--border, #d0d7de);
}
.monaco-diff .file-search-hit {
  background: #ffdf79;
  box-shadow: inset 0 -1px #9a6700;
}
.monaco-diff .file-search-empty {
  border-left: 2px solid #9a6700;
}
</style>
