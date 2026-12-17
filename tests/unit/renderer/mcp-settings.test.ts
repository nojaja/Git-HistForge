import type { McpSettings, McpStatus } from '@shared/types';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, type Pinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setApi } from '../../../src/renderer/api';
import EnvironmentStatusBar from '../../../src/renderer/components/EnvironmentStatusBar.vue';
import McpSettingsSection from '../../../src/renderer/components/McpSettingsSection.vue';
import { mcpClientConfig, useMcpStore } from '../../../src/renderer/stores/mcp';
import { createFakeApi, type FakeApi, FakeIpcFailure } from '../../helpers/fake-api';

const TOKEN = 'a'.repeat(43);
const PORT = 47390;
const MCP_STATUS = '[data-testid="mcp-status"]';
const REGENERATE = '[data-testid="mcp-token-regenerate"]';

/**
 * MCP の設定を返す偽の API を設定する。
 * @param settings 保存済みの設定
 * @param status 状態
 * @returns API
 */
function installApi(settings: McpSettings, status: McpStatus = { state: 'disabled' }): FakeApi {
  const api = createFakeApi({
    'mcp:getSettings': () => settings,
    'mcp:getStatus': () => status,
    'mcp:saveSettings': (update) => ({ ...update, token: settings.token ?? TOKEN }),
    'mcp:regenerateToken': () => ({ ...settings, token: 'b'.repeat(43) }),
  });
  setApi(api);
  return api;
}

describe('MCP の表示と設定', () => {
  let pinia: Pinia;
  const writeText = vi.fn(async () => undefined);

  beforeEach(() => {
    pinia = createPinia();
    setActivePinia(pinia);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
  });

  afterEach(() => {
    setApi(null);
    vi.unstubAllGlobals();
    writeText.mockClear();
  });

  /**
   * 設定を読み込んでから MCP 設定欄を表示する。
   * @param settings 保存済みの設定
   * @returns 表示した欄と API
   */
  async function mountSection(settings: McpSettings) {
    const api = installApi(settings);
    await useMcpStore().init();
    const wrapper = mount(McpSettingsSection, { global: { plugins: [pinia] } });
    return { wrapper, api };
  }

  it.each<[string, McpStatus, string, string]>([
    ['無効', { state: 'disabled' }, 'disabled', 'MCP: 無効'],
    ['待ち受け中', { state: 'listening', port: PORT, clients: 0 }, 'listening', `127.0.0.1:${PORT}`],
    ['接続数', { state: 'listening', port: PORT, clients: 2 }, 'listening', '接続中 2'],
    ['ポート使用中', { state: 'error', port: PORT, code: 'PORT_IN_USE', message: 'x' }, 'error', 'ポートが使用中'],
    ['起動失敗', { state: 'error', port: PORT, code: 'START_FAILED', message: 'boom' }, 'error', 'boom'],
  ])('ステータスバーに MCP の状態（%s）を表示する', (_name, status, kind, text) => {
    useMcpStore().status = status;
    const bar = mount(EnvironmentStatusBar, { global: { plugins: [pinia] } }).get(MCP_STATUS);
    expect(bar.attributes('data-status')).toBe(kind);
    expect(bar.text()).toContain(text);
  });

  it('状態の通知でステータスバーが更新される', async () => {
    const api = installApi({ enabled: true, port: PORT, token: TOKEN });
    await useMcpStore().init();
    const wrapper = mount(EnvironmentStatusBar, { global: { plugins: [pinia] } });
    api.emit('mcpStatus', { state: 'listening', port: PORT, clients: 1 });
    await flushPromises();
    expect(wrapper.get(MCP_STATUS).text()).toContain('接続中 1');
  });

  it('有効化スイッチで有効・ポートを保存する', async () => {
    const { wrapper, api } = await mountSection({ enabled: false, port: PORT, token: null });
    expect(wrapper.get('[data-testid="mcp-token"]').text()).toContain('有効にすると生成');
    await wrapper.get('[data-testid="mcp-port"]').setValue('48000');
    await wrapper.get('[data-testid="mcp-enabled"]').setValue(true);
    await flushPromises();
    expect(api.calls).toContainEqual({ channel: 'mcp:saveSettings', args: [{ enabled: true, port: 48000 }] });
    expect(useMcpStore().settings?.token).toBe(TOKEN);
  });

  it('トークンは伏せ字で表示し、表示切替とコピーができる', async () => {
    const { wrapper } = await mountSection({ enabled: true, port: PORT, token: TOKEN });
    const token = wrapper.get('[data-testid="mcp-token"]');
    expect(token.text()).not.toContain(TOKEN);
    await wrapper
      .findAll('button')
      .find((button) => button.text() === '表示')
      ?.trigger('click');
    expect(token.text()).toBe(TOKEN);
    await wrapper.get('[data-testid="mcp-token-copy"]').trigger('click');
    expect(writeText).toHaveBeenCalledWith(TOKEN);
  });

  it('接続設定の雛形にエンドポイントと Authorization ヘッダーを含める', async () => {
    const { wrapper } = await mountSection({ enabled: true, port: PORT, token: TOKEN });
    await wrapper.get('[data-testid="mcp-config-copy"]').trigger('click');
    expect(writeText).toHaveBeenCalledWith(mcpClientConfig(PORT, TOKEN));
    const config = JSON.parse(mcpClientConfig(PORT, TOKEN)) as {
      mcpServers: Record<string, { url: string; headers: Record<string, string> }>;
    };
    expect(config.mcpServers['git-histforge']).toMatchObject({
      url: `http://127.0.0.1:${PORT}/mcp`,
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
  });

  it.each<[string, boolean, boolean]>([
    ['確認すると再生成する', true, true],
    ['確認を取り消すと再生成しない', false, false],
  ])('トークンの再生成: %s', async (_name, answer, regenerated) => {
    vi.stubGlobal(
      'confirm',
      vi.fn(() => answer),
    );
    const { wrapper, api } = await mountSection({ enabled: true, port: PORT, token: TOKEN });
    await wrapper.get(REGENERATE).trigger('click');
    await flushPromises();
    expect(api.calls.some((entry) => entry.channel === 'mcp:regenerateToken')).toBe(regenerated);
  });

  it('ポート使用中ならエラーを表示し、保存の失敗も表示する', async () => {
    const api = createFakeApi({
      'mcp:getSettings': () => ({ enabled: true, port: PORT, token: TOKEN }),
      'mcp:getStatus': () => ({ state: 'error', port: PORT, code: 'PORT_IN_USE', message: 'x' }),
      'mcp:saveSettings': () => {
        throw new FakeIpcFailure({ code: 'INVALID_ARGUMENT', message: 'ポートは 1024〜65535' });
      },
    });
    setApi(api);
    await useMcpStore().init();
    const wrapper = mount(McpSettingsSection, { global: { plugins: [pinia] } });
    expect(wrapper.find('[data-testid="mcp-port-error"]').exists()).toBe(true);
    await wrapper.get('[data-testid="mcp-port-apply"]').trigger('click');
    await flushPromises();
    expect(wrapper.text()).toContain('ポートは 1024〜65535');
  });

  it('読み込みの失敗をエラーとして保持し、購読を解除できる', async () => {
    setApi(createFakeApi());
    const store = useMcpStore();
    await store.init();
    expect(store.error).toBe('mcp:getSettings');
    store.dispose();
  });
});
