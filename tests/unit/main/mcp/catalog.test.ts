import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MCP_SERVER_NAME } from '../../../../src/main/mcp/server';
import { connectFakeMcp, createFakeController, type FakeMcp } from '../../../helpers/mcp-fake';

// MCP で公開するサーバー情報・利用の手引き・ツール定義（名前・タイトル・説明・入出力スキーマ・注釈）は、
// 外部のクライアントとの約束（docs/specs/mcp-interface.md）である。意図しない変更を差分で検出するため、
// 一覧全体を JSON ファイルと照合する。仕様を変えたときは `vitest run -u` で更新し、差分をレビューする。
describe('MCP の公開カタログ', () => {
  let mcp: FakeMcp;

  beforeEach(async () => {
    mcp = await connectFakeMcp(createFakeController());
  });

  afterEach(async () => {
    await mcp.close();
  });

  it('サーバー情報・手引き・ツール定義が公開カタログと一致する', async () => {
    const { tools } = await mcp.client.listTools();
    const catalog = {
      server: mcp.client.getServerVersion(),
      instructions: mcp.client.getInstructions()?.split('\n'),
      tools,
    };
    expect(catalog.server?.name).toBe(MCP_SERVER_NAME);
    await expect(`${JSON.stringify(catalog, null, 2)}\n`).toMatchFileSnapshot('./__snapshots__/mcp-catalog.json.snap');
  });
});
