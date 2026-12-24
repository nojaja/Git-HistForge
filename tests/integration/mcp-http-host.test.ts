import { Agent, request } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { McpHostError, McpHttpHost, tokenMatches } from '../../src/main/mcp/http-host';

const TOKEN = 't'.repeat(43);
const OTHER_TOKEN = 'u'.repeat(43);
const INITIALIZE = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '1' } },
});

const LIST_TOOLS = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });

interface RawResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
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
 * @param agent 接続に使うエージェント（省略時は既定）
 * @param body 本文（省略時は initialize）
 * @returns 応答
 */
function post(
  port: number,
  path: string,
  headers: Record<string, string>,
  agent?: Agent,
  body: string = INITIALIZE,
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'POST',
        ...(agent ? { agent } : {}),
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }),
        );
      },
    );
    req.on('error', reject);
    req.end(body);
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

  it.each<[string, string, Record<string, string>, number, unknown]>([
    [
      'トークン不一致',
      '/mcp',
      { authorization: `Bearer ${OTHER_TOKEN}` },
      401,
      { error: 'アクセストークンが違います' },
    ],
    ['許可しない Host', '/mcp', { host: 'evil.example:80' }, 403, { error: '許可されていない Host です' }],
    ['許可しない Origin', '/mcp', { origin: 'http://evil.example' }, 403, { error: '許可されていない Origin です' }],
    ['/mcp 以外のパス', '/other', {}, 404, { error: 'エンドポイントは /mcp です' }],
    [
      '未知のセッション ID',
      '/mcp',
      { 'mcp-session-id': 'unknown' },
      404,
      { jsonrpc: '2.0', error: { code: -32001, message: 'セッションが見つかりません' }, id: null },
    ],
  ])('%s の拒否は JSON の本文で理由を返す', async (_name, path, headers, status, body) => {
    const response = await post(port, path, { authorization: `Bearer ${TOKEN}`, ...headers });
    expect(response.status).toBe(status);
    expect(response.headers['content-type']).toBe('application/json');
    expect(JSON.parse(response.body)).toEqual(body);
    expect(response.headers['www-authenticate']).toBe(status === 401 ? 'Bearer' : undefined);
  });

  it.each<[string, string, number]>([
    ['小文字の bearer', `bearer ${TOKEN}`, 200],
    ['複数の空白と末尾の空白', `Bearer   ${TOKEN}  `, 200],
    ['先頭に余分な文字', `xBearer ${TOKEN}`, 401],
    ['トークンの後に余分な語', `Bearer ${TOKEN} extra`, 401],
    ['トークンの一部', `Bearer ${TOKEN.slice(1)}`, 401],
  ])('Authorization（%s）は %s', async (_name, authorization, status) => {
    expect((await post(port, '/mcp', { authorization })).status).toBe(status);
  });

  it('接続がなければ開始・停止で接続数を通知しない', async () => {
    await host.start(port, TOKEN);
    await host.stop();
    expect(clientCounts).toEqual([]);
  });

  it('待ち受け中に開始し直しても、同じポートで待ち受けられる', async () => {
    await host.start(port, OTHER_TOKEN);
    expect((await post(port, '/mcp', { authorization: `Bearer ${OTHER_TOKEN}` })).status).toBe(200);
  });

  it('停止は keep-alive の接続を待たずに終わり、すぐ同じポートで待ち受けられる', async () => {
    const agent = new Agent({ keepAlive: true });
    try {
      await post(port, '/other', { authorization: `Bearer ${TOKEN}` }, agent);
      const started = Date.now();
      await host.stop();
      expect(Date.now() - started).toBeLessThan(2000);
      const next = new McpHttpHost({ createServer: createTestServer });
      await next.start(port, TOKEN);
      await next.stop();
    } finally {
      agent.destroy();
    }
  });

  it('セッションを終了すると接続数が減り、通知される', async () => {
    const client = await connect(port, TOKEN);
    expect(host.clients).toBe(1);
    await (client.transport as StreamableHTTPClientTransport).terminateSession();
    await expect.poll(() => host.clients).toBe(0);
    expect(clientCounts).toEqual([1, 0]);
    await client.close();
  });

  it('停止すると接続を切断し、接続数 0 を一度だけ通知する', async () => {
    const first = await connect(port, TOKEN);
    const second = await connect(port, TOKEN);
    await host.stop();
    expect(host.clients).toBe(0);
    expect(clientCounts).toEqual([1, 2, 0]);
    await Promise.all([first.close(), second.close()]);
  });

  it('初期化でない要求は接続にせず、作った MCP サーバーを閉じる', async () => {
    await host.stop();
    const servers: McpServer[] = [];
    const counting = new McpHttpHost({
      createServer: () => {
        const server = createTestServer();
        vi.spyOn(server, 'close');
        servers.push(server);
        return server;
      },
    });
    await counting.start(port, TOKEN);
    try {
      const response = await post(port, '/mcp', { authorization: `Bearer ${TOKEN}` }, undefined, LIST_TOOLS);
      expect(response.status).toBe(400);
      expect(counting.clients).toBe(0);
      expect(servers).toHaveLength(1);
      expect(servers[0]?.close).toHaveBeenCalledTimes(1);
      const client = await connect(port, TOKEN);
      expect(servers[1]?.close).not.toHaveBeenCalled();
      await client.close();
    } finally {
      await counting.stop();
    }
  });

  it('待ち受け開始後のサーバーのエラーではプロセスを落とさない', async () => {
    const server = (host as unknown as { http: { emit(event: string, error: Error): boolean } }).http;
    // 待ち受けの開始を待つ once の処理が残っていても、2 回目以降のエラーも受け止める
    expect(() => server.emit('error', new Error('socket'))).not.toThrow();
    expect(() => server.emit('error', new Error('socket'))).not.toThrow();
    expect((await post(port, '/mcp', { authorization: `Bearer ${TOKEN}` })).status).toBe(200);
  });

  it('接続の準備で失敗した要求は 500 と理由を返す', async () => {
    await host.stop();
    const failing = new McpHttpHost({
      createServer: () => {
        throw new Error('サーバーを作れません');
      },
    });
    await failing.start(port, TOKEN);
    try {
      const response = await post(port, '/mcp', { authorization: `Bearer ${TOKEN}` });
      expect(response.status).toBe(500);
      expect(JSON.parse(response.body)).toEqual({ error: 'サーバーを作れません' });
    } finally {
      await failing.stop();
    }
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
    expect(failure).toMatchObject({
      name: 'McpHostError',
      code: 'PORT_IN_USE',
      message: `ポート ${port} は使用中です`,
    });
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
