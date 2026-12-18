import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ExecutionLogRecord, SessionFile } from '@shared/types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readJsonl } from '../../src/main/infra/jsonl-file';
import { WorkspaceError } from '../../src/main/services/workspace-service';
import { createTestRepo, type TestRepo } from '../helpers/git-repo';
import { createTempDir } from '../helpers/temp-dir';
import { createWorkspaceService, snapshotTree } from '../helpers/workspace-fixture';

const WORKSPACE = 'ws';
const EXECUTION_LOG = 'execution-log.jsonl';
const SESSION_JSON = 'session.json';

describe('WorkspaceService（docs/specs/workspace-and-session.md 第4節）', () => {
  let temp: Awaited<ReturnType<typeof createTempDir>>;
  let source: TestRepo;
  let fixture: ReturnType<typeof createWorkspaceService>;

  beforeEach(async () => {
    temp = await createTempDir('histforge-ws-');
    source = await createTestRepo();
    await source.commit({ 'README.md': 'hello\n' }, 'init');
    await source.run(['branch', 'feature']);
    fixture = createWorkspaceService(temp.path);
  });

  afterEach(async () => {
    await source.cleanup();
    await temp.cleanup();
  });

  /** ワークスペースの作成（既定の入力）。 */
  const create = (overrides: { sourceUri?: string; signal?: AbortSignal } = {}) =>
    fixture.service.create({
      sourceUri: overrides.sourceUri ?? source.path,
      parentDir: temp.path,
      workspaceName: WORKSPACE,
      repoDirName: 'out',
      ...(overrides.signal ? { signal: overrides.signal } : {}),
    });

  /** 作成に失敗したときのエラーを返す。 */
  const createError = async (overrides: { sourceUri?: string; signal?: AbortSignal } = {}): Promise<WorkspaceError> => {
    const error = await create(overrides).catch((caught: unknown) => caught);
    if (!(error instanceof WorkspaceError)) throw new Error(`WorkspaceError ではありません: ${String(error)}`);
    return error;
  };

  it('ローカルリポジトリからミラー・出力リポジトリ・セッションを作り、入力元を変更しない', async () => {
    const before = await snapshotTree(source.path);
    const opened = await create();
    const root = join(temp.path, WORKSPACE);
    expect(opened.layout.root).toBe(root);
    const session = opened.store.current;
    expect(session).toMatchObject({
      state: 'PLANNING',
      workspace: { repoDirName: 'out' },
      source: { uri: source.path, uriKind: 'local', objectFormat: 'sha1', defaultBranch: 'main' },
      recipe: { revision: 1, selectedBranches: ['feature', 'main'] },
      lastError: null,
    });
    expect(Object.keys(session.source.refsSnapshot.heads).sort()).toEqual(['feature', 'main']);
    expect((await readdir(root)).sort()).toEqual(
      ['.source-mirror', EXECUTION_LOG, 'out', 'script', SESSION_JSON].sort(),
    );
    await expect(source.git.runText(['remote'], { cwd: opened.layout.outputRepo })).resolves.toBe('');
    await expect(
      source.git.runText(['config', '--local', 'core.hooksPath'], { cwd: opened.layout.outputRepo }),
    ).resolves.toBe('.git/histforge-empty-hooks\n');
    await expect(
      source.git.runText(['rev-parse', '--is-bare-repository'], { cwd: opened.layout.sourceMirror }),
    ).resolves.toBe('true\n');
    expect(await snapshotTree(source.path)).toEqual(before);
    const { records } = await readJsonl<ExecutionLogRecord>(opened.layout.executionLog);
    expect(records.map((record) => record.kind)).toContain('git_start');
    expect(records.at(-1)).toMatchObject({ kind: 'state', from: 'INITIALIZING', to: 'PLANNING' });
    expect((await fixture.recent.list()).map((entry) => entry.path)).toEqual([root]);
  });

  it('未コミットの変更があるローカルリポジトリはコミット済み履歴のみを取り込む旨を通知する', async () => {
    await writeFile(join(source.path, 'README.md'), 'dirty\n');
    const opened = await create();
    expect(opened.notices).toEqual({ dirtySource: true });
  });

  it('認証情報を含む URI は取り込まず、何も保存しない', async () => {
    const error = await createError({ sourceUri: 'https://user:token@example.com/repo.git' });
    expect(error.code).toBe('INVALID_URI');
    await expect(stat(join(temp.path, WORKSPACE))).rejects.toThrow();
    await expect(stat(join(temp.path, 'recent-workspaces.json'))).rejects.toThrow();
  });

  it('git が利用できない場合は作成しない', async () => {
    fixture = createWorkspaceService(temp.path, { status: 'not_found', required: { major: 2, minor: 38, patch: 0 } });
    expect((await createError()).code).toBe('GIT_UNAVAILABLE');
    await expect(stat(join(temp.path, WORKSPACE))).rejects.toThrow();
  });

  it('空でないディレクトリには作成せず、既存のファイルを変更しない', async () => {
    const root = join(temp.path, WORKSPACE);
    await mkdir(root);
    await writeFile(join(root, 'keep.txt'), 'keep');
    expect((await createError()).code).toBe('WORKSPACE_NOT_EMPTY');
    expect(await readdir(root)).toEqual(['keep.txt']);
  });

  it('取り込みに失敗したら標準エラー出力を含めて FAILED とし、不完全なワークスペースを破棄できる', async () => {
    const error = await createError({ sourceUri: join(temp.path, 'missing-repo') });
    expect(error.code).toBe('CLONE_FAILED');
    expect(error.stderr).not.toBe('');
    expect(error.workspaceDir).toBe(join(temp.path, WORKSPACE));
    const session = JSON.parse(await readFile(join(temp.path, WORKSPACE, SESSION_JSON), 'utf8')) as SessionFile;
    expect(session.state).toBe('FAILED');
    expect(session.lastError).toMatchObject({ code: 'CLONE_FAILED', stage: 'initializing' });
    await fixture.service.discard(join(temp.path, WORKSPACE));
    await expect(stat(join(temp.path, WORKSPACE))).rejects.toThrow();
  });

  it('取り込みを中断すると CANCELLED で FAILED とする', async () => {
    const error = await createError({ signal: AbortSignal.abort() });
    expect(error.code).toBe('CANCELLED');
    const reopened = await fixture.service.open(join(temp.path, WORKSPACE));
    expect(reopened.store.current.lastError).toMatchObject({ code: 'CANCELLED', stage: 'initializing' });
  });

  it('作成済みのワークスペース（PLANNING）は破棄できない', async () => {
    const opened = await create();
    await expect(fixture.service.discard(opened.layout.root)).rejects.toMatchObject({ code: 'DISCARD_NOT_ALLOWED' });
  });

  it('完了済みのワークスペース（COMPLETED）は削除できる', async () => {
    const opened = await create();
    const file = join(opened.layout.root, SESSION_JSON);
    const session = JSON.parse(await readFile(file, 'utf8')) as SessionFile;
    await writeFile(file, JSON.stringify({ ...session, state: 'COMPLETED' }));
    await fixture.service.discard(opened.layout.root);
    await expect(stat(opened.layout.root)).rejects.toThrow();
  });

  describe('再開（docs/specs/workspace-and-session.md 3.4）', () => {
    /** session.json の状態を書き換える（強制終了の再現）。 */
    const forceState = async (root: string, state: SessionFile['state']): Promise<void> => {
      const file = join(root, SESSION_JSON);
      const session = JSON.parse(await readFile(file, 'utf8')) as SessionFile;
      await writeFile(file, JSON.stringify({ ...session, state }));
    };

    it('保存した状態・レシピを復元する', async () => {
      const created = await create();
      const reopened = await fixture.service.open(created.layout.root);
      expect(reopened.store.current).toEqual(created.store.current);
    });

    it.each([
      ['REPLAYING', 'PAUSED_USER'],
      ['VERIFYING', 'PAUSED_USER'],
      ['INITIALIZING', 'FAILED'],
      ['FINALIZING', 'FAILED'],
    ] as const)('%s のまま終了したセッションは %s として開く', async (crashed, expected) => {
      const created = await create();
      await forceState(created.layout.root, crashed);
      const reopened = await fixture.service.open(created.layout.root);
      expect(reopened.store.current.state).toBe(expected);
      const { records } = await readJsonl<ExecutionLogRecord>(created.layout.executionLog);
      expect(records.at(-1)).toMatchObject({ kind: 'state', from: crashed, to: expected });
    });

    it('破損した session.json はエラーとして通知する', async () => {
      const created = await create();
      await writeFile(created.layout.sessionFile, '{ broken');
      await expect(fixture.service.open(created.layout.root)).rejects.toMatchObject({ code: 'SESSION_CORRUPT' });
      await writeFile(created.layout.sessionFile, JSON.stringify({ schemaVersion: 1, state: 'UNKNOWN' }));
      await expect(fixture.service.open(created.layout.root)).rejects.toMatchObject({ code: 'SESSION_CORRUPT' });
    });

    it('session.json がないフォルダはワークスペースとして開けない', async () => {
      await expect(fixture.service.open(temp.path)).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' });
    });
  });
});
