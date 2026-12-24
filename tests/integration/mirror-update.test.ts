import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { pullIntoMirror } from '../../src/main/infra/mirror-update';
import { createTestRepo } from '../helpers/git-repo';
import { createTempDir } from '../helpers/temp-dir';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0)) await dispose();
});

describe('ミラーへの取り込み（実 git CLI）', () => {
  it('前回の失敗で残った受け取り用の参照を消してから取り込み、ブランチとして扱わない', async () => {
    const source = await createTestRepo();
    const temp = await createTempDir('histforge-mirror-');
    cleanup.push(source.cleanup, temp.cleanup);
    const head = await source.commit({ 'a.txt': 'A' }, 'A');
    const mirror = join(temp.path, 'mirror');
    await source.run(['clone', '--mirror', '--no-hardlinks', source.path, mirror]);
    const git = source.git;
    for (const name of ['stale-1', 'stale-2']) {
      await git.run(['update-ref', `refs/histforge-incoming/heads/${name}`, head], { cwd: mirror });
    }

    const changes = await pullIntoMirror(git, mirror, source.path);

    expect(changes).toEqual({ added: [], updated: [], removed: [], tagsChanged: 0 });
    const refs = await git.runText(['for-each-ref', '--format=%(refname)'], { cwd: mirror });
    expect(refs.trim().split('\n')).toEqual(['refs/heads/main']);
  });
});
