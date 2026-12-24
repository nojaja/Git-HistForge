import { join } from 'node:path';
import type { McpSettings, McpStatus } from '@shared/types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { normalizeMcpSettings } from '../../../../src/main/domain/app-settings';
import { SettingsFile } from '../../../../src/main/infra/settings-file';
import { McpToolError } from '../../../../src/main/mcp/errors';
import { McpHostError, type McpHttpHost } from '../../../../src/main/mcp/http-host';
import { McpManager } from '../../../../src/main/mcp/manager';
import { createTempDir } from '../../../helpers/temp-dir';

const PORT = 47390;

/**
 * 少し待つ（呼び出し側が完了を待たずに進むと、記録が欠けて検出できるようにする）。
 * @returns 完了
 */
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

/** 待ち受けの呼び出しを、完了した時点で記録する偽のホスト。 */
class FakeHost {
  readonly calls: string[] = [];
  failure: Error | null = null;

  async start(port: number, token: string): Promise<void> {
    await tick();
    this.calls.push(`start:${port}:${token.length}`);
    if (this.failure) throw this.failure;
  }

  async stop(): Promise<void> {
    await tick();
    this.calls.push('stop');
  }

  async replaceToken(token: string): Promise<void> {
    await tick();
    this.calls.push(`replace:${token}`);
  }
}

describe('McpManager', () => {
  let dir: Awaited<ReturnType<typeof createTempDir>>;
  let settings: SettingsFile<McpSettings>;
  let host: FakeHost;
  let statuses: McpStatus[];
  let manager: McpManager;
  let tokens: number;

  beforeEach(async () => {
    dir = await createTempDir();
    settings = new SettingsFile(join(dir.path, 'mcp-settings.json'), normalizeMcpSettings);
    host = new FakeHost();
    statuses = [];
    tokens = 0;
    manager = new McpManager({
      settings,
      host: host as unknown as McpHttpHost,
      newToken: () => String(++tokens).repeat(43).slice(0, 43),
      onStatus: (status) => statuses.push(status),
    });
  });

  afterEach(async () => {
    await dir.cleanup();
  });

  it('既定（無効）では待ち受けない', async () => {
    await manager.init();
    expect(host.calls).toEqual(['stop']);
    expect(manager.status()).toEqual({ state: 'disabled' });
  });

  it('初めて有効にするとトークンを生成して待ち受け、設定を保存する', async () => {
    const saved = await manager.update({ enabled: true, port: PORT });
    expect(saved.token).toHaveLength(43);
    expect(host.calls).toEqual([`start:${PORT}:43`]);
    expect(manager.status()).toEqual({ state: 'listening', port: PORT, clients: 0 });
    expect(await settings.read()).toEqual(saved);
  });

  it('有効のまま保存されていれば起動時に待ち受け、トークンは保つ', async () => {
    const first = await manager.update({ enabled: true, port: PORT });
    await manager.init();
    expect((await settings.read()).token).toBe(first.token);
    expect(tokens).toBe(1);
  });

  it('接続数の変化は待ち受け中のときだけ通知する', async () => {
    manager.clientsChanged(3);
    expect(statuses).toEqual([]);
    await manager.update({ enabled: true, port: PORT });
    manager.clientsChanged(2);
    expect(statuses.at(-1)).toEqual({ state: 'listening', port: PORT, clients: 2 });
  });

  it.each<[string, Error, string]>([
    ['ポート使用中', new McpHostError('PORT_IN_USE', 'ポート 47390 は使用中です'), 'PORT_IN_USE'],
    ['その他の失敗', new Error('boom'), 'START_FAILED'],
  ])('待ち受けの失敗（%s）をエラー状態として通知する', async (_name, failure, code) => {
    host.failure = failure;
    await manager.update({ enabled: true, port: PORT });
    expect(manager.status()).toMatchObject({ state: 'error', port: PORT, code, message: failure.message });
  });

  it.each([80, 70000, 1.5])('範囲外のポート %s は INVALID_ARGUMENT', async (port) => {
    const failure = await manager.update({ enabled: true, port }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(McpToolError);
    expect(failure).toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: 'ポートは 1024〜65535 の整数で指定してください',
    });
    expect(host.calls).toEqual([]);
  });

  it('無効のまま保存してもトークンは作らない', async () => {
    const saved = await manager.update({ enabled: false, port: PORT });
    expect(saved).toEqual({ enabled: false, port: PORT, token: null });
    expect(tokens).toBe(0);
    expect(host.calls).toEqual(['stop']);
  });

  it('トークンなしで有効と保存されていれば、起動時にトークンを作って保存する', async () => {
    await settings.write({ enabled: true, port: PORT, token: null });
    await manager.init();
    expect((await settings.read()).token).toHaveLength(43);
    expect(host.calls).toEqual([`start:${PORT}:43`]);
  });

  it('無効にすると待ち受けを止める', async () => {
    await manager.update({ enabled: true, port: PORT });
    await manager.update({ enabled: false, port: PORT });
    expect(host.calls.at(-1)).toBe('stop');
    expect(manager.status()).toEqual({ state: 'disabled' });
  });

  it('トークンを再生成すると保存してホストへ反映し、終了処理で停止する', async () => {
    const first = await manager.update({ enabled: true, port: PORT });
    const renewed = await manager.regenerateToken();
    expect(renewed.token).not.toBe(first.token);
    expect(host.calls).toContain(`replace:${renewed.token}`);
    expect(await manager.settings()).toEqual(renewed);
    await manager.shutdown();
    expect(host.calls.at(-1)).toBe('stop');
  });
});
