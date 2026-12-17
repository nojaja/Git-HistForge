import { join } from 'node:path';
import { app, BrowserWindow, ipcMain } from 'electron';
import { probeGitVersion } from './infra/git-version-probe';
import { registerIpcHandlers } from './ipc/register-handlers';
import { createEnvironmentService } from './services/environment-service';

/**
 * 1. 処理名: メインウィンドウ生成
 * 2. 処理概要: セキュリティ設定と外部遷移制限を適用した Electron メインウィンドウを生成・表示する。
 * 3. 実装理由: ContextIsolation / Sandbox を有効化し、外部連携を専用ランチャーに限定するため。
 * @returns 生成した BrowserWindow インスタンス
 */
function createMainWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 960,
    minHeight: 600,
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

void app.whenReady().then(() => {
  registerIpcHandlers(ipcMain, {
    environment: createEnvironmentService({ probeGitVersion: () => probeGitVersion() }),
  });

  createMainWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
