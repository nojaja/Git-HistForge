import { readFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ExternalToolSettings } from '@shared/types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type DetachedCommand, ExternalLauncher, LaunchError } from '../../../../src/main/infra/external-launcher';
import type { GitCli } from '../../../../src/main/infra/git-cli';
import { createTempDir } from '../../../helpers/temp-dir';

const REPO = 'D:\\ws\\repo';
const FROM = 'a'.repeat(40);
const TO = 'b'.repeat(40);
const NOT_CONFIGURED = '差分ツールが設定されていません。git config --global diff.tool <ツール名> で設定してください';

/** 偽の git・起動の指定。 */
interface FakeOptions {
  editorCommand?: string | null;
  terminalCommand?: string | null;
  config?: Record<string, string>;
  openPathMessage?: string;
  spawnError?: Error;
  tempRoot?: string;
  /** 起動時に引数のファイルを読み取る（起動前に書き出し終えているかを見る）。 */
  snapshot?: boolean;
}

/** 偽の依存で作ったランチャーと記録。 */
interface Fake {
  launcher: ExternalLauncher;
  spawned: DetachedCommand[];
  opened: string[];
  /** 起動時点の引数ファイルの内容。 */
  snapshots: string[];
  configCalls: { args: readonly string[]; cwd: string; okExitCodes: readonly number[] | undefined }[];
}

/**
 * 偽の依存でランチャーを作る。
 * @param options 指定
 * @returns ランチャーと記録
 */
function createFake(options: FakeOptions = {}): Fake {
  const spawned: DetachedCommand[] = [];
  const opened: string[] = [];
  const snapshots: string[] = [];
  const configCalls: Fake['configCalls'] = [];
  const config = options.config ?? { 'diff.tool': 'meld\n' };
  const git = {
    runText: async (args: readonly string[], runOptions: { cwd: string; okExitCodes?: readonly number[] }) => {
      configCalls.push({ args, cwd: runOptions.cwd, okExitCodes: runOptions.okExitCodes });
      return config[args[2] as string] ?? '';
    },
    run: async (args: readonly string[]) => ({ stdout: Buffer.from(`content of ${args[2]}`) }),
    invocation: (args: readonly string[]) => ({ command: 'git.exe', args: ['-c', 'x=y', ...args], env: { E: '1' } }),
  } as unknown as GitCli;
  const settings: ExternalToolSettings = {
    editorCommand: options.editorCommand ?? null,
    terminalCommand: options.terminalCommand ?? null,
  };
  const launcher = new ExternalLauncher({
    git,
    openPath: async (path) => {
      opened.push(path);
      return options.openPathMessage ?? '';
    },
    spawnDetached: async (command) => {
      if (options.spawnError) throw options.spawnError;
      if (options.snapshot) snapshots.push(...command.args.slice(-2).map((file) => readFileSync(file, 'utf8')));
      spawned.push(command);
    },
    settings: async () => settings,
    tempRoot: options.tempRoot ?? REPO,
    platform: 'win32',
  });
  return { launcher, spawned, opened, snapshots, configCalls };
}

describe('ExternalLauncher: ファイラー・エディタ・ターミナル', () => {
  it('起動エラーは名前・種別・メッセージを持つ', () => {
    const error = new LaunchError('OPEN_FAILED', 'm');
    expect([error.name, error.code, error.message, error instanceof Error]).toEqual([
      'LaunchError',
      'OPEN_FAILED',
      'm',
      true,
    ]);
  });

  it('ファイラーで開けなければ、パスと理由を含む OPEN_FAILED', async () => {
    const { launcher, opened } = createFake({ openPathMessage: 'not found' });
    await expect(launcher.openPath(REPO)).rejects.toMatchObject({
      code: 'OPEN_FAILED',
      message: `開けませんでした: ${REPO}: not found`,
    });
    expect(opened).toEqual([REPO]);
  });

  it('エディタ未設定ならファイラーで開き、その失敗をそのまま伝える', async () => {
    const ok = createFake();
    await ok.launcher.openInEditor(REPO);
    expect([ok.opened, ok.spawned]).toEqual([[REPO], []]);
    const failing = createFake({ openPathMessage: 'denied' });
    await expect(failing.launcher.openInEditor(REPO)).rejects.toMatchObject({ code: 'OPEN_FAILED' });
  });

  it('エディタを起動できなければ、設定のコマンドと理由を含む EDITOR_FAILED', async () => {
    const { launcher } = createFake({ editorCommand: 'code --wait', spawnError: new Error('ENOENT') });
    await expect(launcher.openInEditor(REPO)).rejects.toMatchObject({
      code: 'EDITOR_FAILED',
      message: 'エディタを起動できませんでした（code --wait）: Error: ENOENT',
    });
  });

  it('ターミナルの失敗は候補ごとの理由を " / " でつなぐ', async () => {
    const { launcher } = createFake({ spawnError: new Error('ENOENT') });
    await expect(launcher.openInTerminal(REPO)).rejects.toMatchObject({
      code: 'TERMINAL_FAILED',
      message: 'ターミナルを起動できませんでした（wt.exe: Error: ENOENT / cmd.exe: Error: ENOENT）',
    });
  });
});

describe('ExternalLauncher: 差分ツール', () => {
  let tempRoot: string;
  let cleanupTemp: () => Promise<void>;

  beforeEach(async () => {
    ({ path: tempRoot, cleanup: cleanupTemp } = await createTempDir('histforge-launcher-'));
  });

  afterEach(async () => {
    await cleanupTemp();
  });

  it('コミット間の差分は git difftool --no-prompt を、git の安全設定付きで切り離して起動する', async () => {
    const { launcher, spawned, configCalls } = createFake();
    await launcher.openCommitDiff(REPO, FROM, TO, 'dir/a.txt');
    expect(configCalls).toEqual([{ args: ['config', '--get', 'diff.tool'], cwd: REPO, okExitCodes: [0, 1] }]);
    expect(spawned).toEqual([
      {
        command: 'git.exe',
        args: ['-c', 'x=y', 'difftool', '--no-prompt', FROM, TO, '--', 'dir/a.txt'],
        env: { E: '1' },
        cwd: REPO,
      },
    ]);
  });

  it.each<[string, Record<string, string>, boolean]>([
    ['diff.tool が空なら merge.tool を使う', { 'diff.tool': '', 'merge.tool': 'kdiff3' }, true],
    ['空白だけの設定は未設定', { 'diff.tool': '  \n', 'merge.tool': ' ' }, false],
    ['どちらもなければ未設定', {}, false],
  ])('差分ツールの設定: %s', async (_name, config, configured) => {
    const { launcher, spawned, configCalls } = createFake({ config });
    const result = launcher.openCommitDiff(REPO, FROM, TO, 'a.txt');
    if (configured) await result;
    else await expect(result).rejects.toMatchObject({ code: 'DIFFTOOL_NOT_CONFIGURED', message: NOT_CONFIGURED });
    expect(configCalls.map((call) => call.args[2])).toEqual(['diff.tool', 'merge.tool']);
    expect(spawned).toHaveLength(configured ? 1 : 0);
  });

  it('差分ツールを起動できなければ DIFFTOOL_FAILED', async () => {
    const { launcher } = createFake({ spawnError: new Error('ENOENT') });
    await expect(launcher.openCommitDiff(REPO, FROM, TO, 'a.txt')).rejects.toMatchObject({
      code: 'DIFFTOOL_FAILED',
      message: '差分ツールを起動できませんでした: Error: ENOENT',
    });
  });

  it('リポジトリをまたぐ差分は、両側を before / after へ元のファイル名で書き出して --no-index で開く', async () => {
    const { launcher, spawned, snapshots } = createFake({ tempRoot, snapshot: true });
    await launcher.openBlobDiff({ repo: 'L', blob: FROM, path: 'src/a.txt' }, { repo: 'R', blob: TO, path: '' });
    expect(spawned).toHaveLength(1);
    const [command] = spawned as [DetachedCommand];
    const [left, right] = command.args.slice(-2) as [string, string];
    expect(command.args.slice(0, -2)).toEqual(['-c', 'x=y', 'difftool', '--no-prompt', '--no-index']);
    expect(left).toBe(join(command.cwd, 'before', 'a.txt'));
    expect(right).toBe(join(command.cwd, 'after', 'file'));
    expect(await readFile(left, 'utf8')).toBe(`content of ${FROM}`);
    expect(await readFile(right, 'utf8')).toBe(`content of ${TO}`);
    expect(snapshots).toEqual([`content of ${FROM}`, `content of ${TO}`]);
    const [appDir] = await readdir(tempRoot);
    expect(appDir).toMatch(/^histforge-/);
    expect(command.cwd.startsWith(join(tempRoot, appDir as string, 'diff-'))).toBe(true);
  });

  it('リポジトリをまたぐ差分でも、差分ツールを起動できなければ DIFFTOOL_FAILED', async () => {
    const { launcher } = createFake({ tempRoot, spawnError: new Error('ENOENT') });
    const side = { repo: 'R', blob: null, path: 'a' };
    await expect(launcher.openBlobDiff(side, side)).rejects.toMatchObject({ code: 'DIFFTOOL_FAILED' });
  });

  it('差分ツールが未設定なら一時ファイルを書き出さない', async () => {
    const { launcher } = createFake({ tempRoot, config: {} });
    await expect(
      launcher.openBlobDiff({ repo: 'L', blob: FROM, path: 'a' }, { repo: 'R', blob: TO, path: 'a' }),
    ).rejects.toMatchObject({ code: 'DIFFTOOL_NOT_CONFIGURED' });
    expect(await readdir(tempRoot)).toEqual([]);
  });

  it('存在しない側は空ファイルとして書き出す', async () => {
    const { launcher, spawned } = createFake({ tempRoot });
    await launcher.openBlobDiff({ repo: 'L', blob: null, path: 'new.txt' }, { repo: 'R', blob: FROM, path: 'new.txt' });
    const [command] = spawned as [DetachedCommand];
    expect(await readFile(command.args.at(-2) as string, 'utf8')).toBe('');
  });

  it('一時ディレクトリは1つを使い回し、後片付けで消す（2回目の後片付けは何もしない）', async () => {
    const { launcher } = createFake({ tempRoot });
    const side = { repo: 'R', blob: FROM, path: 'a.txt' };
    await launcher.openBlobDiff(side, side);
    await launcher.openBlobDiff(side, side);
    const entries = await readdir(tempRoot);
    expect(entries).toHaveLength(1);
    expect(await readdir(join(tempRoot, entries[0] as string))).toHaveLength(2);
    await launcher.cleanup();
    expect(await readdir(tempRoot)).toEqual([]);
    await launcher.cleanup();
  });
});
