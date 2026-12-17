import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APP_EVENT_CHANNEL, type AppEventMessage } from '@shared/ipc';
import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron';
import { normalizeExternalToolSettings, normalizeUiPreferences } from './domain/app-settings';
import { isBusyState } from './domain/session-state';
import { ExternalLauncher, spawnDetachedProcess } from './infra/external-launcher';
import { GitCli } from './infra/git-cli';
import { probeGitVersion } from './infra/git-version-probe';
import { createProcessTreeKiller } from './infra/process-tree-killer';
import { RecentWorkspaces } from './infra/recent-workspaces';
import { SettingsFile } from './infra/settings-file';
import { createIpcHandlers, registerIpcHandlers } from './ipc/register-handlers';
import { AppController, type EmitEvent } from './services/app-controller';
import { createEnvironmentService } from './services/environment-service';
import { WorkspaceService } from './services/workspace-service';

let mainWindow: BrowserWindow | null = null;
let quitting = false;

/**
 * 1. 処理名: 画面への通知
 * 2. 処理概要: メインウィンドウへ通知を送る（ウィンドウがなければ捨てる）。
 * 3. 実装理由: セッション変更・ログ追記を画面へ即時に反映するため。
 * @param name 通知名
 * @param payload 内容
 */
const emit: EmitEvent = (name, payload) => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const message: AppEventMessage = { name, payload };
  mainWindow.webContents.send(APP_EVENT_CHANNEL, message);
};

/**
 * 1. 処理名: アプリ操作の入口の組み立て
 * 2. 処理概要: git・設定ファイル・外部ツール起動・ワークスペース管理をつなぎ、AppController を作る。
 * 3. 実装理由: Electron に依存する部品（userData・shell）をここだけに閉じ込めるため。
 * @returns アプリ操作の入口と環境検出
 */
function createController(): { controller: AppController; environment: ReturnType<typeof createEnvironmentService> } {
  const killer = createProcessTreeKiller();
  const git = new GitCli({ killTree: (pid) => killer.kill(pid) });
  const userData = app.getPath('userData');
  const environment = createEnvironmentService({ probeGitVersion: () => probeGitVersion() });
  const recent = new RecentWorkspaces(join(userData, 'recent-workspaces.json'));
  const externalTools = new SettingsFile(join(userData, 'external-tools.json'), normalizeExternalToolSettings);
  const now = (): Date => new Date();
  const controller = new AppController({
    git,
    workspaces: new WorkspaceService({
      git,
      getGitEnvironment: () => environment.getGitEnvironment(),
      recent,
      appVersion: app.getVersion(),
      now,
      newId: randomUUID,
    }),
    recent,
    killer,
    platform: process.platform,
    now,
    newId: randomUUID,
    launcher: new ExternalLauncher({
      git,
      openPath: (path) => shell.openPath(path),
      spawnDetached: spawnDetachedProcess,
      settings: () => externalTools.read(),
      tempRoot: tmpdir(),
    }),
    externalTools,
    uiPreferences: new SettingsFile(join(userData, 'ui-preferences.json'), normalizeUiPreferences),
    emit,
  });
  return { controller, environment };
}

/**
 * 1. 処理名: 終了の確認
 * 2. 処理概要: リプレイ・検証・最終化の実行中にウィンドウを閉じようとした場合、確認ダイアログを表示する。
 * 3. 実装理由: 実行中タスクの中断を利用者が理解したうえで終了できるようにするため（docs/specs/gui-views.md 第3節）。
 * @param window メインウィンドウ
 * @param controller アプリ操作の入口
 */
function confirmCloseWhileBusy(window: BrowserWindow, controller: AppController): void {
  window.on('close', (event) => {
    const state = controller.currentView()?.session.state;
    if (quitting || state === undefined || !isBusyState(state)) return;
    const choice = dialog.showMessageBoxSync(window, {
      type: 'warning',
      buttons: ['終了する', 'キャンセル'],
      defaultId: 1,
      cancelId: 1,
      message: '現在の状態は保存され次回再開可能です。終了しますか？（実行中タスクは中断されます）',
    });
    if (choice !== 0) event.preventDefault();
  });
}

/**
 * 1. 処理名: メインウィンドウ生成
 * 2. 処理概要: セキュリティ設定と外部遷移制限を適用した Electron メインウィンドウを生成・表示する。
 * 3. 実装理由: ContextIsolation / Sandbox を有効化し、外部連携を専用ランチャーに限定するため。
 * @returns 生成した BrowserWindow インスタンス
 */
function createMainWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 640,
    show: false,
    title: 'Git-HistForge',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  window.once('ready-to-show', () => window.show());

  // 外部への遷移・新規ウィンドウを禁止する（外部連携は ExternalLauncher 経由で行う）
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, url) => {
    const devUrl = process.env['ELECTRON_RENDERER_URL'];
    if (!devUrl || !url.startsWith(devUrl)) event.preventDefault();
  });

  const devUrl = process.env['ELECTRON_RENDERER_URL'];
  if (!app.isPackaged && devUrl) {
    void window.loadURL(devUrl);
  } else {
    void window.loadFile(join(__dirname, '../renderer/index.html'));
  }
  return window;
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  const { controller, environment } = createController();

  app.on('second-instance', () => {
    if (mainWindow?.isMinimized()) mainWindow.restore();
    mainWindow?.focus();
  });

  void app.whenReady().then(() => {
    registerIpcHandlers(
      ipcMain,
      createIpcHandlers({
        environment,
        controller,
        selectDirectory: async (title) => {
          const options: Electron.OpenDialogOptions = { title, properties: ['openDirectory', 'createDirectory'] };
          const result = mainWindow
            ? await dialog.showOpenDialog(mainWindow, options)
            : await dialog.showOpenDialog(options);
          return result.canceled ? null : (result.filePaths[0] ?? null);
        },
      }),
    );

    mainWindow = createMainWindow();
    confirmCloseWhileBusy(mainWindow, controller);

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        mainWindow = createMainWindow();
        confirmCloseWhileBusy(mainWindow, controller);
      }
    });
  });

  app.on('before-quit', (event) => {
    if (quitting) return;
    quitting = true;
    event.preventDefault();
    void controller.shutdown().finally(() => app.quit());
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
