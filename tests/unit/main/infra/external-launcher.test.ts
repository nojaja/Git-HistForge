import type { ExternalToolSettings } from '@shared/types';
import { describe, expect, it } from 'vitest';
import { type DetachedCommand, ExternalLauncher } from '../../../../src/main/infra/external-launcher';
import type { GitCli } from '../../../../src/main/infra/git-cli';

const TARGET = 'D:\\ws\\out';

/** 起動を記録し、指定したコマンドだけ失敗させる偽の起動。 */
interface LaunchRecord {
  launcher: ExternalLauncher;
  spawned: DetachedCommand[];
}

/**
 * ターミナル起動を試すランチャーを作る。
 * @param platform OS
 * @param terminalCommand ターミナルコマンドの設定
 * @param failing 起動に失敗させるコマンド
 * @returns ランチャーと起動の記録
 */
function createLauncher(
  platform: NodeJS.Platform,
  terminalCommand: string | null,
  failing: readonly string[] = [],
): LaunchRecord {
  const spawned: DetachedCommand[] = [];
  const settings: ExternalToolSettings = { editorCommand: null, terminalCommand };
  const launcher = new ExternalLauncher({
    git: {} as GitCli,
    openPath: async () => '',
    spawnDetached: async (command) => {
      if (failing.includes(command.command)) throw new Error('ENOENT');
      spawned.push(command);
    },
    settings: async () => settings,
    tempRoot: TARGET,
    platform,
  });
  return { launcher, spawned };
}

describe('ExternalLauncher.openInTerminal', () => {
  it.each<[string, NodeJS.Platform, string | null, string[], DetachedCommand]>([
    ['Windows の既定は Windows Terminal', 'win32', null, [], { command: 'wt.exe', args: ['-d', TARGET], cwd: TARGET }],
    ['Windows Terminal がなければ cmd', 'win32', null, ['wt.exe'], { command: 'cmd.exe', args: ['/K'], cwd: TARGET }],
    [
      'Linux の既定は x-terminal-emulator',
      'linux',
      null,
      [],
      { command: 'x-terminal-emulator', args: [], cwd: TARGET },
    ],
    [
      '設定のコマンドは {path} を置き換える',
      'win32',
      'pwsh -NoExit -WorkingDirectory "{path}"',
      [],
      { command: 'pwsh', args: ['-NoExit', '-WorkingDirectory', TARGET], cwd: TARGET },
    ],
  ])('%s', async (_name, platform, command, failing, expected) => {
    const { launcher, spawned } = createLauncher(platform, command, failing);
    await launcher.openInTerminal(TARGET);
    expect(spawned).toEqual([expected]);
  });

  it('すべての候補で起動できなければ TERMINAL_FAILED', async () => {
    const { launcher } = createLauncher('win32', null, ['wt.exe', 'cmd.exe']);
    await expect(launcher.openInTerminal(TARGET)).rejects.toMatchObject({
      code: 'TERMINAL_FAILED',
      message: expect.stringContaining('cmd.exe'),
    });
  });
});
