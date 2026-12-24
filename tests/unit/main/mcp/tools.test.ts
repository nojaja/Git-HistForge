import type { ExecutionLogRecord, PauseInfo, PlannedCommit, SessionState, SessionView } from '@shared/types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDefaultVerificationConfig } from '../../../../src/main/domain/session-defaults';
import { compareSourceFor } from '../../../../src/main/mcp/history-views';
import { connectFakeMcp, createFakeController, type FakeController, type FakeMcp } from '../../../helpers/mcp-fake';
import { sessionView } from '../../../helpers/session-view';

const AT = '2026-01-01T00:00:00.000Z';
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const PAUSED: readonly SessionState[] = ['PAUSED_CONFLICT', 'PAUSED_VERIFY_FAILED', 'PAUSED_USER'];

/**
 * 状態と一時停止情報を指定したセッションを作る。
 * @param state 状態
 * @param pause 一時停止情報
 * @returns セッション
 */
function viewIn(state: SessionState, pause: PauseInfo | null = null): SessionView {
  return sessionView({
    state,
    session: {
      replay: {
        recipeRevision: 1,
        totalCommits: 4,
        confirmedCount: 2,
        startedAt: AT,
        finishedAt: null,
        current: null,
        pause,
      },
    },
  });
}

/**
 * INVALID_STATE のサービスエラーを作る。
 * @returns エラー
 */
function invalidState(): Error {
  return Object.assign(new Error('状態が違います'), { code: 'INVALID_STATE' });
}

/**
 * 指定時間だけ待つ。
 * @param ms 待ち時間
 * @returns 完了
 */
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** squash の結果コミットの SHA（試験用）。 */
const SQUASH_RESULT = 'squash-result';

describe('MCP ツール（偽の AppController）', () => {
  let controller: FakeController;
  let mcp: FakeMcp;

  beforeEach(async () => {
    controller = createFakeController(viewIn('PLANNING'));
    mcp = await connectFakeMcp(controller, async () => ({
      status: 'ok',
      version: { major: 2, minor: 50, patch: 1 },
      raw: 'git version 2.50.1',
      required: { major: 2, minor: 38, patch: 0 },
    }));
  });

  afterEach(async () => {
    await mcp.close();
  });

  describe('共通の応答と記録', () => {
    it('成功はテキストにも同じ JSON を返し、参照系は実行ログへ記録しない', async () => {
      const result = (await mcp.client.callTool({ name: 'session_get', arguments: {} })) as {
        content: Array<{ type: string; text: string }>;
        structuredContent: unknown;
      };
      expect(result.content).toHaveLength(1);
      expect(JSON.parse(result.content[0]?.text ?? '')).toEqual(result.structuredContent);
      expect(controller.appendLog).not.toHaveBeenCalled();
    });

    it('参照系の失敗も記録しない', async () => {
      controller.view = null;
      expect((await mcp.call('rules_get')).data['code']).toBe('NO_ACTIVE_WORKSPACE');
      expect(controller.appendLog).not.toHaveBeenCalled();
    });

    it('変更系の成功は記録が終わってから返し、引数の要約とクライアント名を残す', async () => {
      let recorded = false;
      controller.appendLog.mockImplementation(async () => {
        await delay(20);
        recorded = true;
      });
      await mcp.call('replay_pause');
      expect(recorded).toBe(true);
      expect(controller.appendLog).toHaveBeenCalledWith({
        kind: 'mcp_call',
        tool: 'replay_pause',
        clientName: 'fake-agent',
        resultCode: 'OK',
        argsSummary: '',
      });
    });

    it('変更系の失敗はエラーコードで記録し、記録の失敗では結果を変えない', async () => {
      controller.appendLog.mockRejectedValue(new Error('closed'));
      const result = await mcp.call('replay_abort', { confirm: false });
      expect(result.data['code']).toBe('CONFIRMATION_REQUIRED');
      expect(controller.appendLog).toHaveBeenCalledWith(
        expect.objectContaining({
          tool: 'replay_abort',
          resultCode: 'CONFIRMATION_REQUIRED',
          argsSummary: 'confirm=false',
        }),
      );
    });

    it('INVALID_STATE には現在の状態と元の詳細を付ける', async () => {
      controller.startReplay.mockRejectedValue(Object.assign(invalidState(), { details: { why: 'x' } }));
      const result = await mcp.call('replay_start');
      expect(result).toEqual({
        isError: true,
        data: {
          code: 'INVALID_STATE',
          message: '状態が違います',
          details: { state: 'PLANNING', allowed: ['PLANNING'], info: { why: 'x' } },
        },
      });
    });

    it('実行できる状態を定めないツールの INVALID_STATE は、状態だけを付ける', async () => {
      controller.openWorkspace.mockRejectedValue(invalidState());
      const result = await mcp.call('workspace_open', { path: '/ws' });
      expect(result.data['details']).toStrictEqual({ state: 'PLANNING' });
    });

    it('ワークスペースがなければ INVALID_STATE の状態は null', async () => {
      controller.view = null;
      controller.updateRecipe.mockRejectedValue(invalidState());
      const result = await mcp.call('rules_set_squashes', { baseRevision: 1, squashes: [] });
      expect(result.data['details']).toEqual({ state: null, allowed: ['PLANNING'] });
    });

    it.each<[string, string]>([
      ['replay_skip_verification', 'このコミットの検証をスキップして確定します。検証されていないコミットが残ります'],
      ['replay_abort', 'リプレイを中止します。確定済みのコミットは再計画（replay_reset_to_planning）で破棄されます'],
      [
        'replay_reset_to_planning',
        '出力リポジトリと確定済みのコミットを破棄して作り直します。この操作は取り消せません',
      ],
      ['session_finalize', '旧オブジェクトを除去します。この操作は取り消せません'],
    ])('%s は confirm: true がなければ CONFIRMATION_REQUIRED で、操作の影響を伝える', async (name, message) => {
      expect(await mcp.call(name)).toEqual({ isError: true, data: { code: 'CONFIRMATION_REQUIRED', message } });
      expect(controller.startReplay).not.toHaveBeenCalled();
      expect(controller.runReplay).not.toHaveBeenCalled();
    });

    it('SHA の形式が違えば検証のメッセージを返す', async () => {
      const result = (await mcp.client.callTool({
        name: 'commit_get',
        arguments: { side: 'source', sha: 'A'.repeat(40) },
      })) as { isError?: boolean; content: Array<{ text: string }> };
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain('SHA は小文字 16 進 40 桁で指定してください');
      expect(controller.historyService.commitBySha).not.toHaveBeenCalled();
    });
  });

  describe('リプレイの操作', () => {
    const view = viewIn('PAUSED_VERIFY_FAILED');
    it.each<[string, Record<string, unknown>, 'startReplay' | 'runReplay', object, readonly SessionState[]]>([
      ['replay_start', {}, 'startReplay', { kind: 'start' }, ['PLANNING']],
      [
        'replay_retry_verification',
        { files: ['a.txt'], edit: { message: 'm' } },
        'startReplay',
        { kind: 'retry', files: ['a.txt'], edit: { message: 'm' } },
        ['PAUSED_VERIFY_FAILED'],
      ],
      [
        'replay_retry_verification',
        {},
        'startReplay',
        { kind: 'retry', files: null, edit: null },
        ['PAUSED_VERIFY_FAILED'],
      ],
      ['replay_rerun_verification', {}, 'startReplay', { kind: 'rerun' }, ['PAUSED_VERIFY_FAILED']],
      ['replay_recover_head', {}, 'runReplay', { kind: 'recoverHead' }, ['PAUSED_VERIFY_FAILED', 'PAUSED_CONFLICT']],
      ['replay_skip_verification', { confirm: true }, 'startReplay', { kind: 'skip' }, ['PAUSED_VERIFY_FAILED']],
      [
        'replay_abort',
        { confirm: true },
        'runReplay',
        { kind: 'abort' },
        [...PAUSED, 'READY_TO_FINALIZE', 'REPLAYING', 'VERIFYING'],
      ],
      [
        'replay_reset_to_planning',
        { confirm: true },
        'runReplay',
        { kind: 'reset' },
        ['ABORTED', 'FAILED', 'COMPLETED'],
      ],
      ['session_finalize', { confirm: true }, 'startReplay', { kind: 'finalize' }, ['READY_TO_FINALIZE', 'FAILED']],
    ])('%s %o は %s(%o) を呼び、状態が合わなければ %o を返す', async (name, args, method, command, states) => {
      controller.view = view;
      const ok = await mcp.call(name, args);
      expect(ok.isError).toBe(false);
      expect(ok.data['state']).toBe('PAUSED_VERIFY_FAILED');
      expect(controller[method]).toHaveBeenCalledWith(command);
      expect(controller.appendLog).toHaveBeenCalledWith(expect.objectContaining({ tool: name, resultCode: 'OK' }));

      controller[method].mockRejectedValue(invalidState());
      const rejected = await mcp.call(name, args);
      expect(rejected.data).toMatchObject({ code: 'INVALID_STATE', details: { allowed: states } });
    });

    it('処理の完了を待つ操作は、完了後の状態を返す', async () => {
      controller.runReplay.mockImplementation(async () => {
        await delay(20);
        controller.view = viewIn('ABORTED');
      });
      expect((await mcp.call('replay_abort', { confirm: true })).data['state']).toBe('ABORTED');
    });

    it.each<[SessionState, Record<string, unknown>, object]>([
      ['PAUSED_CONFLICT', {}, { kind: 'resolve', force: false }],
      ['PAUSED_CONFLICT', { force: true }, { kind: 'resolve', force: true }],
      ['PAUSED_CONFLICT', { force: false }, { kind: 'resolve', force: false }],
      ['PAUSED_USER', { force: true }, { kind: 'resume' }],
    ])('replay_resume は %s %o で %o を開始する', async (state, args, command) => {
      controller.view = viewIn(state);
      expect((await mcp.call('replay_resume', args)).isError).toBe(false);
      expect(controller.startReplay).toHaveBeenCalledWith(command);
    });

    it('replay_resume は続行できない状態なら INVALID_STATE と続行できる状態を返す', async () => {
      controller.view = viewIn('PAUSED_VERIFY_FAILED');
      expect(await mcp.call('replay_resume')).toEqual({
        isError: true,
        data: {
          code: 'INVALID_STATE',
          message: '状態 PAUSED_VERIFY_FAILED では続行できません',
          details: { state: 'PAUSED_VERIFY_FAILED', allowed: ['PAUSED_CONFLICT', 'PAUSED_USER'] },
        },
      });
      expect(controller.startReplay).not.toHaveBeenCalled();
    });

    it('replay_pause は一時停止を要求して現在の状態を返す', async () => {
      controller.view = viewIn('REPLAYING');
      expect((await mcp.call('replay_pause')).data['state']).toBe('REPLAYING');
      expect(controller.requestPause).toHaveBeenCalledTimes(1);
    });

    it('replay_wait はワークスペースがなければ待たずに NO_ACTIVE_WORKSPACE を返す', async () => {
      controller.view = null;
      const started = Date.now();
      const result = await mcp.call('replay_wait', { until: 'any_change', timeoutMs: 3000 });
      expect(result.data['code']).toBe('NO_ACTIVE_WORKSPACE');
      expect(Date.now() - started).toBeLessThan(2000);
    });

    it('replay_wait は到達したかと状態を返し、進捗トークンがあれば確定数を通知する', async () => {
      controller.view = viewIn('REPLAYING');
      const progress: Array<[number, number | undefined, string | undefined]> = [];
      const waiting = mcp.client.callTool(
        { name: 'replay_wait', arguments: { until: 'finished', timeoutMs: 5000 } },
        undefined,
        { onprogress: (p) => progress.push([p.progress, p.total, p.message]) },
      );
      await expect.poll(() => controller.listeners.size).toBe(1);
      controller.publish(
        sessionView({
          state: 'REPLAYING',
          session: { replay: { ...(viewIn('REPLAYING').session.replay as object), confirmedCount: 3 } as never },
        }),
      );
      controller.publish(viewIn('READY_TO_FINALIZE'));
      const result = (await waiting) as { structuredContent: Record<string, unknown> };
      expect(result.structuredContent).toMatchObject({ reached: true, state: 'READY_TO_FINALIZE' });
      await expect.poll(() => progress).toEqual([[3, 4, 'REPLAYING']]);
    });
  });

  describe('レシピ・プラン', () => {
    /**
     * 計画済みコミットを作る。
     * @param origSha 元 SHA
     * @param outcome 結果
     * @param direct 直接の影響
     * @returns 計画済みコミット
     */
    const planned = (origSha: string, outcome: PlannedCommit['outcome'], direct: boolean): PlannedCommit =>
      ({ origSha, outcome, direct }) as PlannedCommit;
    const commits = [
      planned('reused', 'reused', false),
      planned('direct', 'rewritten', true),
      planned('propagated', 'rewritten', false),
      planned('dropped', 'dropped_empty', true),
      planned('into-next', 'squashed_into_next', false),
      planned(SQUASH_RESULT, 'squash_result', true),
    ];
    const dryRunResult = {
      recipeRevision: 3,
      totals: { commits: 6, direct: 3, propagated: 1, reused: 1, dropped: 1, squashed: 2 },
      ruleHits: {},
      deletedPaths: [],
      commits,
      warnings: [],
      refMap: [],
      verificationTargets: [SHA_A, SHA_B],
      blocked: false,
    };

    beforeEach(() => {
      controller.dryRun.mockResolvedValue(dryRunResult);
    });

    it.each<[string, string[]]>([
      ['all', ['reused', 'direct', 'propagated', 'dropped', 'into-next', SQUASH_RESULT]],
      ['affected', ['direct', 'propagated', 'dropped', 'into-next', SQUASH_RESULT]],
      ['direct', ['direct', 'dropped', SQUASH_RESULT]],
      ['propagated', ['propagated', 'into-next']],
      ['dropped', ['dropped']],
      ['squashed', ['into-next', SQUASH_RESULT]],
    ])('plan_get_affected_commits の filter: %s', async (filter, expected) => {
      const { data } = await mcp.call('plan_get_affected_commits', { filter });
      expect((data['commits'] as PlannedCommit[]).map((commit) => commit.origSha)).toEqual(expected);
      expect(data['total']).toBe(expected.length);
    });

    it('plan_get_affected_commits は offset と limit で範囲を返し、total は絞り込み後の件数', async () => {
      const { data } = await mcp.call('plan_get_affected_commits', { filter: 'all', offset: 1, limit: 2 });
      expect(data).toEqual({ total: 6, commits: [commits[1], commits[2]] });
    });

    it('plan_dry_run はドロップ予定の元 SHA と検証対象数を返す', async () => {
      const { data } = await mcp.call('plan_dry_run');
      expect(data).toEqual({
        recipeRevision: 3,
        totals: dryRunResult.totals,
        ruleHits: {},
        deletedPaths: [],
        droppedCommits: ['dropped'],
        warnings: [],
        refMap: [],
        verificationTargetCount: 2,
        blocked: false,
      });
      expect(controller.dryRun).toHaveBeenCalledWith(controller.view?.session.recipe);
    });

    it('plan_search_paths は query の既定を空文字で検索する', async () => {
      controller.searchPaths.mockResolvedValue({ paths: [], total: 0, truncated: false });
      await mcp.call('plan_search_paths');
      expect(controller.searchPaths).toHaveBeenCalledWith({ query: '', limit: 100 });
    });

    it('rules_get は保存済みのレシピと版数を返す', async () => {
      const recipe = controller.view?.session.recipe;
      expect((await mcp.call('rules_get')).data).toEqual({ revision: recipe?.revision, recipe });
    });

    it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
      ['rules_set_replacements', { rules: [] }, { replaceRules: [] }],
      ['rules_set_file_removals', { rules: [] }, { deleteRules: [], emptyCommitPolicy: 'drop' }],
      ['rules_set_file_removals', { rules: [], emptyCommitPolicy: 'keep' }, { emptyCommitPolicy: 'keep' }],
      ['rules_set_squashes', { squashes: [] }, { squashes: [] }],
      [
        'rules_set_commit_edits',
        { edits: { [SHA_A]: { message: 'm' } } },
        { commitEdits: { [SHA_A]: { message: 'm' } } },
      ],
      ['rules_set_options', {}, { selectedBranches: ['main'], rewriteCommitHashesInMessages: true }],
      [
        'rules_set_options',
        {
          selectedBranches: ['develop'],
          binaryExtensionDenylist: ['.bin'],
          applyMessageRulesToTagMessage: true,
          rewriteCommitHashesInMessages: false,
        },
        {
          selectedBranches: ['develop'],
          binaryExtensionDenylist: ['.bin'],
          applyMessageRulesToTagMessage: true,
          rewriteCommitHashesInMessages: false,
        },
      ],
    ])('%s %o はレシピを %o に変え、新しい版数を返す', async (name, args, expected) => {
      const base = controller.view?.session.recipe;
      let changed: unknown;
      controller.updateRecipe.mockImplementation(async (_revision: number, change: (recipe: unknown) => unknown) => {
        changed = change(base);
        return { revision: 8 };
      });
      const result = await mcp.call(name, { baseRevision: 7, ...args });
      expect(result.data).toEqual({ revision: 8 });
      expect(controller.updateRecipe).toHaveBeenCalledWith(7, expect.any(Function));
      expect(changed).toMatchObject(expected);
      expect(changed).toMatchObject({ ...base, ...expected });
    });

    it.each<[string, Record<string, unknown>]>([
      ['rules_set_replacements', { rules: [] }],
      ['rules_set_file_removals', { rules: [] }],
      ['rules_set_commit_edits', { edits: {} }],
      ['rules_set_options', {}],
    ])('%s は計画中でなければ INVALID_STATE と PLANNING を返す', async (name, args) => {
      controller.updateRecipe.mockRejectedValue(invalidState());
      const result = await mcp.call(name, { baseRevision: 1, ...args });
      expect(result.data).toMatchObject({ code: 'INVALID_STATE', details: { allowed: ['PLANNING'] } });
    });

    it('verification_get / verification_set は検証設定を返し、変更できる状態を伝える', async () => {
      const config = createDefaultVerificationConfig();
      expect((await mcp.call('verification_get')).data).toEqual({ config: controller.view?.session.verification });
      controller.saveVerification.mockResolvedValue(config);
      expect((await mcp.call('verification_set', { config, confirm: true })).data).toEqual({ config });
      expect(controller.saveVerification).toHaveBeenCalledWith(config);
      controller.saveVerification.mockRejectedValue(invalidState());
      const rejected = await mcp.call('verification_set', { config, confirm: true });
      expect(rejected.data).toMatchObject({ details: { allowed: ['PLANNING', ...PAUSED] } });
    });
  });

  describe('状態参照', () => {
    const conflict: PauseInfo = {
      reason: 'conflict',
      kind: 'path_collision',
      files: ['a.txt'],
      collisions: [{ path: 'a.txt', sources: ['A.txt', 'a.txt'] }],
      at: AT,
    };
    const verifyFailed: PauseInfo = {
      reason: 'verify_failed',
      taskId: 't1',
      taskName: 'test',
      exitCode: 1,
      timedOut: false,
      killedByUser: false,
      at: AT,
    };
    const log = [
      {
        v: 1,
        seq: 1,
        at: AT,
        kind: 'task_start',
        runId: 'r1',
        taskId: 't1',
        taskName: 'test',
        attempt: 1,
        command: 'c',
        cwd: '.',
        shell: 'cmd',
        envKeys: [],
      },
      { v: 1, seq: 2, at: AT, kind: 'output', runId: 'r1', stream: 'stdout', text: 'failed\n' },
      { v: 1, seq: 3, at: AT, kind: 'app', level: 'info', message: 'm' },
    ] as ExecutionLogRecord[];

    it('pause_get_details はコンフリクトのファイルと衝突を返し、タスクの出力は返さない', async () => {
      controller.view = viewIn('PAUSED_CONFLICT', conflict);
      controller.worktreeChanges.mockResolvedValue([{ path: 'a.txt', status: 'M' }]);
      controller.readAllLogs.mockResolvedValue(log);
      expect((await mcp.call('pause_get_details')).data).toEqual({
        state: 'PAUSED_CONFLICT',
        pause: conflict,
        currentCommit: null,
        workingTree: '/ws/repo',
        conflictFiles: ['a.txt'],
        collisions: conflict.collisions,
        changedFiles: [{ path: 'a.txt', status: 'M' }],
        failedTaskLog: [],
      });
    });

    it('pause_get_details は検証の失敗ではタスクの出力を返し、コンフリクトの項目は空', async () => {
      controller.view = viewIn('PAUSED_VERIFY_FAILED', verifyFailed);
      controller.readAllLogs.mockResolvedValue(log);
      expect((await mcp.call('pause_get_details')).data).toMatchObject({
        conflictFiles: [],
        collisions: [],
        failedTaskLog: ['failed'],
      });
    });

    it.each<[string, SessionView]>([
      ['一時停止中でない', viewIn('REPLAYING', conflict)],
      ['一時停止情報がない', viewIn('PAUSED_USER', null)],
    ])('pause_get_details は%s場合 INVALID_STATE', async (_name, view) => {
      controller.view = view;
      const result = await mcp.call('pause_get_details');
      expect(result.data).toMatchObject({
        code: 'INVALID_STATE',
        message: `状態 ${view.session.state} は一時停止中ではありません`,
        details: { allowed: PAUSED },
      });
    });

    it('log_get は末尾の連番を返す', async () => {
      controller.readAllLogs.mockResolvedValue(log);
      expect((await mcp.call('log_get', { limit: 1 })).data).toEqual({ records: [log[2]], lastSeq: 3 });
      controller.readAllLogs.mockResolvedValue([]);
      expect((await mcp.call('log_get')).data).toEqual({ records: [], lastSeq: null });
    });

    it('completion_get_summary は完了サマリと手動 push のコマンド例を返す', async () => {
      const result = { remoteVerifiedEmpty: true };
      controller.view = sessionView({ state: 'COMPLETED', session: { result: result as never } });
      expect((await mcp.call('completion_get_summary')).data).toEqual({
        summary: result,
        outputRepoPath: '/ws/repo',
        commands: [
          'git log --graph --all --decorate',
          'git remote add origin https://example.com/repo.git',
          'git push --force --all',
          'git push --force --tags',
        ],
      });
    });

    it.each<[string, SessionView]>([
      ['完了していない', sessionView({ state: 'FAILED', session: { result: {} as never } })],
      ['完了サマリがない', sessionView({ state: 'COMPLETED' })],
    ])('completion_get_summary は%s場合 INVALID_STATE', async (_name, view) => {
      controller.view = view;
      expect((await mcp.call('completion_get_summary')).data).toMatchObject({
        code: 'INVALID_STATE',
        message: `状態 ${view.session.state} では完了サマリがありません`,
        details: { allowed: ['COMPLETED'] },
      });
    });
  });

  describe('ワークスペース・セッション', () => {
    it('session_get は状態・進捗・ブランチ（名前順）を返す', async () => {
      controller.view = viewIn('REPLAYING');
      expect((await mcp.call('session_get')).data).toEqual({
        workspacePath: '/ws',
        outputRepoPath: '/ws/repo',
        scriptDir: '/ws/script',
        state: 'REPLAYING',
        importing: false,
        recipeRevision: controller.view.session.recipe.revision,
        sourceUri: 'https://example.com/repo.git',
        branches: ['develop', 'main'],
        progress: { totalCommits: 4, confirmedCount: 2, current: null },
        pause: null,
        lastError: null,
      });
    });

    it('session_get は取り込み中なら importing: true の要約を返し、何も開いていなければ NO_ACTIVE_WORKSPACE', async () => {
      controller.view = null;
      controller.importing = '/ws/new';
      expect((await mcp.call('session_get')).data).toEqual({
        workspacePath: '/ws/new',
        outputRepoPath: null,
        scriptDir: null,
        state: 'INITIALIZING',
        importing: true,
        recipeRevision: null,
        sourceUri: null,
        branches: [],
        progress: null,
        pause: null,
        lastError: null,
      });
      controller.importing = null;
      expect((await mcp.call('session_get')).data).toEqual({
        code: 'NO_ACTIVE_WORKSPACE',
        message: 'ワークスペースを開いていません',
      });
      expect((await mcp.call('verification_get')).data['message']).toBe('ワークスペースを開いていません');
    });

    it.each<[Record<string, unknown>, Record<string, unknown>]>([
      [{}, { sourceUri: 's', parentDir: '/p', workspaceName: 'n' }],
      [{ branches: ['main'] }, { sourceUri: 's', parentDir: '/p', workspaceName: 'n', branches: ['main'] }],
    ])('workspace_create %o は取り込みを始めて INITIALIZING を返す', async (extra, request) => {
      controller.startCreateWorkspace.mockResolvedValue('/p/n');
      const result = await mcp.call('workspace_create', { sourceUri: 's', parentDir: '/p', name: 'n', ...extra });
      expect(result.data).toEqual({ workspacePath: '/p/n', state: 'INITIALIZING' });
      expect(controller.startCreateWorkspace).toHaveBeenCalledWith(request);
    });

    it('workspace_open は開いたワークスペースの要約を返す', async () => {
      controller.openWorkspace.mockResolvedValue(viewIn('PAUSED_USER'));
      expect((await mcp.call('workspace_open', { path: '/ws' })).data['state']).toBe('PAUSED_USER');
      expect(controller.openWorkspace).toHaveBeenCalledWith('/ws');
    });

    it('get_git_environment・workspace_list_recent は環境と最近のワークスペースを返す', async () => {
      expect((await mcp.call('get_git_environment')).data).toEqual({
        status: 'ok',
        version: '2.50.1',
        required: '2.38.0',
        message: null,
      });
      controller.listRecent.mockResolvedValue([{ path: '/ws' }]);
      expect((await mcp.call('workspace_list_recent')).data).toEqual({ workspaces: [{ path: '/ws' }] });
    });
  });

  describe('履歴', () => {
    /**
     * 行を作る（layout は MCP では返さない）。
     * @param sha コミット
     * @returns 行
     */
    const row = (sha: string) => ({ sha, subject: sha, layout: { lane: 0 } });
    const info = { viewId: 'v1', left: { rowCount: 10 }, right: { rowCount: 7 } };

    beforeEach(() => {
      controller.historyService.open.mockResolvedValue(info);
    });

    it.each<[SessionState, string]>([
      ['INITIALIZING', 'plan'],
      ['PLANNING', 'plan'],
      ['REPLAYING', 'replay'],
      ['READY_TO_FINALIZE', 'replay'],
      ['COMPLETED', 'output'],
    ])('compareSourceFor(%s) は %s', (state, source) => {
      expect(compareSourceFor(state)).toBe(source);
    });

    it.each<[string, string, string]>([
      ['source', 'output', 'left'],
      ['output', 'output', 'right'],
      ['predicted', 'plan', 'right'],
    ])('history_graph_get（%s）は %s の %s 側の行を描画データなしで返す', async (side, source, viewSide) => {
      controller.historyService.rows.mockResolvedValue([row('c1')]);
      const { data } = await mcp.call('history_graph_get', { side, offset: 2, limit: 3 });
      expect(data).toEqual({
        side,
        total: viewSide === 'left' ? 10 : 7,
        rows: [{ sha: 'c1', subject: 'c1' }],
      });
      expect(controller.historyService.open).toHaveBeenCalledWith({ source, mode: 'independent' });
      expect(controller.historyService.rows).toHaveBeenCalledWith({ viewId: 'v1', side: viewSide, start: 2, count: 3 });
    });

    it('history_compare_get は左右を行番号付きでそろえ、総行数は長い側に合わせる', async () => {
      controller.view = viewIn('REPLAYING');
      controller.historyService.rows.mockImplementation(async ({ side }: { side: string }) =>
        side === 'left' ? [row('l1'), row('l2')] : [row('r1')],
      );
      const { data } = await mcp.call('history_compare_get', { offset: 4, limit: 2 });
      expect(data).toEqual({
        source: 'replay',
        total: 10,
        rows: [
          { index: 4, left: { sha: 'l1', subject: 'l1' }, right: { sha: 'r1', subject: 'r1' } },
          { index: 5, left: { sha: 'l2', subject: 'l2' }, right: null },
        ],
      });
      expect(controller.historyService.open).toHaveBeenCalledWith({ source: 'replay', mode: 'aligned' });
    });

    it('history_compare_get は右側の総行数が長ければそれを返す', async () => {
      controller.historyService.open.mockResolvedValue({ viewId: 'v1', left: { rowCount: 2 }, right: { rowCount: 9 } });
      controller.historyService.rows.mockResolvedValue([]);
      expect((await mcp.call('history_compare_get')).data).toEqual({ source: 'plan', total: 9, rows: [] });
    });

    it('同じセッションの版ではビューを使い回し、版が変わったら開き直す', async () => {
      controller.historyService.rows.mockResolvedValue([]);
      await mcp.call('history_graph_get', { side: 'source' });
      await mcp.call('history_graph_get', { side: 'output' });
      expect(controller.historyService.open).toHaveBeenCalledTimes(1);
      controller.version = 2;
      await mcp.call('history_graph_get', { side: 'source' });
      expect(controller.historyService.open).toHaveBeenCalledTimes(2);
    });

    it('ビューが閉じられていたら（NOT_FOUND）開き直して読み直す', async () => {
      controller.historyService.rows
        .mockRejectedValueOnce(Object.assign(new Error('closed'), { code: 'NOT_FOUND' }))
        .mockResolvedValue([row('c1')]);
      const { data } = await mcp.call('history_graph_get', { side: 'source' });
      expect(data['rows']).toEqual([{ sha: 'c1', subject: 'c1' }]);
      expect(controller.historyService.open).toHaveBeenCalledTimes(2);
      await mcp.call('history_graph_get', { side: 'source' });
      expect(controller.historyService.open).toHaveBeenCalledTimes(2);
    });

    it('ビューの読み出しの NOT_FOUND 以外のエラーはそのまま返す', async () => {
      controller.historyService.rows.mockRejectedValue(Object.assign(new Error('boom'), { code: 'EACCES' }));
      expect((await mcp.call('history_graph_get', { side: 'source' })).data).toEqual({
        code: 'INTERNAL_ERROR',
        message: 'boom',
        details: { cause: 'EACCES' },
      });
      expect(controller.historyService.open).toHaveBeenCalledTimes(1);
    });

    it('ワークスペースがなければ NO_ACTIVE_WORKSPACE', async () => {
      controller.view = null;
      expect((await mcp.call('history_graph_get', { side: 'source' })).data['code']).toBe('NO_ACTIVE_WORKSPACE');
      expect(controller.historyService.open).not.toHaveBeenCalled();
    });

    it('commit_get・diff_get は履歴サービスの結果を返す', async () => {
      controller.historyService.commitBySha.mockResolvedValue({ sha: SHA_A });
      expect((await mcp.call('commit_get', { side: 'source', sha: SHA_A })).data).toEqual({ commit: { sha: SHA_A } });
      expect(controller.historyService.commitBySha).toHaveBeenCalledWith({ side: 'source', sha: SHA_A });
      controller.historyService.diffBySha.mockResolvedValue({ files: [], total: 0, truncated: false });
      const from = { side: 'source', sha: SHA_A };
      const to = { side: 'output', sha: SHA_B };
      await mcp.call('diff_get', { from, to });
      expect(controller.historyService.diffBySha).toHaveBeenCalledWith(from, to, null);
      await mcp.call('diff_get', { from, to, path: 'a.txt' });
      expect(controller.historyService.diffBySha).toHaveBeenLastCalledWith(from, to, 'a.txt');
    });
  });
});
