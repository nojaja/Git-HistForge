import type { ExternalToolSettings, UiPreferences } from '@shared/types';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { normalizeUiPreferences } from '../../../src/main/domain/app-settings';
import { setApi } from '../../../src/renderer/api';
import { usePreferencesStore } from '../../../src/renderer/stores/preferences';
import { createFakeApi, type FakeApi, type FakeHandlers, FakeIpcFailure } from '../../helpers/fake-api';

const TOOLS: ExternalToolSettings = { editorCommand: 'code', terminalCommand: null };
const FAILURE = new FakeIpcFailure({ code: 'IO', message: '保存できません' });

/** 偽の API を差し込む。 */
function installApi(handlers: FakeHandlers): FakeApi {
  const api = createFakeApi(handlers);
  setApi(api);
  return api;
}

/** 既定の表示設定。 */
function defaults(): UiPreferences {
  return normalizeUiPreferences({});
}

describe('preferences ストア', () => {
  beforeEach(() => setActivePinia(createPinia()));
  afterEach(() => setApi(null));

  it('初期状態は未取得で、外部ツールは未設定', () => {
    const store = usePreferencesStore();
    expect(store.ui).toBeNull();
    expect(store.tools).toEqual({ editorCommand: null, terminalCommand: null });
    expect(store.error).toBeNull();
  });

  it('表示設定と外部ツール設定を読み込む', async () => {
    const ui = defaults();
    installApi({ 'settings:getUiPreferences': () => ui, 'settings:getExternalTools': () => TOOLS });
    const store = usePreferencesStore();
    await store.load();
    expect(store.ui).toEqual(ui);
    expect(store.tools).toEqual(TOOLS);
    expect(store.error).toBeNull();
  });

  it('読み込みに失敗したらエラーを示す', async () => {
    installApi({
      'settings:getUiPreferences': () => {
        throw FAILURE;
      },
    });
    const store = usePreferencesStore();
    await store.load();
    expect(store.ui).toBeNull();
    expect(store.error).toBe('保存できません');
  });

  it('未取得なら表示設定を保存しない', async () => {
    const api = installApi({});
    await usePreferencesStore().setColumnWidth('author', 200);
    expect(api.calls).toEqual([]);
  });

  it('列幅の変更は元の設定を書き換えずに保存し、保存結果を反映する', async () => {
    const original = defaults();
    const saved = { ...defaults(), showTags: false };
    const api = installApi({ 'settings:setUiPreferences': () => saved });
    const store = usePreferencesStore();
    store.ui = original;
    await store.setColumnWidth('author', 222);
    expect(api.calls[0]?.args[0]).toMatchObject({ columnWidths: { author: 222 } });
    expect(original.columnWidths.author).not.toBe(222);
    expect(store.ui).toEqual(saved);
  });

  it('表示設定の保存に失敗しても変更は画面に残し、エラーを示す', async () => {
    installApi({
      'settings:setUiPreferences': () => {
        throw FAILURE;
      },
    });
    const store = usePreferencesStore();
    store.ui = defaults();
    await store.updateUi((preferences) => {
      preferences.showTags = false;
    });
    expect(store.ui?.showTags).toBe(false);
    expect(store.error).toBe('保存できません');
  });

  it('外部ツール設定の保存は成否を返し、成功したら保存結果を反映する', async () => {
    installApi({ 'settings:setExternalTools': (settings) => ({ ...settings, terminalCommand: 'wt' }) });
    const store = usePreferencesStore();
    expect(await store.saveTools(TOOLS)).toBe(true);
    expect(store.tools).toEqual({ editorCommand: 'code', terminalCommand: 'wt' });
    setApi(
      createFakeApi({
        'settings:setExternalTools': () => {
          throw FAILURE;
        },
      }),
    );
    expect(await store.saveTools(TOOLS)).toBe(false);
    expect(store.tools).toEqual({ editorCommand: 'code', terminalCommand: 'wt' });
    expect(store.error).toBe('保存できません');
  });
});
