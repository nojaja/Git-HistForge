import { join } from 'node:path';
import type { AppEventName, AppEvents } from '@shared/ipc';
import { normalizeExternalToolSettings, normalizeUiPreferences } from '../../src/main/domain/app-settings';
import { ExternalLauncher } from '../../src/main/infra/external-launcher';
import { GitCli } from '../../src/main/infra/git-cli';
import { createProcessTreeKiller } from '../../src/main/infra/process-tree-killer';
import { SettingsFile } from '../../src/main/infra/settings-file';
import { AppController } from '../../src/main/services/app-controller';
import { createWorkspaceService } from './workspace-fixture';

/** テスト用の AppController と、送られた通知。 */
export interface ControllerFixture {
  controller: AppController;
  events: Array<{ name: AppEventName; payload: unknown }>;
}

/**
 * 外部ツールを起動しない AppController を作る。
 * @param userData 設定・一時ファイルの保存先
 * @returns AppController と通知の記録
 */
export function createControllerFixture(userData: string): ControllerFixture {
  const { service, recent } = createWorkspaceService(userData);
  const git = new GitCli();
  const events: ControllerFixture['events'] = [];
  const externalTools = new SettingsFile(join(userData, 'external-tools.json'), normalizeExternalToolSettings);
  let tick = 0;
  const controller = new AppController({
    git,
    workspaces: service,
    recent,
    killer: createProcessTreeKiller(),
    platform: process.platform,
    now: () => new Date(Date.UTC(2026, 2, 1, 0, 0, tick++)),
    newId: () => `id-${tick++}`,
    launcher: new ExternalLauncher({
      git,
      openPath: async () => '',
      spawnDetached: async () => undefined,
      settings: () => externalTools.read(),
      tempRoot: userData,
      platform: process.platform,
    }),
    externalTools,
    uiPreferences: new SettingsFile(join(userData, 'ui.json'), normalizeUiPreferences),
    emit: <E extends AppEventName>(name: E, payload: AppEvents[E]) => events.push({ name, payload }),
    logFlushMs: 1,
  });
  return { controller, events };
}
