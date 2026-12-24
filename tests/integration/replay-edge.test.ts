import { appendFile, chmod, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { CommitMapRecord, VerificationTask } from '@shared/types';
import { afterEach, describe, expect, it } from 'vitest';
import { readJsonl } from '../../src/main/infra/jsonl-file';
import { createReplayFixture, failIfContains, inRepoTask, NODE, type ReplayFixture } from '../helpers/replay-fixture';

const SECRET = 'secret.key';
const APP = 'app.txt';
const DELETE_SECRET = { id: 'del', enabled: true, kind: 'path' as const, pattern: SECRET };
const PASS = `${NODE} -e "process.exit(0)"`;
const READY = 'READY_TO_FINALIZE';
const WIN = process.platform === 'win32';

/** 確定記録を読む。 */
async function records(fixture: ReplayFixture): Promise<CommitMapRecord[]> {
  return (await readJsonl<CommitMapRecord>(fixture.workspace.layout.commitMap)).records;
}

describe('リプレイの境界条件', () => {
  let fixture: ReplayFixture;

  afterEach(async () => {
    await fixture?.cleanup();
  });

  it('縮退したマージは冗長な親を除いて剪定し、元から冗長な --no-ff マージは保持する', async () => {
    const c: Record<string, string> = {};
    fixture = await createReplayFixture(async (repo) => {
      c.c0 = await repo.commit({ [APP]: 'v1\n' }, 'init');
      await repo.run(['checkout', '-q', '-b', 'side']);
      c.f1 = await repo.commit({ [SECRET]: 'k\n' }, 'secret only');
      await repo.run(['checkout', '-q', 'main']);
      c.m1 = await repo.commit({ [APP]: 'v2\n' }, 'main work');
      await repo.run(['merge', '-q', '--no-ff', '-m', 'merge side', 'side']);
      await repo.run(['checkout', '-q', '-b', 'feature2']);
      c.f2 = await repo.commit({ 'f2.txt': 'f2\n' }, 'feature2');
      await repo.run(['checkout', '-q', 'main']);
      await repo.run(['merge', '-q', '--no-ff', '-m', 'merge feature2', 'feature2']);
      await repo.run(['branch', '-D', 'side']);
    });
    await fixture.saveRecipe({ deleteRules: [DELETE_SECRET] });
    await fixture.service.start();
    await fixture.service.finalize();
    const outcomes = Object.fromEntries((await records(fixture)).map((record) => [record.origSha, record]));
    expect(outcomes[c.f1 as string]?.outcome).toBe('dropped_empty');
    expect(await fixture.out(['log', '--format=%s|%p', 'main'])).toMatch(
      /^merge feature2\|\S+ \S+\nfeature2\|\S+\nmain work\|\S+\ninit\|$/,
    );
    expect(fixture.workspace.store.current.result).toMatchObject({ dropped: 2, mergesBecameNonMerge: 0 });
  }, 60_000);

  it('encoding ヘッダと非標準なタイムゾーン表記をバイト単位で保つ', async () => {
    let raw = Buffer.alloc(0);
    fixture = await createReplayFixture(async (repo) => {
      await repo.commit({ [SECRET]: 'k\n', [APP]: 'v1\n' }, 'init');
      const tree = await repo.run(['rev-parse', 'HEAD^{tree}']);
      const parent = await repo.run(['rev-parse', 'HEAD']);
      raw = Buffer.concat([
        Buffer.from(`tree ${tree}\nparent ${parent}\n`),
        Buffer.from(
          'author T\xe9st <t@example.com> 1700000000 +051800\ncommitter C <c@example.com> 1700000000 +0900\n',
          'latin1',
        ),
        Buffer.from('encoding ISO-8859-1\n\ncaf\xe9\n', 'latin1'),
      ]);
      const sha = (
        await repo.git.runText(['hash-object', '-t', 'commit', '-w', '--literally', '--stdin'], {
          cwd: repo.path,
          input: raw,
        })
      ).trim();
      await repo.run(['update-ref', 'refs/heads/main', sha]);
    });
    await fixture.saveRecipe({ deleteRules: [DELETE_SECRET] });
    await fixture.service.start();
    const [, record] = await records(fixture);
    const content = (
      await fixture.source.git.run(['cat-file', 'commit', record?.newSha as string], {
        cwd: fixture.workspace.layout.outputRepo,
      })
    ).stdout;
    const body = (buffer: Buffer): Buffer => buffer.subarray(buffer.indexOf('author'));
    expect(body(content).equals(body(raw))).toBe(true);
  }, 60_000);

  it('Squash を指定したコミットを1つの統合後コミットとして生成する', async () => {
    const c: string[] = [];
    fixture = await createReplayFixture(async (repo) => {
      c.push(await repo.commit({ [APP]: 'v1\n' }, 'init'));
      c.push(await repo.commit({ [APP]: 'v2\n' }, 'part A'));
      c.push(await repo.commit({ [APP]: 'v3\n' }, 'part B'));
    });
    await fixture.saveRecipe({
      squashes: [{ commit: c[2] as string, into: c[1] as string, metadataFrom: 'B', message: null }],
    });
    await fixture.setVerification({ mode: 'all_commits', tasks: [inRepoTask('pass', PASS)] });
    await fixture.service.start();
    expect((await records(fixture)).map((record) => [record.outcome, record.verification])).toEqual([
      ['reused', 'passed'],
      ['squashed_into_next', 'not_target'],
      ['squash_result', 'passed'],
    ]);
    expect(await fixture.out(['log', '--format=%B', '-1', (await records(fixture))[2]?.newSha as string])).toBe(
      'part A\n\npart B',
    );
  }, 60_000);

  it('一時停止の要求で検証タスクを終了して PAUSED_USER となり、再開で続きを処理する', async () => {
    fixture = await createReplayFixture(async (repo) => {
      await repo.commit({ [APP]: 'v1\n' }, 'init');
    });
    await fixture.setVerification({
      mode: 'all_commits',
      tasks: [inRepoTask('hang', `${NODE} -e "setTimeout(() => {}, 60000)"`)],
    });
    const running = fixture.service.start();
    await expect(fixture.service.start()).rejects.toMatchObject({ code: 'BUSY', message: '他の操作を実行中です' });
    await new Promise((resolve) => setTimeout(resolve, 1500));
    fixture.service.requestPause();
    await running;
    expect(fixture.workspace.store.current.replay?.pause).toMatchObject({ reason: 'user', recoveredFromCrash: false });
    await expect(fixture.service.recoverHead()).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await fixture.setVerification({ tasks: [inRepoTask('pass', PASS)] });
    await fixture.service.resume();
    expect(fixture.workspace.store.current.state).toBe(READY);
  }, 60_000);

  it('強制終了で保存されなかった進捗を確定ログから復元し、未確定コミットから再開できる', async () => {
    fixture = await createReplayFixture(async (repo) => {
      await repo.commit({ [APP]: 'ok\n' }, 'init');
      await repo.commit({ [APP]: 'BAD\n' }, 'second');
    });
    await fixture.setVerification({ mode: 'all_commits', tasks: [inRepoTask('fail', failIfContains(APP, 'BAD'))] });
    await fixture.service.start();
    const { store, layout } = fixture.workspace;
    const beforeCrash = store.current.replay;
    expect(beforeCrash?.confirmedCount).toBe(1);
    expect(beforeCrash?.current?.origSha).toBe(await fixture.source.run(['rev-parse', 'HEAD']));
    await store.update((session) => ({
      ...session,
      state: 'VERIFYING',
      replay: beforeCrash && { ...beforeCrash, confirmedCount: 0 },
    }));
    await appendFile(layout.commitMap, '{"seq":2');
    await fixture.writeOutput('leftover.tmp', 'x');
    await fixture.reopen();
    expect(fixture.workspace.store.current).toMatchObject({ state: 'PAUSED_USER' });
    expect(fixture.workspace.store.current.replay).toMatchObject({
      confirmedCount: 1,
      current: beforeCrash?.current,
      pause: { recoveredFromCrash: true },
    });
    await fixture.setVerification({ tasks: [inRepoTask('pass', PASS)] });
    await fixture.service.resume();
    expect(fixture.workspace.store.current.state).toBe(READY);
    expect(fixture.workspace.store.current.replay?.confirmedCount).toBe(2);
    expect((await records(fixture)).map((record) => record.seq)).toEqual([1, 2]);
    expect(await fixture.out(['status', '--porcelain'])).toBe('');
  }, 60_000);

  it('外部スクリプトへ HISTFORGE_* 環境変数を渡し、存在しないスクリプトは開始前に検知する', async () => {
    fixture = await createReplayFixture(async (repo) => {
      await repo.commit({ [APP]: 'v1\n' }, 'init');
      await repo.commit({ [APP]: 'v2\n' }, 'second');
    });
    const { scriptDir, root } = fixture.workspace.layout;
    const task = (command: string): VerificationTask => ({
      ...inRepoTask('ext', command),
      sourceType: 'external_script',
      ...(WIN ? {} : { shell: 'sh' as const }),
    });
    await fixture.setVerification({ mode: 'all_commits', tasks: [task(WIN ? 'missing.cmd' : 'missing.sh')] });
    await expect(fixture.service.start()).rejects.toMatchObject({
      code: 'SCRIPT_NOT_FOUND',
      message: '外部スクリプトが見つかりません',
    });

    const script = WIN ? 'verify.cmd' : 'verify.sh';
    const body = WIN
      ? '@echo %HISTFORGE_ORIG_COMMIT_SHA% %HISTFORGE_REPLAY_INDEX%/%HISTFORGE_REPLAY_TOTAL%>> "%HISTFORGE_WORKSPACE_DIR%\\seen.txt"\r\n'
      : 'echo "$HISTFORGE_ORIG_COMMIT_SHA $HISTFORGE_REPLAY_INDEX/$HISTFORGE_REPLAY_TOTAL" >> "$HISTFORGE_WORKSPACE_DIR/seen.txt"\n';
    await writeFile(join(scriptDir, script), body);
    await chmod(join(scriptDir, script), 0o755);
    await fixture.setVerification({ tasks: [task(script)] });
    await fixture.service.start();
    const seen = (await readFile(join(root, 'seen.txt'), 'utf8')).trim().split(/\r?\n/);
    const shas = (await records(fixture)).map((record) => record.origSha);
    expect(seen).toEqual([`${shas[0]} 1/2`, `${shas[1]} 2/2`]);
  }, 60_000);

  it('開始できない状態・無効なレシピ・Dry-Run のエラーでは開始を拒否する', async () => {
    fixture = await createReplayFixture(async (repo) => {
      await repo.commit({ [APP]: 'v1\n' }, 'init');
    });
    await expect(fixture.service.resume()).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await expect(fixture.service.recoverHead()).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await fixture.workspace.store.update((session) => ({
      ...session,
      recipe: { ...session.recipe, selectedBranches: [] },
    }));
    await expect(fixture.service.start()).rejects.toMatchObject({ code: 'INVALID_RECIPE' });
    await fixture.workspace.store.update((session) => ({
      ...session,
      recipe: { ...session.recipe, selectedBranches: ['main'] },
    }));
    await fixture.saveRecipe({
      replaceRules: [
        {
          id: 'bad-path',
          enabled: true,
          pattern: APP,
          replacement: '../app.txt',
          isRegex: false,
          caseSensitive: true,
          targets: { fileContent: false, filePath: true, commitMessage: false, authorCommitter: false },
        },
      ],
    });
    await expect(fixture.service.start()).rejects.toMatchObject({
      code: 'PLAN_BLOCKED',
      message: 'Dry-Run にエラーがあるためリプレイを開始できません',
      details: ['INVALID_RENAMED_PATH'],
    });
    expect(fixture.workspace.store.current.state).toBe('PLANNING');
  }, 60_000);
});
