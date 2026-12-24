import type { CommitMapRecord } from '@shared/types';
import { afterEach, describe, expect, it } from 'vitest';
import { readFile, readdir } from 'node:fs/promises';
import { readJsonl } from '../../src/main/infra/jsonl-file';
import { resetReplayOutput } from '../../src/main/services/replay-reset';
import { createReplayFixture, failIfContains, inRepoTask, type ReplayFixture } from '../helpers/replay-fixture';

const APP = 'app.txt';
const OTHER = 'other.txt';
const BAD = 'BAD';
const ALL_COMMITS = 'all_commits' as const;
const FIXED = 'line1\nfixed\nline3\n';
const FOR_EACH_REF = 'for-each-ref';
const CANDIDATE = 'b.txt.histforge-conflict-1';

/** 確定記録を読む。 */
async function records(fixture: ReplayFixture): Promise<CommitMapRecord[]> {
  return (await readJsonl<CommitMapRecord>(fixture.workspace.layout.commitMap)).records;
}

describe('手動介入（docs/specs/replay-and-intervention.md 第3節）', () => {
  let fixture: ReplayFixture;
  const c: string[] = [];

  afterEach(async () => {
    await fixture?.cleanup();
    c.length = 0;
  });

  /** 2番目のコミットで検証が失敗する履歴を作り、全コミット検証で開始する。 */
  async function startFailing(thirdApp = 'line1\nBAD\nline3\n'): Promise<void> {
    fixture = await createReplayFixture(async (repo) => {
      c.push(await repo.commit({ [APP]: 'line1\nline2\nline3\n', [OTHER]: 'o1\n' }, 'init'));
      c.push(await repo.commit({ [APP]: 'line1\nBAD\nline3\n' }, 'break'));
      c.push(await repo.commit({ [APP]: thirdApp, [OTHER]: 'o2\n' }, 'more'));
    });
    await fixture.setVerification({ mode: ALL_COMMITS, tasks: [inRepoTask('check', failIfContains(APP, BAD))] });
    await fixture.service.start();
  }

  it('検証失敗で停止し、外部修正を取り込んでやり直すと後続コミットへ修正が引き継がれる', async () => {
    await startFailing();
    const session = fixture.workspace.store.current;
    expect(session.state).toBe('PAUSED_VERIFY_FAILED');
    expect(session.replay?.pause).toMatchObject({ reason: 'verify_failed', taskId: 'check', exitCode: 1 });
    expect(session.replay?.current).toMatchObject({ origSha: c[1], replayIndex: 2, verifyAttempt: 1 });
    expect(await fixture.out(['rev-parse', 'HEAD'])).toBe(c[1]);
    await expect(fixture.service.resolveConflict()).rejects.toMatchObject({ code: 'INVALID_STATE' });

    await fixture.writeOutput(APP, FIXED);
    expect(await fixture.service.worktreeChanges()).toEqual([{ status: ' M', path: APP }]);
    await fixture.service.retryWithChanges();
    expect(fixture.workspace.store.current.state).toBe('READY_TO_FINALIZE');

    const confirmed = await records(fixture);
    expect(confirmed.map((record) => [record.outcome, record.manuallyModified, record.verifyAttempts])).toEqual([
      ['reused', false, 1],
      ['rewritten', true, 2],
      ['rewritten', false, 1],
    ]);
    const last = confirmed[2]?.newSha as string;
    expect(await fixture.out(['show', `${last}:${APP}`])).toBe('line1\nfixed\nline3');
    expect(await fixture.out(['show', `${last}:${OTHER}`])).toBe('o2');
    expect(await fixture.out(['log', '-1', '--format=%an|%ad|%s', confirmed[1]?.newSha as string])).toBe(
      await fixture.source.run(['log', '-1', '--format=%an|%ad|%s', c[1] as string]),
    );
  }, 60_000);

  it('メタデータを編集してやり直すと、編集したメッセージで作り直す', async () => {
    await startFailing();
    await fixture.writeOutput(APP, FIXED);
    await fixture.service.retryWithChanges({ files: [APP], edit: { message: 'break (fixed)\n' } });
    const confirmed = await records(fixture);
    expect(await fixture.out(['log', '-1', '--format=%B', confirmed[1]?.newSha as string])).toBe('break (fixed)');
  }, 60_000);

  it('検証のスキップは確定記録に残り、検証のみの再実行は作業ツリーを戻して再検証する', async () => {
    await startFailing('line1\nline2\nline3\n');
    await fixture.writeOutput(APP, 'dirty\n');
    await fixture.service.rerunVerification();
    expect(fixture.workspace.store.current.replay?.current?.verifyAttempt).toBe(2);
    await fixture.service.skipVerification();
    expect(fixture.workspace.store.current.state).toBe('READY_TO_FINALIZE');
    const confirmed = await records(fixture);
    expect(confirmed[1]).toMatchObject({ outcome: 'reused', verification: 'skipped_by_user', verifyAttempts: 2 });
    expect(confirmed[2]).toMatchObject({ verification: 'passed' });
  }, 60_000);

  it('手動修正と後続コミットの変更が衝突すると停止し、解消後に続行できる', async () => {
    await startFailing('line1\nBAD-more\nline3\n');
    await fixture.writeOutput(APP, FIXED);
    await fixture.service.retryWithChanges();
    const session = fixture.workspace.store.current;
    expect(session.state).toBe('PAUSED_CONFLICT');
    expect(session.replay?.pause).toMatchObject({ reason: 'conflict', kind: 'merge_conflict', files: [APP] });

    await expect(fixture.service.resolveConflict()).rejects.toMatchObject({
      code: 'CONFLICT_UNRESOLVED',
      details: [APP],
    });
    await fixture.writeOutput(APP, 'line1\nfixed-more\nline3\n');
    await fixture.service.resolveConflict();
    expect(fixture.workspace.store.current.state).toBe('READY_TO_FINALIZE');
    const confirmed = await records(fixture);
    expect(confirmed[2]).toMatchObject({ manuallyModified: true, conflictResolved: true, verification: 'passed' });
    expect(await fixture.out(['show', `${confirmed[2]?.newSha}:${OTHER}`])).toBe('o2');
  }, 60_000);

  it('手動介入中の誤ったブランチ切替を検知し、当該コミット断面へ復旧できる', async () => {
    await startFailing();
    await fixture.out(['checkout', '-q', '-b', 'oops']);
    await expect(fixture.service.retryWithChanges()).rejects.toMatchObject({ code: 'HEAD_MISMATCH' });
    await fixture.service.recoverHead();
    expect(await fixture.out(['rev-parse', 'HEAD'])).toBe(c[1]);
    await fixture.writeOutput(APP, FIXED);
    await fixture.service.retryWithChanges();
    expect(fixture.workspace.store.current.state).toBe('READY_TO_FINALIZE');
  }, 60_000);

  it('アプリを再起動しても停止したコミットから手動介入を続けられる', async () => {
    await startFailing();
    await fixture.reopen();
    expect(fixture.workspace.store.current.state).toBe('PAUSED_VERIFY_FAILED');
    await fixture.writeOutput(APP, FIXED);
    await fixture.service.retryWithChanges();
    expect(fixture.workspace.store.current.state).toBe('READY_TO_FINALIZE');
    expect((await records(fixture)).map((record) => record.origSha)).toEqual(c);
  }, 60_000);

  it('PLANNING へ戻せない状態でのリセットは、出力リポジトリと確定記録を元に戻して失敗する', async () => {
    await startFailing();
    const { layout, store } = fixture.workspace;
    const refs = await fixture.out([FOR_EACH_REF]);
    const map = await readFile(layout.commitMap, 'utf8');
    await expect(resetReplayOutput(fixture.git, fixture.workspace)).rejects.toThrow(/PLANNING/);
    expect(store.current.state).toBe('PAUSED_VERIFY_FAILED');
    expect(await fixture.out([FOR_EACH_REF])).toBe(refs);
    expect(await fixture.out(['rev-parse', 'HEAD'])).toBe(c[1]);
    expect(await readFile(layout.commitMap, 'utf8')).toBe(map);
    expect((await readdir(layout.root)).filter((name) => name.startsWith('.histforge-reset-'))).toEqual([]);
  }, 60_000);

  it('中止してリセットすると出力リポジトリと確定記録を作り直して PLANNING へ戻る', async () => {
    await startFailing();
    await expect(fixture.service.resetToPlanning()).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await fixture.service.abort();
    expect(fixture.workspace.store.current.state).toBe('ABORTED');
    await fixture.service.resetToPlanning();
    expect(fixture.workspace.store.current).toMatchObject({ state: 'PLANNING', replay: null });
    expect(await records(fixture)).toEqual([]);
    expect(await fixture.out([FOR_EACH_REF])).toBe('');
    expect(await fixture.out(['config', 'core.autocrlf'])).toBe('false');
  }, 60_000);
});

describe('パス衝突（docs/specs/replay-and-intervention.md 第2節）', () => {
  let fixture: ReplayFixture;

  afterEach(async () => {
    await fixture?.cleanup();
  });

  it('衝突候補を展開して停止し、候補ファイルを整理してから続行できる', async () => {
    fixture = await createReplayFixture(async (repo) => {
      await repo.commit({ 'a.txt': 'A\n', 'b.txt': 'B\n' }, 'init');
    });
    await fixture.saveRecipe({
      replaceRules: [
        {
          id: 'p',
          enabled: true,
          pattern: 'a.txt',
          replacement: 'b.txt',
          isRegex: false,
          caseSensitive: true,
          targets: { fileContent: false, filePath: true, commitMessage: false, authorCommitter: false },
        },
      ],
    });
    await fixture.service.start();
    expect(fixture.workspace.store.current.replay?.pause).toMatchObject({
      kind: 'path_collision',
      files: ['b.txt'],
      collisions: [{ path: 'b.txt', sources: ['a.txt', 'b.txt'] }],
    });
    expect(fixture.workspace.store.current.replay?.current).toMatchObject({ replayIndex: 1, newSha: null });
    const { readFile } = await import('node:fs/promises');
    const outputFile = (name: string) => readFile(`${fixture.workspace.layout.outputRepo}/${name}`, 'utf8');
    expect([await outputFile('b.txt'), await outputFile(CANDIDATE)]).toEqual(['A\n', 'B\n']);
    await expect(fixture.service.skipVerification()).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await expect(fixture.service.resolveConflict({ force: true })).rejects.toMatchObject({
      code: 'CONFLICT_UNRESOLVED',
      details: [CANDIDATE],
    });
    await fixture.out(['rm', '-q', '--cached', '--ignore-unmatch', CANDIDATE]);
    await fixture.writeOutput('b.txt', 'A+B\n');
    const { rm } = await import('node:fs/promises');
    await rm(`${fixture.workspace.layout.outputRepo}/b.txt.histforge-conflict-1`);
    await fixture.service.resolveConflict();
    expect(fixture.workspace.store.current.state).toBe('READY_TO_FINALIZE');
    const [record] = await records(fixture);
    expect(await fixture.out(['ls-tree', '--name-only', record?.newSha as string])).toBe('b.txt');
    expect(await fixture.out(['show', `${record?.newSha}:b.txt`])).toBe('A+B');
  }, 60_000);
});
