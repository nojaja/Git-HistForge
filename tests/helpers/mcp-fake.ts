import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { GitEnvironment, SessionView } from '@shared/types';
import { vi } from 'vitest';
import { createMcpServer } from '../../src/main/mcp/server';
import type { AppController, SessionViewListener } from '../../src/main/services/app-controller';

/** MCP の単体テスト用の偽の AppController（ツールが使う操作だけを持つ）。 */
export interface FakeController {
  view: SessionView | null;
  importing: string | null;
  version: number;
  listeners: Set<SessionViewListener>;
  currentView: () => SessionView | null;
  importingWorkspace: () => string | null;
  sessionVersion: () => number;
  onSession: (listener: SessionViewListener) => () => void;
  appendLog: ReturnType<typeof vi.fn>;
  readAllLogs: ReturnType<typeof vi.fn>;
  worktreeChanges: ReturnType<typeof vi.fn>;
  updateRecipe: ReturnType<typeof vi.fn>;
  dryRun: ReturnType<typeof vi.fn>;
  searchPaths: ReturnType<typeof vi.fn>;
  saveVerification: ReturnType<typeof vi.fn>;
  startReplay: ReturnType<typeof vi.fn>;
  runReplay: ReturnType<typeof vi.fn>;
  startCreateWorkspace: ReturnType<typeof vi.fn>;
  openWorkspace: ReturnType<typeof vi.fn>;
  listRecent: ReturnType<typeof vi.fn>;
  requestPause: ReturnType<typeof vi.fn>;
  replay: () => { requestPause: () => void };
  historyService: {
    open: ReturnType<typeof vi.fn>;
    rows: ReturnType<typeof vi.fn>;
    commitBySha: ReturnType<typeof vi.fn>;
    diffBySha: ReturnType<typeof vi.fn>;
  };
  history: () => FakeController['historyService'];
  /** セッションの変化を通知する。 */
  publish: (view: SessionView | null) => void;
}

/**
 * 偽の AppController を作る。
 * @param view 開いているワークスペース
 * @returns 偽の AppController
 */
export function createFakeController(view: SessionView | null = null): FakeController {
  const requestPause = vi.fn();
  const historyService = {
    open: vi.fn(),
    rows: vi.fn(),
    commitBySha: vi.fn(),
    diffBySha: vi.fn(),
  };
  const fake: FakeController = {
    view,
    importing: null,
    version: 1,
    listeners: new Set(),
    currentView: () => fake.view,
    importingWorkspace: () => fake.importing,
    sessionVersion: () => fake.version,
    onSession: (listener) => {
      fake.listeners.add(listener);
      return () => fake.listeners.delete(listener);
    },
    appendLog: vi.fn(async () => undefined),
    readAllLogs: vi.fn(async () => []),
    worktreeChanges: vi.fn(async () => []),
    updateRecipe: vi.fn(),
    dryRun: vi.fn(),
    searchPaths: vi.fn(),
    saveVerification: vi.fn(),
    startReplay: vi.fn(async () => undefined),
    runReplay: vi.fn(async () => undefined),
    startCreateWorkspace: vi.fn(),
    openWorkspace: vi.fn(),
    listRecent: vi.fn(async () => []),
    requestPause,
    replay: () => ({ requestPause }),
    historyService,
    history: () => historyService,
    publish: (next) => {
      fake.view = next;
      for (const listener of [...fake.listeners]) listener(next);
    },
  };
  return fake;
}

/** ツールの結果（成功は構造化データ、失敗はエラー本体）。 */
export interface ToolOutcome {
  isError: boolean;
  data: Record<string, unknown>;
}

/** 偽の AppController につないだ MCP クライアント。 */
export interface FakeMcp {
  client: Client;
  call: (name: string, args?: Record<string, unknown>) => Promise<ToolOutcome>;
  close: () => Promise<void>;
}

/**
 * 偽の AppController で MCP サーバーを作り、メモリ内トランスポートでクライアントをつなぐ。
 * @param controller 偽の AppController
 * @param gitEnvironment git 環境
 * @param clientName クライアント名
 * @returns 接続したクライアント
 */
export async function connectFakeMcp(
  controller: FakeController,
  gitEnvironment: () => Promise<GitEnvironment> = async () => {
    throw new Error('gitEnvironment は使わない');
  },
  clientName = 'fake-agent',
): Promise<FakeMcp> {
  const server = createMcpServer({
    controller: controller as unknown as AppController,
    gitEnvironment,
    version: '9.9.9-test',
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: clientName, version: '1.0.0' });
  await client.connect(clientTransport);
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<ToolOutcome> => {
    const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
    const first = result.content[0];
    const text = first?.type === 'text' ? first.text : '{}';
    const data = (result.structuredContent ?? JSON.parse(text)) as Record<string, unknown>;
    return { isError: result.isError === true, data };
  };
  return { client, call, close: () => client.close() };
}
