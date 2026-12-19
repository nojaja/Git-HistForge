import { mount } from '@vue/test-utils';
import { expect, it } from 'vitest';
import FileTree from '../../../src/renderer/components/FileTree.vue';

it('ファイルツリーの表示行をキーボードで移動し、選択・開閉できる', async () => {
  const file = { path: 'src/nested/file.txt', status: 'A' as const, oldPath: null, oldBlob: null, newBlob: null, added: 1, deleted: 0 };
  const wrapper = mount(FileTree, {
    attachTo: document.body,
    props: { files: [file], selectedPath: null },
  });
  const [root, nested, leaf] = wrapper.findAll<HTMLElement>('[role="treeitem"]');
  expect(leaf?.attributes('aria-level')).toBe('3');
  root?.element.focus();
  await root?.trigger('keydown', { key: 'ArrowDown' });
  expect(document.activeElement).toBe(nested?.element);
  await nested?.trigger('keydown', { key: 'ArrowRight' });
  expect(document.activeElement).toBe(leaf?.element);
  await leaf?.trigger('keydown', { key: 'Enter' });
  expect(wrapper.emitted('select')).toEqual([[file]]);
  await leaf?.trigger('keydown', { key: 'ArrowLeft' });
  expect(document.activeElement).toBe(nested?.element);
  await nested?.trigger('keydown', { key: ' ' });
  expect(wrapper.findAll('[role="treeitem"]')).toHaveLength(2);
  wrapper.unmount();
});
