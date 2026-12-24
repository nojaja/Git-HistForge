import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AppEventName, AppEvents } from '@shared/ipc';
import type { ExecutionLogRecord, SessionView, VerificationConfig } from '@shared/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeExternalToolSettings, normalizeUiPreferences } from '../../src/main/domain/app-settings';
import { type DetachedCommand, ExternalLauncher, LaunchError } from '../../src/main/infra/external-launcher';
import { GitCli } from '../../src/main/infra/git-cli';
import { createProcessTreeKiller } from '../../src/main/infra/process-tree-killer';
import { SettingsFile } from '../../src/main/infra/settings-file';
import { AppController, AppError } from '../../src/main/services/app-controller';
import { createTestRepo, type TestRepo } from '../helpers/git-repo';
import { inRepoTask, NODE } from '../helpers/replay-fixture';
import { createTempDir } from '../helpers/temp-dir';
import { createWorkspaceService } from '../helpers/workspace-fixture';

const EDITOR_JSON = 'external-tools.json';

describe('AppController', () => {
  let temp: Awaited<ReturnType<typeof createTempDir>>;
  let source: TestRepo;
  let events: Array<{ name: AppEventName; payload: unknown }>;
  let spawned: DetachedCommand[];
  let opened: string[];
  let controller: AppController;
  let git: GitCli;

  beforeEach(async () => {
    temp = await createTempDir('histforge-app-');
    source = await createTestRepo();
    await source.commit({ 'README.md': 'hello\n', 'secret.txt': 'token\n' }, 'init');
    await source.commit({ 'README.md': 'hello world\n' }, 'second');
    const { service, recent } = createWorkspaceService(temp.path);
    git = new GitCli();
    events = [];
    spawned = [];
    opened = [];
    const externalTools = new SettingsFile(join(temp.path, EDITOR_JSON), normalizeExternalToolSettings);
    controller = new AppController({
      git,
      workspaces: service,
      recent,
      killer: createProcessTreeKiller(),
      platform: process.platform,
      now: () => new Date(Date.UTC(2026, 2, 1)),
      newId: () => 'id',
      launcher: new ExternalLauncher({
        git,
        openPath: async (path) => {
          opened.push(path);
          return '';
        },
        spawnDetached: async (command) => {
          spawned.push(command);
        },
        settings: () => externalTools.read(),
        tempRoot: temp.path,
        platform: process.platform,
      }),
      externalTools,
      uiPreferences: new SettingsFile(join(temp.path, 'ui.json'), normalizeUiPreferences),
      emit: <E extends AppEventName>(name: E, payload: AppEvents[E]) => events.push({ name, payload }),
      logFlushMs: 1,
    });
  });

  afterEach(async () => {
    await controller.shutdown();
    await source.cleanup();
    await temp.cleanup();
  });

  const create = (): Promise<SessionView> =>
    controller.createWorkspace({
      sourceUri: source.path,
      parentDir: temp.path,
      workspaceName: 'ws',
      repoDirName: 'out',
    });

  const lastEvent = <E extends AppEventName>(name: E): AppEvents[E] | undefined =>
    events.filter((event) => event.name === name).at(-1)?.payload as AppEvents[E] | undefined;

  it('ワークスペースが無い状態では操作を NO_ACTIVE_WORKSPACE で拒否する', async () => {
    expect(controller.currentView()).toBeNull();
    await expect(controller.readLog(10)).rejects.toMatchObject({
      name: 'AppError',
      code: 'NO_ACTIVE_WORKSPACE',
      message: 'ワークスペースを開いていません',
    });
    expect(() => controller.replay()).toThrow(AppError);
  });

  it('作成・保存・Dry-Run の結果とセッション変更・ログを通知する', async () => {
    const view = await create();
    expect(view.paths.outputRepo).toBe(join(temp.path, 'ws', 'out'));
    expect(lastEvent('session')?.session.state).toBe('PLANNING');
    expect(await controller.listRecent()).toEqual([expect.objectContaining({ path: view.paths.root })]);

    const recipe = {
      ...view.session.recipe,
      deleteRules: [{ id: 'd1', enabled: true, kind: 'path' as const, pattern: 'secret.txt' }],
    };
    expect(await controller.validateRecipe(recipe)).toEqual([]);
    expect(await controller.validateRecipe({ ...recipe, selectedBranches: [] })).toEqual([
      expect.objectContaining({ code: 'NO_BRANCH_SELECTED' }),
    ]);
    const dryRun = await controller.dryRun(recipe);
    expect(dryRun.totals.commits).toBe(2);
    const saved = await controller.saveRecipe(recipe, view.session.recipe.revision);
    expect(lastEvent('session')?.session.recipe.revision).toBe(saved.revision);
    await expect(controller.saveRecipe(recipe, view.session.recipe.revision)).rejects.toMatchObject({
      code: 'REVISION_CONFLICT',
    });

    const logs = await controller.readLog(1000);
    expect(logs.some((record) => record.kind === 'state')).toBe(true);
    expect(await controller.readLog(1)).toHaveLength(1);
  });

  it('ドライランの要求だけを停止し、同じレシピを再解析できる', async () => {
    const { session } = await create();
    const interrupted = controller.runDryRun(session.recipe, 1);
    expect(lastEvent('dryRunProgress')).toEqual({ requestId: 1, progress: { phase: 'preparing' } });
    controller.cancelDryRun(1);
    await expect(interrupted).rejects.toMatchObject({ code: 'DRY_RUN_CANCELLED', message: 'ドライランを停止しました' });
    const retry = controller.runDryRun(session.recipe, 2);
    controller.cancelDryRun(1);
    await expect(retry).resolves.toMatchObject({ totals: { commits: 2 } });
    expect(lastEvent('dryRunProgress')).toEqual({ requestId: 2, progress: { phase: 'summarizing' } });
    expect(controller.currentView()?.session.state).toBe('PLANNING');
  });

  it('検証設定は問題があれば保存せず、問題がなければ保存する', async () => {
    const view = await create();
    const base = view.session.verification;
    const broken: VerificationConfig = {
      ...base,
      tasks: [
        {
          id: 't',
          name: '',
          enabled: true,
          sourceType: 'in_repo',
          command: 'x',
          workingSubDir: '.',
          env: {},
          timeoutSec: 1,
        },
      ],
    };
    await expect(controller.saveVerification(broken)).rejects.toMatchObject({
      code: 'INVALID_VERIFICATION',
      message: '検証設定にエラーがあります',
      details: [expect.objectContaining({ code: 'EMPTY_TASK_NAME' })],
    });
    const fixed = { ...broken, tasks: [{ ...broken.tasks[0], name: 'build' }] } as VerificationConfig;
    expect(await controller.saveVerification(fixed)).toEqual(fixed);
    expect(controller.currentView()?.session.verification).toEqual(fixed);
  });

  it('リプレイを最後まで進め、最終化後は検証設定を変更できない', async () => {
    const view = await create();
    await controller.replay().start();
    expect(controller.currentView()?.session.state).toBe('READY_TO_FINALIZE');
    await vi.waitFor(() =>
      expect(lastEvent('log')?.some((record) => record.kind === 'state' && record.to === 'READY_TO_FINALIZE')).toBe(
        true,
      ),
    );
    expect(await controller.worktreeChanges()).toEqual([]);
    await controller.replay().finalize();
    expect(controller.currentView()?.session.state).toBe('COMPLETED');
    await expect(
      controller.saveVerification(controller.currentView()?.session.verification as VerificationConfig),
    ).rejects.toMatchObject({
      code: 'NOT_EDITABLE',
      message: '状態 COMPLETED では検証設定を変更できません',
    });
    await controller.closeWorkspace();
    expect(await controller.listRecent()).toMatchObject([{ path: view.paths.root, state: 'COMPLETED' }]);
    const rebuilt = await controller.openWorkspace(view.paths.root, true);
    expect(rebuilt.session).toMatchObject({
      sessionId: view.session.sessionId,
      state: 'PLANNING',
      recipe: view.session.recipe,
      verification: view.session.verification,
      replay: null,
      result: null,
    });
    await expect(controller.openWorkspace(view.paths.root, true)).rejects.toMatchObject({
      code: 'NOT_EDITABLE',
      message: '完了済みのワークスペースを選んでください',
    });
  });

  it('閉じる・開き直すと同じセッションを表示し、閉じたことを通知する', async () => {
    const view = await create();
    await controller.closeWorkspace();
    expect(lastEvent('session')).toBeNull();
    expect((await controller.openWorkspace(view.paths.root)).session.sessionId).toBe(view.session.sessionId);
  });

  it('外部ツール: 未設定はファイラー、設定時はエディタコマンドで開く', async () => {
    const view = await create();
    await controller.open('outputRepo', 'editor');
    await controller.open('scriptDir', 'folder');
    expect(opened).toEqual([view.paths.outputRepo, view.paths.scriptDir]);

    await controller.saveExternalTools({ editorCommand: 'code -n "{path}"', terminalCommand: null });
    expect(JSON.parse(await readFile(join(temp.path, EDITOR_JSON), 'utf8'))).toEqual({
      editorCommand: 'code -n "{path}"',
      terminalCommand: null,
    });
    await controller.open('workspace', 'editor');
    expect(spawned).toEqual([{ command: 'code', args: ['-n', view.paths.root], cwd: view.paths.root }]);
  });

  it('Git の実行ファイルは設定値を使い、未設定に戻すと git に戻る', async () => {
    const tools = { editorCommand: null, terminalCommand: null };
    await controller.saveExternalTools({ ...tools, gitExecutable: 'custom-git' });
    expect(git.executable).toBe('custom-git');
    await controller.saveExternalTools(tools);
    expect(git.executable).toBe('git');
  });

  it('表示設定を保存して読み直せる', async () => {
    const preferences = await controller.uiPreferences();
    const saved = await controller.saveUiPreferences({ ...preferences, compareMode: 'independent' });
    expect(saved.compareMode).toBe('independent');
    expect((await controller.uiPreferences()).compareMode).toBe('independent');
  });

  it('壊れた設定ファイルは初期化せずエラーとする', async () => {
    await writeFile(join(temp.path, EDITOR_JSON), '{broken');
    await expect(controller.externalTools()).rejects.toMatchObject({ code: 'PARSE_ERROR' });
  });

  it('長時間の操作は開始で戻り、実行中の中止は一時停止を経て ABORTED になる', async () => {
    const view = await create();
    await controller.saveVerification({
      ...view.session.verification,
      mode: 'all_commits',
      tasks: [inRepoTask('hang', `${NODE} -e "setTimeout(() => {}, 60000)"`)],
    });
    const history = controller.history();
    const graph = await history.open({ source: 'plan', mode: 'aligned' });
    const rows = { viewId: graph.viewId, side: 'left' as const, start: 0, count: 10 };
    await controller.startReplay({ kind: 'start' });
    expect(['REPLAYING', 'VERIFYING']).toContain(controller.currentView()?.session.state);
    expect(await history.rows(rows)).toHaveLength(2);
    await expect(controller.closeWorkspace()).rejects.toMatchObject({
      code: 'BUSY',
      message: '処理の実行中はワークスペースを閉じられません。一時停止してから閉じてください',
    });
    expect(controller.currentView()?.paths.root).toBe(view.paths.root);
    await controller.runReplay({ kind: 'abort' });
    expect(controller.currentView()?.session.state).toBe('ABORTED');
    await expect(controller.startReplay({ kind: 'start' })).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(await history.rows(rows)).toHaveLength(2);
    await controller.runReplay({ kind: 'reset' });
    expect(controller.currentView()?.session.state).toBe('PLANNING');
    await expect(history.rows(rows)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  }, 60_000);

  it('取り込みは開始で戻り、取り込み中のワークスペースを示す', async () => {
    const root = await controller.startCreateWorkspace({
      sourceUri: source.path,
      parentDir: temp.path,
      workspaceName: 'ws',
      repoDirName: 'out',
    });
    expect(root).toBe(join(temp.path, 'ws'));
    await vi.waitFor(() => expect(controller.currentView()?.session.state).toBe('PLANNING'), { timeout: 30_000 });
    expect(controller.importingWorkspace()).toBeNull();
  }, 60_000);

  it('取り込み中は二重に作成できず、中断できる', async () => {
    const pending = create();
    await expect(create()).rejects.toMatchObject({ code: 'BUSY', message: '取り込みを実行中です' });
    await expect(controller.openWorkspace(temp.path)).rejects.toMatchObject({
      code: 'BUSY',
      message: '取り込みを実行中です',
    });
    controller.cancelImport();
    const result = await pending.then(
      () => 'done',
      (error: { code?: string }) => error.code,
    );
    expect(['done', 'CANCELLED']).toContain(result);
  });
});

describe('ExternalLauncher（git difftool）', () => {
  let repo: TestRepo;
  let temp: Awaited<ReturnType<typeof createTempDir>>;
  let spawned: DetachedCommand[];
  let launcher: ExternalLauncher;

  beforeEach(async () => {
    repo = await createTestRepo();
    temp = await createTempDir('histforge-launch-');
    spawned = [];
    const emptyGlobal = join(temp.path, 'empty.gitconfig');
    await writeFile(emptyGlobal, '[safe]\n\tdirectory = *\n');
    launcher = new ExternalLauncher({
      git: new GitCli({ baseEnv: { ...process.env, GIT_CONFIG_GLOBAL: emptyGlobal, GIT_CONFIG_NOSYSTEM: '1' } }),
      openPath: async () => 'no handler',
      spawnDetached: async (command) => {
        spawned.push(command);
      },
      settings: async () => ({ editorCommand: null, terminalCommand: null }),
      tempRoot: temp.path,
      platform: process.platform,
    });
  });

  afterEach(async () => {
    await launcher.cleanup();
    await repo.cleanup();
    await temp.cleanup();
  });

  it('ファイラーで開けなければ OPEN_FAILED', async () => {
    await expect(launcher.openPath(temp.path)).rejects.toMatchObject({ code: 'OPEN_FAILED' });
  });

  it('diff.tool が未設定なら起動せず DIFFTOOL_NOT_CONFIGURED', async () => {
    const a = await repo.commit({ 'a.txt': '1\n' }, 'a');
    const b = await repo.commit({ 'a.txt': '2\n' }, 'b');
    const error = await launcher.openCommitDiff(repo.path, a, b, 'a.txt').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(LaunchError);
    expect(error).toMatchObject({ code: 'DIFFTOOL_NOT_CONFIGURED' });
    expect(spawned).toEqual([]);
  });

  it('diff.tool があれば、同一リポジトリは difftool、リポジトリをまたぐ比較は一時ファイルで起動する', async () => {
    await repo.run(['config', 'diff.tool', 'fake']);
    const a = await repo.commit({ 'dir/a.txt': 'before\n' }, 'a');
    const b = await repo.commit({ 'dir/a.txt': 'after\n' }, 'b');
    await launcher.openCommitDiff(repo.path, a, b, 'dir/a.txt');
    expect(spawned[0]?.args.slice(-6)).toEqual(['difftool', '--no-prompt', a, b, '--', 'dir/a.txt']);

    const blob = await repo.run(['rev-parse', `${b}:dir/a.txt`]);
    await launcher.openBlobDiff(
      { repo: repo.path, blob: null, path: 'dir/a.txt' },
      { repo: repo.path, blob, path: 'dir/a.txt' },
    );
    const [left, right] = spawned[1]?.args.slice(-2) ?? [];
    expect(await readFile(left as string, 'utf8')).toBe('');
    expect(await readFile(right as string, 'utf8')).toBe('after\n');
    await launcher.cleanup();
    await expect(readFile(right as string)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('起動に失敗したら DIFFTOOL_FAILED / EDITOR_FAILED', async () => {
    await repo.run(['config', 'diff.tool', 'fake']);
    const a = await repo.commit({ 'a.txt': '1\n' }, 'a');
    const failing = new ExternalLauncher({
      git: new GitCli(),
      openPath: async () => '',
      spawnDetached: async () => {
        throw new Error('ENOENT');
      },
      settings: async () => ({ editorCommand: 'missing-editor', terminalCommand: null }),
      tempRoot: temp.path,
      platform: process.platform,
    });
    await expect(failing.openCommitDiff(repo.path, a, a, 'a.txt')).rejects.toMatchObject({ code: 'DIFFTOOL_FAILED' });
    await expect(failing.openInEditor(repo.path)).rejects.toMatchObject({ code: 'EDITOR_FAILED' });
  });
});

describe('セッション・ログの購読', () => {
  it('ExecutionLogRecord の型が通知の型と一致する', () => {
    const payload: AppEvents['log'] = [] satisfies ExecutionLogRecord[];
    expect(payload).toEqual([]);
  });
});
