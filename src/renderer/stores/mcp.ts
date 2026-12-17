import type { McpSettings, McpSettingsUpdate, McpStatus } from '@shared/types';
import { defineStore } from 'pinia';
import { ref } from 'vue';
import { call, errorMessage, useApi } from '../api';

/** MCP エンドポイントの待ち受けアドレス（docs/specs/mcp-interface.md 3.1）。 */
export const MCP_ENDPOINT_HOST = '127.0.0.1';

/**
 * 1. 処理名: エンドポイント URL
 * 2. 処理概要: ポートから MCP エンドポイントの URL を作る。
 * 3. 実装理由: ステータスバーと接続設定の雛形で同じ URL を使うため。
 * @param port ポート
 * @returns URL
 */
export function mcpEndpoint(port: number): string {
  return `http://${MCP_ENDPOINT_HOST}:${port}/mcp`;
}

/**
 * 1. 処理名: 接続設定の雛形
 * 2. 処理概要: エンドポイント URL と Authorization ヘッダーを含む MCP クライアント設定（JSON）を作る。
 * 3. 実装理由: 利用者が MCP クライアントへ貼り付けるだけで接続できるようにするため（docs/specs/gui-views.md 2.6）。
 * @param port ポート
 * @param token アクセストークン
 * @returns 設定の JSON 文字列
 */
export function mcpClientConfig(port: number, token: string): string {
  const server = { type: 'http', url: mcpEndpoint(port), headers: { Authorization: `Bearer ${token}` } };
  return JSON.stringify({ mcpServers: { 'git-histforge': server } }, null, 2);
}

/** MCP サーバーの設定と状態（docs/specs/gui-views.md 2.6）。 */
export const useMcpStore = defineStore('mcp', () => {
  const settings = ref<McpSettings | null>(null);
  const status = ref<McpStatus>({ state: 'disabled' });
  const error = ref<string | null>(null);
  let unsubscribe: (() => void) | null = null;

  /**
   * 1. 処理名: 読み込みと購読
   * 2. 処理概要: 設定と状態を取得し、状態の変化を購読する。
   * 3. 実装理由: ステータスバーに待ち受け・接続数を即時に表示するため。
   * @returns 完了
   */
  async function init(): Promise<void> {
    unsubscribe?.();
    unsubscribe = useApi().on('mcpStatus', (next) => {
      status.value = next;
    });
    try {
      settings.value = await call('mcp:getSettings');
      status.value = await call('mcp:getStatus');
    } catch (caught) {
      error.value = errorMessage(caught);
    }
  }

  /**
   * 1. 処理名: 購読の解除
   * 2. 処理概要: 状態の購読をやめる。
   * 3. 実装理由: 画面の破棄時に通知を受け続けないため。
   */
  function dispose(): void {
    unsubscribe?.();
    unsubscribe = null;
  }

  /**
   * 1. 処理名: 設定の保存
   * 2. 処理概要: 有効化とポートを保存する（Main 側で待ち受けをやり直す）。
   * 3. 実装理由: 有効化すると即座に待ち受け、無効化すると停止するため。
   * @param update 変更
   * @returns 成功なら true
   */
  async function save(update: McpSettingsUpdate): Promise<boolean> {
    return apply(() => call('mcp:saveSettings', update));
  }

  /**
   * 1. 処理名: トークンの再生成
   * 2. 処理概要: トークンを再生成する（既存の接続は切断される）。
   * 3. 実装理由: 漏れたおそれのあるトークンを無効にするため。
   * @returns 成功なら true
   */
  async function regenerateToken(): Promise<boolean> {
    return apply(() => call('mcp:regenerateToken'));
  }

  /**
   * 1. 処理名: 設定変更の反映
   * 2. 処理概要: 変更を実行し、返った設定を反映する。失敗はエラーとして保持する。
   * 3. 実装理由: 保存と再生成で同じ成否の扱いをするため。
   * @param operation 変更
   * @returns 成功なら true
   */
  async function apply(operation: () => Promise<McpSettings>): Promise<boolean> {
    error.value = null;
    try {
      settings.value = await operation();
      return true;
    } catch (caught) {
      error.value = errorMessage(caught);
      return false;
    }
  }

  return { settings, status, error, init, dispose, save, regenerateToken };
});
