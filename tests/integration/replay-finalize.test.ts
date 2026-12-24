import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { CommitMapRecord } from '@shared/types';
import { afterEach, describe, expect, it } from 'vitest';
import { readJsonl } from '../../src/main/infra/jsonl-file';
import { PlanService } from '../../src/main/services/plan-service';
import { createReplayFixture, type ReplayFixture } from '../helpers/replay-fixture';

const SECRET = 'secret.key';
const DELETE_SECRET = { id: 'del', enabled: true, kind: 'path' as const, pattern: SECRET };
const LOG_FORMAT = '--format=%s|%P|%an|%ae|%ad|%cn|%ce|%cd';
const FOR_EACH_REF = 'for-each-ref';

describe('リプレイと最終化（docs/specs/replay-and-intervention.md 第5節 正常系）', () => {
  let fixture: ReplayFixture;
  const c: string[] = [];

  afterEach(async () => {
    await fixture?.cleanup();
    c.length = 0;
  });

  /** 分岐・合流・タグを含む履歴（秘密ファイルは feature 側で追加・main で削除）。 */
  async function buildHistory(): Promise<void> {
    fixture = await createReplayFixture(async (repo) => {
      c.push(await repo.commit({ 'app.txt': 'v1\n' }, 'init'));
      c.push(await repo.commit({ [SECRET]: 'token-1\n', 'app.txt': 'v2\n' }, 'add key'));
      await repo.run(['checkout', '-q', '-b', 'feature']);
      c.push(await repo.commit({ 'feature.txt': 'f\n' }, 'feature work'));
      await repo.run(['checkout', '-q', 'main']);
      c.push(await repo.commit({ 'app.txt': 'v3\n' }, `fix after ${c[1]?.slice(0, 8)}`));
      await repo.run(['merge', '-q', '--no-ff', '-m', 'merge feature', 'feature']);
      c.push(await repo.run(['rev-parse', 'HEAD']));
      c.push(await repo.commit({ [SECRET]: null }, 'remove key'));
      await repo.run(['tag', 'light', c[3] as string]);
      await repo.run(['tag', '-a', '-m', `release of ${c[3]?.slice(0, 10)}`, 'v1', c[4] as string]);
      await repo.run(['tag', '-a', '-m', 'outer', 'v1-outer', 'v1']);
      await repo.run(['tag', 'tree-tag', `${c[0]}^{tree}`]);
    });
  }

  it('分岐・合流トポロジーとメタデータを保ち、タグを付け替え、旧オブジェクトを除去する', async () => {
    await buildHistory();
    await fixture.saveRecipe({ deleteRules: [DELETE_SECRET] });
    const predicted = await new PlanService({ git: fixture.source.git, workspace: fixture.workspace }).dryRun();
    const secretBlob = await fixture.source.run(['rev-parse', `${c[1]}:${SECRET}`]);

    await fixture.service.start();
    expect(fixture.workspace.store.current.state).toBe('READY_TO_FINALIZE');
    expect(await fixture.out([FOR_EACH_REF, '--format=%(refname)', 'refs/histforge/'])).not.toBe('');
    expect(await fixture.out(['cat-file', '-t', secretBlob])).toBe('blob');

    await fixture.service.finalize();
    const session = fixture.workspace.store.current;
    expect(session.state).toBe('COMPLETED');
    expect(session.result).toMatchObject({ purgeVerified: true, remoteVerifiedEmpty: true, tagsRetargeted: 3 });
    expect(session.result?.refMap).toEqual(predicted.refMap);
    expect(session.result?.refMap.map(({ ref }) => ref).sort()).toEqual([
      'refs/heads/feature',
      'refs/heads/main',
      'refs/tags/light',
      'refs/tags/v1',
      'refs/tags/v1-outer',
    ]);

    const sourceLog = (await fixture.source.run(['log', '--all', '--topo-order', LOG_FORMAT])).split('\n');
    const outputLog = (await fixture.out(['log', '--all', '--topo-order', LOG_FORMAT])).split('\n');
    const shape = (lines: string[]): string[] =>
      lines.map((line) => {
        const [subject, parents, ...rest] = line.split('|');
        return [subject?.replace(/[0-9a-f]{8}$/, '<sha>'), parents?.split(' ').length, ...rest].join('|');
      });
    expect(shape(outputLog)).toEqual(shape(sourceLog.filter((line) => !line.startsWith('remove key|'))));
    expect(await fixture.out(['log', '--all', '--format=%H'])).not.toContain(c[1]);

    expect(await fixture.out(['cat-file', '-t', 'v1'])).toBe('tag');
    expect(await fixture.out(['cat-file', '-t', 'v1-outer'])).toBe('tag');
    const outerObject = (await fixture.out(['cat-file', 'tag', 'v1-outer'])).split('\n')[0];
    expect(outerObject).toBe(`object ${await fixture.out(['rev-parse', 'v1'])}`);
    expect(await fixture.out(['rev-parse', 'v1^{commit}'])).toBe(await fixture.out(['rev-parse', 'main']));
    const newFix = await fixture.out(['rev-parse', 'light']);
    const tagger = await fixture.source.run(['tag', '-l', '--format=%(taggername) %(taggerdate:raw)', 'v1']);
    expect(await fixture.out(['tag', '-l', '--format=%(taggername) %(taggerdate:raw)', 'v1'])).toBe(tagger);
    expect(await fixture.out(['tag', '-l', '--format=%(contents:subject)', 'v1'])).toBe(
      `release of ${newFix.slice(0, 10)}`,
    );
    const newAddKey = await fixture.out(['rev-parse', 'light~1']);
    expect(await fixture.out(['log', '-1', '--format=%s', 'light'])).toBe(`fix after ${newAddKey.slice(0, 8)}`);

    expect(await fixture.out(['remote'])).toBe('');
    expect(await fixture.out([FOR_EACH_REF, 'refs/histforge/'])).toBe('');
    expect(await fixture.out(['status', '--porcelain'])).toBe('');
    expect(await fixture.out(['symbolic-ref', '--short', 'HEAD'])).toBe('main');
    await expect(fixture.out(['cat-file', '-e', secretBlob])).rejects.toThrow();
    await expect(fixture.out(['cat-file', '-e', c[1] as string])).rejects.toThrow();
  }, 60_000);

  it('ルールがなければ全コミットを再利用し、元と同じ SHA の履歴になる', async () => {
    await buildHistory();
    await fixture.service.start();
    await fixture.service.finalize();
    const { records } = await readJsonl<CommitMapRecord>(fixture.workspace.layout.commitMap);
    expect(records.every((record) => record.outcome === 'reused' && record.verification === 'no_tasks')).toBe(true);
    expect(await fixture.out(['rev-parse', 'main', 'feature', 'v1'])).toBe(
      await fixture.source.run(['rev-parse', 'main', 'feature', 'v1']),
    );
    expect(fixture.workspace.store.current.result).toMatchObject({
      commitsBefore: 6,
      commitsAfter: 6,
      firstChangedCommits: [],
    });
  }, 60_000);

  it('完了後も保存済みのレシピから計画とリプレイをやり直せる', async () => {
    fixture = await createReplayFixture(async (repo) => {
      await repo.commit({ 'README.md': 'hello\n', [SECRET]: 'remove\n' }, 'initial');
    });
    const original = await fixture.source.run(['rev-parse', 'HEAD']);
    await fixture.saveRecipe({ deleteRules: [DELETE_SECRET] });
    const recipe = fixture.workspace.store.current.recipe;
    await fixture.service.start();
    await fixture.service.finalize();
    const firstOutput = await fixture.out(['rev-parse', 'HEAD']);
    const { git } = fixture;
    const executable = git.executable;
    try {
      git.executable = join(fixture.workspace.layout.root, 'missing-git');
      await expect(fixture.service.resetToPlanning()).rejects.toThrow();
    } finally {
      git.executable = executable;
    }
    expect(fixture.workspace.store.current.state).toBe('COMPLETED');
    expect(await fixture.out(['rev-parse', 'HEAD'])).toBe(firstOutput);
    await fixture.service.resetToPlanning();
    expect(fixture.workspace.store.current).toMatchObject({ state: 'PLANNING', recipe, result: null, replay: null });
    expect(await fixture.out(['remote'])).toBe('');
    expect(await fixture.source.run(['rev-parse', 'HEAD'])).toBe(original);
    await fixture.service.start();
    await fixture.service.finalize();
    expect(fixture.workspace.store.current.state).toBe('COMPLETED');
  }, 60_000);

  it('最終化が失敗した場合は FAILED（finalizing）となり、再実行で完了できる', async () => {
    await buildHistory();
    await fixture.saveRecipe({ deleteRules: [DELETE_SECRET] });
    await fixture.service.start();
    const refLock = join(fixture.workspace.layout.outputRepo, '.git', 'refs', 'heads', 'main.lock');
    await writeFile(refLock, '', { flag: 'wx' });
    try {
      await expect(fixture.service.finalize()).rejects.toThrow('main');
      expect(await fixture.out([FOR_EACH_REF, 'refs/heads', 'refs/tags'])).toBe('');
    } finally {
      await rm(refLock, { force: true });
    }
    await fixture.out(['remote', 'add', 'origin', 'https://example.com/repo.git']);
    await expect(fixture.service.finalize()).rejects.toThrow('リモート');
    expect(fixture.workspace.store.current).toMatchObject({ state: 'FAILED', lastError: { stage: 'finalizing' } });
    await fixture.out(['remote', 'remove', 'origin']);
    await fixture.service.finalize();
    expect(fixture.workspace.store.current.state).toBe('COMPLETED');
    expect(fixture.workspace.store.current.result?.tagsRetargeted).toBe(3);
  }, 60_000);
});
