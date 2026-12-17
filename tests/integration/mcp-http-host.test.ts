import { request } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { McpHostError, McpHttpHost, tokenMatches } from '../../src/main/mcp/http-host';

const TOKEN = 't'.repeat(43);
const OTHER_TOKEN = 'u'.repeat(43);
const INITIALIZE = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '1' } },
});

interface RawResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
}

/**
 * 空いているポートを1つ得る。
 * @returns ポート
 */
async function freePort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (address === null || typeof address === 'string') throw new Error('ポートを得られません');
  return address.port;
}

/**
 * Host などのヘッダーを指定して POST する（fetch では Host を差し替えられないため）。
 * @param port ポート
 * @param path パス
 * @param headers ヘッダー
 * @returns 応答
 */
function post(port: number, path: string, headers: Record<string, string>): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...headers,
        },
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers }));
      },
    );
    req.on('error', reject);
    req.end(INITIALIZE);
  });
}

/**
 * 指定のトークンで接続したクライアントを作る。
 * @param port ポート
 * @param token トークン
 * @returns 接続したクライアント
 */
async function connect(port: number, token: string): Promise<Client> {
  const client = new Client({ name: 'http-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return client;
}

/**
 * 試験用の MCP サーバー（ツール1つ）を作る。
 * @returns MCP サーバー
 */
function createTestServer(): McpServer {
  const server = new McpServer({ name: 'test', version: '1.0.0' });
  server.registerTool('ping', { description: 'ping' }, () => ({ content: [{ type: 'text', text: 'pong' }] }));
  return server;
}

describe('McpHttpHost', () => {
  let port: number;
  let host: McpHttpHost;
  const clientCounts: number[] = [];

  beforeEach(async () => {
    port = await freePort();
    clientCounts.length = 0;
    host = new McpHttpHost({ createServer: createTestServer, onClientsChanged: (n) => clientCounts.push(n) });
    await host.start(port, TOKEN);
  });

  afterEach(async () => {
    await host.stop();
  });

  it('正しいトークンのクライアントはツールを呼べ、接続数が通知される', async () => {
    const client = await connect(port, TOKEN);
    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name)).toEqual(['ping']);
    expect(host.clients).toBe(1);
    expect(clientCounts).toContain(1);
    await client.close();
  });

  it.each<[string, string, Record<string, string>, number]>([
    ['トークンなし', '/mcp', {}, 401],
    ['トークン不一致', '/mcp', { authorization: `Bearer ${OTHER_TOKEN}` }, 401],
    ['Bearer 以外', '/mcp', { authorization: `Basic ${TOKEN}` }, 401],
    ['許可しない Host', '/mcp', { host: 'evil.example:80', authorization: `Bearer ${TOKEN}` }, 403],
    ['許可しない Origin', '/mcp', { origin: 'http://evil.example', authorization: `Bearer ${TOKEN}` }, 403],
    ['/mcp 以外のパス', '/other', { authorization: `Bearer ${TOKEN}` }, 404],
    ['未知のセッション ID', '/mcp', { authorization: `Bearer ${TOKEN}`, 'mcp-session-id': 'unknown' }, 404],
  ])('%s は %#: 拒否する', async (_name, path, headers, status) => {
    const response = await post(port, path, headers);
    expect(response.status).toBe(status);
    if (status === 401) expect(response.headers['www-authenticate']).toBe('Bearer');
  });

  it('localhost の Host と同一の Origin は受け付ける', async () => {
    const response = await post(port, '/mcp', {
      host: `localhost:${port}`,
      origin: `http://localhost:${port}`,
      authorization: `Bearer ${TOKEN}`,
    });
    expect(response.status).toBe(200);
  });

  it('使用中のポートは PORT_IN_USE とし、別のポートを試さない', async () => {
    const second = new McpHttpHost({ createServer: createTestServer });
    const failure = await second.start(port, TOKEN).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(McpHostError);
    expect((failure as McpHostError).code).toBe('PORT_IN_USE');
    await second.stop();
  });

  it('トークンを差し替えると既存の接続を切断し、旧トークンは拒否する', async () => {
    const client = await connect(port, TOKEN);
    await host.replaceToken(OTHER_TOKEN);
    expect(host.clients).toBe(0);
    expect(clientCounts.at(-1)).toBe(0);
    expect((await post(port, '/mcp', { authorization: `Bearer ${TOKEN}` })).status).toBe(401);
    const renewed = await connect(port, OTHER_TOKEN);
    expect((await renewed.listTools()).tools).toHaveLength(1);
    await Promise.all([renewed.close(), client.close()]);
  });

  it('停止すると接続を受け付けない', async () => {
    await host.stop();
    await expect(post(port, '/mcp', { authorization: `Bearer ${TOKEN}` })).rejects.toThrow();
  });
});

describe('tokenMatches', () => {
  it.each<[string, string, boolean]>([
    [TOKEN, TOKEN, true],
    [TOKEN, OTHER_TOKEN, false],
    ['short', TOKEN, false],
  ])('%s と %s の一致は %s', (actual, expected, matches) => {
    expect(tokenMatches(actual, expected)).toBe(matches);
  });
});
