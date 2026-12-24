import { join } from 'node:path';
import { APP_EVENT_CHANNEL } from '@shared/ipc';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const USER_DATA = '/user-data';
  const GIT_EXE = 'C:/git/git.exe';
  const windows: FakeWindow[] = [];
  class FakeWindow {
    readonly options: unknown;
    readonly events = new Map<string, (...args: unknown[]) => unknown>();
    readonly once = vi.fn((name: string, handler: (...args: unknown[]) => unknown) => this.events.set(name, handler));
    readonly on = vi.fn((name: string, handler: (...args: unknown[]) => unknown) => this.events.set(name, handler));
    readonly show = vi.fn();
    readonly loadURL = vi.fn(async () => undefined);
    readonly loadFile = vi.fn(async () => undefined);
    readonly isDestroyed = vi.fn(() => false);
    readonly isMinimized = vi.fn(() => false);
    readonly restore = vi.fn();
    readonly focus = vi.fn();
    readonly navigation = new Map<string, (...args: unknown[]) => unknown>();
    readonly webContents = {
      send: vi.fn(),
      setWindowOpenHandler: vi.fn(),
      on: vi.fn((name: string, handler: (...args: unknown[]) => unknown) => this.navigation.set(name, handler)),
    };
    constructor(options: unknown) {
      this.options = options;
      windows.push(this);
    }
    static getAllWindows = vi.fn(() => windows);
  }
  const appHandlers = new Map<string, (...args: unknown[]) => unknown>();
  let ready: () => void = () => undefined;
  const app = {
    isPackaged: true,
    requestSingleInstanceLock: vi.fn(() => true),
    quit: vi.fn(),
    on: vi.fn((name: string, handler: (...args: unknown[]) => unknown) => appHandlers.set(name, handler)),
    whenReady: vi.fn(() => new Promise<void>((resolve) => (ready = resolve))),
    getPath: vi.fn(() => USER_DATA),
    getVersion: vi.fn(() => '1.2.3'),
  };
  const controller = {
    deps: null as Record<string, unknown> | null,
    currentView: vi.fn((): unknown => null),
    shutdown: vi.fn(async () => undefined),
  };
  const manager = {
    deps: null as Record<string, unknown> | null,
    init: vi.fn(async () => undefined),
    shutdown: vi.fn(async () => undefined),
    clientsChanged: vi.fn(),
  };
  return {
    USER_DATA,
    GIT_EXE,
    FakeWindow,
    windows,
    app,
    appHandlers,
    fireReady: () => ready(),
    dialog: { showMessageBoxSync: vi.fn(() => 1), showOpenDialog: vi.fn() },
    ipcMain: { handle: vi.fn() },
    shell: { openPath: vi.fn(async () => '') },
    controller,
    manager,
    hostDeps: null as Record<string, unknown> | null,
    launcherDeps: null as Record<string, unknown> | null,
    workspaceDeps: null as Record<string, unknown> | null,
    environmentDeps: null as Record<string, unknown> | null,
    gitDeps: null as Record<string, unknown> | null,
    git: { executable: 'git' } as { executable: string },
    killer: { kill: vi.fn() },
    settingsFiles: [] as Array<{ path: string; normalize: unknown }>,
    externalSettings: vi.fn(async (): Promise<Record<string, unknown>> => ({ gitExecutable: GIT_EXE })),
    recentPaths: [] as string[],
    probeGitVersion: vi.fn(),
    createMcpServer: vi.fn((_options: unknown) => 'server'),
    createIpcHandlers: vi.fn((services: unknown) => ({ services })),
    registerIpcHandlers: vi.fn(),
    existsSync: vi.fn(() => false),
  };
});

vi.mock('electron', () => ({
  app: mocks.app,
  BrowserWindow: mocks.FakeWindow,
  dialog: mocks.dialog,
  ipcMain: mocks.ipcMain,
  shell: mocks.shell,
}));
vi.mock('node:fs', async (original) => ({ ...(await original<object>()), existsSync: mocks.existsSync }));
vi.mock('../../../src/main/services/app-controller', () => ({
  AppController: vi.fn(function (deps: Record<string, unknown>) {
    mocks.controller.deps = deps;
    return mocks.controller;
  }),
}));
vi.mock('../../../src/main/services/workspace-service', () => ({
  WorkspaceService: vi.fn(function (deps: Record<string, unknown>) {
    mocks.workspaceDeps = deps;
  }),
}));
vi.mock('../../../src/main/services/environment-service', () => ({
  createEnvironmentService: (deps: Record<string, unknown>) => {
    mocks.environmentDeps = deps;
    return { getGitEnvironment: vi.fn(async () => 'environment') };
  },
}));
vi.mock('../../../src/main/mcp/manager', () => ({
  McpManager: vi.fn(function (deps: Record<string, unknown>) {
    mocks.manager.deps = deps;
    return mocks.manager;
  }),
}));
vi.mock('../../../src/main/mcp/http-host', () => ({
  McpHttpHost: vi.fn(function (deps: Record<string, unknown>) {
    mocks.hostDeps = deps;
  }),
}));
vi.mock('../../../src/main/mcp/server', () => ({ createMcpServer: mocks.createMcpServer }));
vi.mock('../../../src/main/infra/external-launcher', () => ({
  ExternalLauncher: vi.fn(function (deps: Record<string, unknown>) {
    mocks.launcherDeps = deps;
  }),
  spawnDetachedProcess: 'spawnDetachedProcess',
}));
vi.mock('../../../src/main/infra/git-cli', () => ({
  GitCli: vi.fn(function (deps: Record<string, unknown>) {
    mocks.gitDeps = deps;
    return mocks.git;
  }),
}));
vi.mock('../../../src/main/infra/git-version-probe', () => ({ probeGitVersion: mocks.probeGitVersion }));
vi.mock('../../../src/main/infra/process-tree-killer', () => ({ createProcessTreeKiller: () => mocks.killer }));
vi.mock('../../../src/main/infra/recent-workspaces', () => ({
  RecentWorkspaces: vi.fn(function (path: string) {
    mocks.recentPaths.push(path);
  }),
}));
vi.mock('../../../src/main/infra/settings-file', () => ({
  SettingsFile: class {
    readonly path: string;
    constructor(path: string, normalize: unknown) {
      this.path = path;
      mocks.settingsFiles.push({ path, normalize });
    }
    read(): Promise<unknown> {
      return this.path.endsWith('external-tools.json') ? mocks.externalSettings() : Promise.resolve({});
    }
  },
}));
vi.mock('../../../src/main/ipc/register-handlers', () => ({
  createIpcHandlers: mocks.createIpcHandlers,
  registerIpcHandlers: mocks.registerIpcHandlers,
}));

const DEV_URL = 'http://localhost:5173';

/** main プロセスの入口を読み込む。 */
async function load(ready = true): Promise<void> {
  vi.resetModules();
  await import('../../../src/main/index');
  if (ready) {
    mocks.fireReady();
    await vi.waitFor(() => expect(mocks.windows.length).toBeGreaterThan(0));
  }
}

/** 作成したウィンドウ。 */
function window(index = 0): InstanceType<typeof mocks.FakeWindow> {
  const found = mocks.windows[index];
  if (!found) throw new Error('ウィンドウがありません');
  return found;
}

/** アプリのイベントを発火する。 */
function fireApp(name: string, ...args: unknown[]): unknown {
  return mocks.appHandlers.get(name)?.(...args);
}

/** 渡された依存。 */
function deps(value: Record<string, unknown> | null): Record<string, unknown> {
  if (!value) throw new Error('依存が渡されていません');
  return value;
}

describe('main プロセスの入口', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.windows.length = 0;
    mocks.appHandlers.clear();
    mocks.settingsFiles.length = 0;
    mocks.recentPaths.length = 0;
    mocks.app.isPackaged = true;
    mocks.git.executable = 'git';
    mocks.controller.currentView.mockReturnValue(null);
    mocks.dialog.showMessageBoxSync.mockReturnValue(1);
    mocks.externalSettings.mockResolvedValue({ gitExecutable: mocks.GIT_EXE });
    vi.stubEnv('ELECTRON_RENDERER_URL', '');
  });
  afterEach(() => vi.unstubAllEnvs());

  it('二重起動ならすぐに終了し、何も準備しない', async () => {
    mocks.app.requestSingleInstanceLock.mockReturnValueOnce(false);
    await load(false);
    expect(mocks.app.quit).toHaveBeenCalledTimes(1);
    expect(mocks.controller.deps).toBeNull();
    expect(mocks.appHandlers.size).toBe(0);
  });

  it('設定ファイルをユーザーデータに置き、各サービスへ依存を渡す', async () => {
    mocks.controller.deps = null;
    await load(false);
    expect(mocks.app.quit).not.toHaveBeenCalled();
    expect(mocks.settingsFiles.map(({ path }) => path)).toEqual([
      join(mocks.USER_DATA, 'external-tools.json'),
      join(mocks.USER_DATA, 'ui-preferences.json'),
      join(mocks.USER_DATA, 'mcp-settings.json'),
    ]);
    expect(mocks.recentPaths).toEqual([join(mocks.USER_DATA, 'recent-workspaces.json')]);
    const controllerDeps = deps(mocks.controller.deps);
    expect(controllerDeps).toMatchObject({ git: mocks.git, killer: mocks.killer, platform: process.platform });
    expect((controllerDeps['now'] as () => Date)()).toBeInstanceOf(Date);
    expect(String((controllerDeps['newId'] as () => string)())).toMatch(/^[0-9a-f-]{36}$/);
    const workspace = deps(mocks.workspaceDeps);
    expect(workspace).toMatchObject({ git: mocks.git, appVersion: '1.2.3' });
    await expect((workspace['getGitEnvironment'] as () => Promise<unknown>)()).resolves.toBe('environment');
    (deps(mocks.gitDeps)['killTree'] as (pid: number) => void)(42);
    expect(mocks.killer.kill).toHaveBeenCalledWith(42);
    mocks.git.executable = 'custom-git';
    (deps(mocks.environmentDeps)['probeGitVersion'] as () => unknown)();
    expect(mocks.probeGitVersion).toHaveBeenCalledWith({ gitExecutable: 'custom-git' });
    const launcher = deps(mocks.launcherDeps);
    expect(launcher).toMatchObject({
      git: mocks.git,
      spawnDetached: 'spawnDetachedProcess',
      platform: process.platform,
    });
    (launcher['openPath'] as (path: string) => unknown)('/x');
    expect(mocks.shell.openPath).toHaveBeenCalledWith('/x');
    await expect((launcher['settings'] as () => Promise<unknown>)()).resolves.toEqual({
      gitExecutable: mocks.GIT_EXE,
    });
  });

  it('起動準備ができたら Git の実行ファイル設定を反映し、IPC を登録してウィンドウを開き、MCP を始める', async () => {
    await load();
    expect(mocks.git.executable).toBe(mocks.GIT_EXE);
    expect(mocks.registerIpcHandlers).toHaveBeenCalledTimes(1);
    expect(mocks.registerIpcHandlers.mock.calls[0]?.[0]).toBe(mocks.ipcMain);
    expect(mocks.manager.init).toHaveBeenCalledTimes(1);
    expect(window().options).toEqual({
      width: 1440,
      height: 900,
      minWidth: 1024,
      minHeight: 640,
      show: false,
      title: 'Git-HistForge',
      webPreferences: {
        preload: expect.stringMatching(/preload[\\/]index\.js$/),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    expect(window().loadFile).toHaveBeenCalledWith(expect.stringMatching(/renderer[\\/]index\.html$/));
    expect(window().loadURL).not.toHaveBeenCalled();
    window().events.get('ready-to-show')?.();
    expect(window().show).toHaveBeenCalledTimes(1);
  });

  it('Git の実行ファイル設定がない・読めない場合は git を使う', async () => {
    mocks.externalSettings.mockResolvedValueOnce({});
    await load();
    expect(mocks.git.executable).toBe('git');
    mocks.git.executable = 'before';
    mocks.externalSettings.mockRejectedValueOnce(new Error('broken'));
    await load();
    expect(mocks.git.executable).toBe('before');
  });

  it('アイコンがあればウィンドウに設定する', async () => {
    mocks.existsSync.mockReturnValue(true);
    await load();
    expect(window().options).toMatchObject({ icon: expect.stringMatching(/build[\\/]icon\.png$/) });
    mocks.existsSync.mockReturnValue(false);
  });

  it.each<[string, boolean, string, 'loadURL' | 'loadFile']>([
    ['開発中は開発サーバーを開く', false, DEV_URL, 'loadURL'],
    ['パッケージ版は開発サーバーがあってもファイルを開く', true, DEV_URL, 'loadFile'],
    ['開発サーバーがなければファイルを開く', false, '', 'loadFile'],
  ])('%s', async (_title, packaged, devUrl, method) => {
    mocks.app.isPackaged = packaged;
    vi.stubEnv('ELECTRON_RENDERER_URL', devUrl);
    await load();
    expect(window()[method]).toHaveBeenCalledTimes(1);
    if (method === 'loadURL') expect(window().loadURL).toHaveBeenCalledWith(devUrl);
  });

  it('新しいウィンドウを開かせず、開発サーバー以外への遷移を止める', async () => {
    vi.stubEnv('ELECTRON_RENDERER_URL', DEV_URL);
    await load();
    const openHandler = window().webContents.setWindowOpenHandler.mock.calls[0]?.[0] as () => unknown;
    expect(openHandler()).toEqual({ action: 'deny' });
    const navigate = window().navigation.get('will-navigate') as (event: unknown, url: string) => void;
    const inside = { preventDefault: vi.fn() };
    navigate(inside, `${DEV_URL}/#/plan`);
    expect(inside.preventDefault).not.toHaveBeenCalled();
    const outside = { preventDefault: vi.fn() };
    navigate(outside, 'https://example.com');
    expect(outside.preventDefault).toHaveBeenCalledTimes(1);
    vi.stubEnv('ELECTRON_RENDERER_URL', '');
    const noDev = { preventDefault: vi.fn() };
    navigate(noDev, `${DEV_URL}/#/plan`);
    expect(noDev.preventDefault).toHaveBeenCalledTimes(1);
  });

  it('通知は開いているウィンドウへ送り、ウィンドウがない・破棄済みなら送らない', async () => {
    await load(false);
    const emit = deps(mocks.controller.deps)['emit'] as (name: string, payload: unknown) => void;
    emit('log', ['early']);
    mocks.fireReady();
    await vi.waitFor(() => expect(mocks.windows.length).toBe(1));
    emit('log', ['line']);
    expect(window().webContents.send).toHaveBeenCalledWith(APP_EVENT_CHANNEL, { name: 'log', payload: ['line'] });
    window().isDestroyed.mockReturnValue(true);
    emit('log', ['late']);
    expect(window().webContents.send).toHaveBeenCalledTimes(1);
  });

  it.each<[string, unknown, number, boolean, boolean]>([
    ['実行中に閉じようとして取り消したら閉じない', { session: { state: 'REPLAYING' } }, 1, true, true],
    ['実行中でも終了を選んだら閉じる', { session: { state: 'VERIFYING' } }, 0, true, false],
    ['実行中でなければ確認しない', { session: { state: 'PLANNING' } }, 1, false, false],
    ['ワークスペースがなければ確認しない', null, 1, false, false],
  ])('%s', async (_title, view, choice, asked, prevented) => {
    await load();
    mocks.controller.currentView.mockReturnValue(view);
    mocks.dialog.showMessageBoxSync.mockReturnValue(choice);
    const event = { preventDefault: vi.fn() };
    window().events.get('close')?.(event);
    expect(mocks.dialog.showMessageBoxSync).toHaveBeenCalledTimes(asked ? 1 : 0);
    if (asked) {
      expect(mocks.dialog.showMessageBoxSync).toHaveBeenCalledWith(window(), {
        type: 'warning',
        buttons: ['終了する', 'キャンセル'],
        defaultId: 1,
        cancelId: 1,
        message: '現在の状態は保存され次回再開可能です。終了しますか？（実行中タスクは中断されます）',
      });
    }
    expect(event.preventDefault).toHaveBeenCalledTimes(prevented ? 1 : 0);
  });

  it('終了処理では MCP とコントローラーを止めてから終了し、終了中に閉じるときは確認しない', async () => {
    await load();
    const event = { preventDefault: vi.fn() };
    fireApp('before-quit', event);
    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(mocks.manager.shutdown).toHaveBeenCalledTimes(1);
    expect(mocks.controller.shutdown).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(mocks.app.quit).toHaveBeenCalledTimes(1));
    const again = { preventDefault: vi.fn() };
    fireApp('before-quit', again);
    expect(again.preventDefault).not.toHaveBeenCalled();
    mocks.controller.currentView.mockReturnValue({ session: { state: 'REPLAYING' } });
    window().events.get('close')?.({ preventDefault: vi.fn() });
    expect(mocks.dialog.showMessageBoxSync).not.toHaveBeenCalled();
  });

  it('二重起動されたら最小化を戻して前面に出す', async () => {
    await load();
    fireApp('second-instance');
    expect(window().restore).not.toHaveBeenCalled();
    expect(window().focus).toHaveBeenCalledTimes(1);
    window().isMinimized.mockReturnValue(true);
    fireApp('second-instance');
    expect(window().restore).toHaveBeenCalledTimes(1);
  });

  it('再アクティブ化でウィンドウがなければ作り直し、あればそのまま', async () => {
    await load();
    fireApp('activate');
    expect(mocks.windows).toHaveLength(1);
    mocks.FakeWindow.getAllWindows.mockReturnValueOnce([]);
    fireApp('activate');
    expect(mocks.windows).toHaveLength(2);
    expect(window(1).events.has('close')).toBe(true);
  });

  it.each<[NodeJS.Platform, number]>([
    ['win32', 1],
    ['darwin', 0],
  ])('%s ですべてのウィンドウを閉じたときの終了回数は %s', async (platform, quits) => {
    await load();
    const original = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
    Object.defineProperty(process, 'platform', { value: platform });
    try {
      fireApp('window-all-closed');
    } finally {
      Object.defineProperty(process, 'platform', original);
    }
    expect(mocks.app.quit).toHaveBeenCalledTimes(quits);
  });

  it('フォルダ選択はウィンドウに紐付けて開き、取り消しは null、選んだら先頭のパスを返す', async () => {
    await load();
    const services = mocks.createIpcHandlers.mock.calls[0]?.[0] as {
      selectDirectory: (title: string) => Promise<string | null>;
      environment: unknown;
      controller: unknown;
      mcp: unknown;
    };
    expect(services.mcp).toBeDefined();
    const options = { title: '選択', properties: ['openDirectory', 'createDirectory'] };
    mocks.dialog.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: ['/ignored'] });
    await expect(services.selectDirectory('選択')).resolves.toBeNull();
    expect(mocks.dialog.showOpenDialog).toHaveBeenCalledWith(window(), options);
    mocks.dialog.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: ['/picked', '/other'] });
    await expect(services.selectDirectory('選択')).resolves.toBe('/picked');
    mocks.dialog.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [] });
    await expect(services.selectDirectory('選択')).resolves.toBeNull();
  });

  it('MCP はトークンを URL 安全な 32 バイトで作り、状態を通知し、接続数の変化を管理へ渡す', async () => {
    await load();
    const managerDeps = deps(mocks.manager.deps);
    const token = (managerDeps['newToken'] as () => string)();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((managerDeps['newToken'] as () => string)()).not.toBe(token);
    (managerDeps['onStatus'] as (status: unknown) => void)({ state: 'running' });
    expect(window().webContents.send).toHaveBeenCalledWith(APP_EVENT_CHANNEL, {
      name: 'mcpStatus',
      payload: { state: 'running' },
    });
    const host = deps(mocks.hostDeps);
    (host['onClientsChanged'] as (clients: number) => void)(3);
    expect(mocks.manager.clientsChanged).toHaveBeenCalledWith(3);
    expect((host['createServer'] as () => unknown)()).toBe('server');
    const serverOptions = mocks.createMcpServer.mock.calls[0]?.[0] as unknown as {
      version: string;
      gitEnvironment: () => Promise<unknown>;
    };
    expect(serverOptions).toMatchObject({ version: '1.2.3' });
    await expect(serverOptions.gitEnvironment()).resolves.toBe('environment');
  });
});
