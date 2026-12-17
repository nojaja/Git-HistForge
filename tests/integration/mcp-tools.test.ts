import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GitCli } from '../../src/main/infra/git-cli';
import { createMcpServer } from '../../src/main/mcp/server';
import type { AppController } from '../../src/main/services/app-controller';
import { createControllerFixture } from '../helpers/app-controller-fixture';
import { createTestRepo, type TestRepo } from '../helpers/git-repo';
import { createTempDir } from '../helpers/temp-dir';
import { GIT_OK } from '../helpers/workspace-fixture';

/** ツールの結果（成功は構造化データ、失敗はエラー本体）。 */
interface ToolOutcome {
  isError: boolean;
  data: Record<string, unknown>;
}

describe('MCP ツール（メモリ内トランスポート）', () => {
  let temp: Awaited<ReturnType<typeof createTempDir>>;
  let source: TestRepo;
  let controller: AppController;
  let client: Client;

  beforeEach(async () => {
    temp = await createTempDir('histforge-mcp-');
    source = await createTestRepo();
    await source.commit({ 'README.md': 'hello SECRET\n', 'secret.txt': 'token\n' }, 'init');
    await source.commit({ 'README.md': 'hello SECRET world\n' }, 'second');
    controller = createControllerFixture(temp.path).controller;
    const server = createMcpServer({ controller, gitEnvironment: async () => GIT_OK, version: '0.0.0-test' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    client = new Client({ name: 'test-agent', version: '1.0.0' });
    await client.connect(clientTransport);
  });

  afterEach(async () => {
    await client.close();
    await controller.shutdown();
    await source.cleanup();
    await temp.cleanup();
  });

  /**
   * ツールを呼び、結果を構造化データまたはエラー本体として返す。
   * @param name ツール名
   * @param args 引数
   * @returns 結果
   */
  async function call(name: string, args: Record<string, unknown> = {}): Promise<ToolOutcome> {
    const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
    const text = result.content[0]?.type === 'text' ? result.content[0].text : '{}';
    const data = (result.structuredContent ?? JSON.parse(text)) as Record<string, unknown>;
    return { isError: result.isError === true, data };
  }

  /**
   * ワークスペースを作り、取り込みの完了を待つ。
   * @returns ワークスペースのパス
   */
  async function createWorkspace(): Promise<string> {
    const created = await call('workspace_create', { sourceUri: source.path, parentDir: temp.path, name: 'ws' });
    expect(created.isError).toBe(false);
    const waited = await call('replay_wait', { until: 'any_change', timeoutMs: 60_000 });
    expect(waited.data['state']).toBe('PLANNING');
    return created.data['workspacePath'] as string;
  }

  it('ツール一覧に push・remote 設定・任意の git コマンドのツールがない', async () => {
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(['rules_set_replacements', 'session_finalize', 'diff_get']));
    expect(names.filter((name) => /push|remote|git_exec|shell/i.test(name))).toEqual([]);
    const finalize = tools.find((tool) => tool.name === 'session_finalize');
    expect(finalize?.annotations?.destructiveHint).toBe(true);
    expect(finalize?.outputSchema).toBeDefined();
  });

  it('ワークスペースを開いていなければ NO_ACTIVE_WORKSPACE を返す', async () => {
    const result = await call('session_get');
    expect(result).toEqual({
      isError: true,
      data: { code: 'NO_ACTIVE_WORKSPACE', message: expect.any(String) },
    });
  });

  it('取り込み → 置換・削除ルール → リプレイ → 最終化まで実行でき、remote は空のまま', async () => {
    await createWorkspace();
    const { data: rules } = await call('rules_get');
    const revision = rules['revision'] as number;

    const replaced = await call('rules_set_replacements', {
      baseRevision: revision,
      rules: [
        {
          id: 'r1',
          enabled: true,
          pattern: 'SECRET',
          replacement: 'xxx',
          isRegex: false,
          caseSensitive: true,
          targets: { fileContent: true, filePath: false, commitMessage: false, authorCommitter: false },
        },
      ],
    });
    expect(replaced.data['revision']).toBe(revision + 1);
    const removed = await call('rules_set_file_removals', {
      baseRevision: revision + 1,
      rules: [{ id: 'd1', enabled: true, kind: 'path', pattern: 'secret.txt' }],
      emptyCommitPolicy: 'drop',
    });
    expect(removed.isError).toBe(false);

    const dryRun = await call('plan_dry_run');
    expect(dryRun.data['ruleHits']).toMatchObject({ r1: { commits: 2 } });
    expect(dryRun.data['blocked']).toBe(false);

    const started = await call('replay_start');
    expect(started.isError).toBe(false);
    const finished = await call('replay_wait', { until: 'finished', timeoutMs: 120_000 });
    expect(finished.data).toMatchObject({ reached: true, state: 'READY_TO_FINALIZE' });

    const unconfirmed = await call('session_finalize');
    expect(unconfirmed.data['code']).toBe('CONFIRMATION_REQUIRED');
    expect(controller.currentView()?.session.state).toBe('READY_TO_FINALIZE');

    await call('session_finalize', { confirm: true });
    const completed = await call('replay_wait', { until: 'finished', timeoutMs: 120_000 });
    expect(completed.data['state']).toBe('COMPLETED');

    const summary = await call('completion_get_summary');
    expect(summary.data['summary']).toMatchObject({ remoteVerifiedEmpty: true, purgeVerified: true });
    const outputRepo = summary.data['outputRepoPath'] as string;
    expect(await new GitCli().runText(['remote'], { cwd: outputRepo })).toBe('');

    const logs = await call('log_get', { types: ['mcp_call'], limit: 1000 });
    const records = logs.data['records'] as Array<{ tool: string; resultCode: string; clientName: string }>;
    expect(records.map((record) => [record.tool, record.resultCode])).toEqual(
      expect.arrayContaining([
        ['rules_set_replacements', 'OK'],
        ['session_finalize', 'CONFIRMATION_REQUIRED'],
        ['session_finalize', 'OK'],
      ]),
    );
    expect(records.every((record) => record.clientName === 'test-agent')).toBe(true);
  });

  it('履歴内のパスを検索でき、不正な glob は INVALID_ARGUMENT を返す', async () => {
    await createWorkspace();
    const found = await call('plan_search_paths', { query: 'secret' });
    expect(found).toEqual({ isError: false, data: { paths: ['secret.txt'], total: 1, truncated: false } });
    const invalid = await call('plan_search_paths', { query: '/root/*' });
    expect(invalid.data['code']).toBe('INVALID_ARGUMENT');
  });

  it('古い baseRevision は REVISION_CONFLICT、誤ったルールは INVALID_ARGUMENT を返し、レシピを変えない', async () => {
    await createWorkspace();
    const revision = (await call('rules_get')).data['revision'] as number;
    await call('rules_set_options', { baseRevision: revision, rewriteCommitHashesInMessages: false });

    const conflict = await call('rules_set_squashes', { baseRevision: revision, squashes: [] });
    expect(conflict.data['code']).toBe('REVISION_CONFLICT');
    const invalid = await call('rules_set_replacements', {
      baseRevision: revision + 1,
      rules: [
        {
          id: 'bad',
          enabled: true,
          pattern: '(',
          replacement: '',
          isRegex: true,
          caseSensitive: true,
          targets: { fileContent: true, filePath: false, commitMessage: false, authorCommitter: false },
        },
      ],
    });
    expect(invalid.data['code']).toBe('INVALID_ARGUMENT');
    expect((await call('rules_get')).data['revision']).toBe(revision + 1);
  });

  it('confirm なしの取り消せない操作は CONFIRMATION_REQUIRED で状態を変えない', async () => {
    await createWorkspace();
    for (const name of ['replay_abort', 'replay_reset_to_planning', 'replay_skip_verification', 'verification_set']) {
      const args = name === 'verification_set' ? { config: controller.currentView()?.session.verification } : {};
      expect((await call(name, args)).data['code']).toBe('CONFIRMATION_REQUIRED');
    }
    expect(controller.currentView()?.session.state).toBe('PLANNING');
  });

  it('状態が合わない操作は INVALID_STATE と現在・許可される状態を返す', async () => {
    await createWorkspace();
    const result = await call('replay_rerun_verification');
    expect(result.data).toMatchObject({
      code: 'INVALID_STATE',
      details: { state: 'PLANNING', allowed: ['PAUSED_VERIFY_FAILED'] },
    });
  });
});
