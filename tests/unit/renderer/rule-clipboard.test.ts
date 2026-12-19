import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setApi } from '../../../src/renderer/api';
import RuleClipboard from '../../../src/renderer/components/plan/RuleClipboard.vue';
import { newReplaceRule } from '../../../src/renderer/replace-condition';
import { usePlanStore } from '../../../src/renderer/stores/plan';
import { createFakeApi } from '../../helpers/fake-api';
import { sessionView } from '../../helpers/session-view';

beforeEach(() => {
  setActivePinia(createPinia());
  setApi(createFakeApi({ 'plan:validate': () => [] }));
  vi.useFakeTimers();
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setApi(null);
});

it.each(['replaceRules', 'deleteRules'] as const)('%s の条件を JSON でコピーし、編集後に追記できる', async (field) => {
  const view = sessionView();
  const replace = { ...newReplaceRule(), pattern: 'before\ntext', replacement: '後\n文' };
  const deletion = { id: 'd1', enabled: false, kind: 'glob' as const, pattern: '**/*.log' };
  view.session.recipe.replaceRules = [replace];
  view.session.recipe.deleteRules = [deletion];
  const plan = usePlanStore();
  plan.syncFromSession(view);
  const writeText = vi.fn<(value: string) => Promise<void>>().mockResolvedValue(undefined);
  const readText = vi.fn<() => Promise<string>>();
  vi.stubGlobal('navigator', { clipboard: { writeText, readText } });

  const wrapper = mount(RuleClipboard, { props: { field } });
  const copy = wrapper.get('button:first-child');
  const paste = wrapper.get('button:nth-child(2)');
  await copy.trigger('click');
  await flushPromises();
  const [copied] = writeText.mock.calls[0] ?? [];
  expect(copied).toContain('\n');
  const { id, ...condition } = field === 'replaceRules' ? replace : deletion;
  expect(JSON.parse(copied ?? '')).toEqual({ [field]: [condition] });

  const edited = { ...condition, pattern: 'edited' };
  readText.mockResolvedValueOnce(JSON.stringify({ [field]: [edited, { pattern: 'invalid' }] }));
  await paste.trigger('click');
  await flushPromises();
  expect(wrapper.get('[role="alert"]').text()).toContain('JSON');
  expect(plan.draft?.[field]).toHaveLength(1);

  readText.mockResolvedValueOnce(JSON.stringify({ [field]: [edited] }));
  await paste.trigger('click');
  await flushPromises();
  expect(plan.draft?.[field]).toEqual([{ id, ...condition }, { id: expect.any(String), ...edited }]);
  expect(plan.draft?.[field][1]?.id).not.toBe(id);
  expect(plan.dirty).toBe(true);
  wrapper.unmount();
});
