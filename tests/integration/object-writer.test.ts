import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildTreeFromFiles, hashGitObject } from '../../src/main/domain/git-object';
import { GitCli } from '../../src/main/infra/git-cli';
import { ObjectWriter } from '../../src/main/infra/object-writer';
import { createTestRepo, type TestRepo } from '../helpers/git-repo';

const git = new GitCli();
const TEMP = '.histforge-tmp';

describe('ObjectWriter（オブジェクトの書き込み）', () => {
  let repo: TestRepo;
  let writer: ObjectWriter;

  afterEach(async () => {
    await writer?.close();
    await repo?.cleanup();
  });

  /** リポジトリと書き込み器を用意する。 */
  async function setup(): Promise<void> {
    repo = await createTestRepo();
    writer = new ObjectWriter(git, repo.path, join(repo.path, '.git', TEMP));
  }

  it('受け取った blob・tree・commit を書き込み、計算した ID と同じ ID で読み出せる', async () => {
    await setup();
    const blob = Buffer.from('hello\n');
    const blobSha = hashGitObject('blob', blob);
    writer.add('blob', blobSha, blob);
    const trees: Array<[string, Buffer]> = [];
    const treeSha = buildTreeFromFiles([{ path: 'dir/a.txt', mode: '100644', sha: blobSha }], (sha, content) =>
      trees.push([sha, content]),
    );
    for (const [sha, content] of trees) writer.add('tree', sha, content);
    const commit = Buffer.from(
      `tree ${treeSha}\nauthor A <a@example.com> 1700000000 +051800\ncommitter C <c@example.com> 1700000000 +0900\n\nmsg\n`,
    );
    const commitSha = hashGitObject('commit', commit);
    writer.add('commit', commitSha, commit);
    await writer.flush();
    expect(await git.runText(['cat-file', '-t', commitSha], { cwd: repo.path })).toBe('commit\n');
    expect((await git.run(['cat-file', 'commit', commitSha], { cwd: repo.path })).stdout.equals(commit)).toBe(true);
    expect(await git.runText(['cat-file', 'blob', `${treeSha}:dir/a.txt`], { cwd: repo.path })).toBe('hello\n');
    expect(await readdir(join(repo.path, '.git', TEMP))).toEqual([]);
  });

  it('同じオブジェクトは一度だけ書き込み、即時書き込みでも ID を返す', async () => {
    await setup();
    const blob = Buffer.from('same');
    const sha = hashGitObject('blob', blob);
    writer.add('blob', sha, blob);
    await writer.flush();
    writer.add('blob', sha, blob);
    await writer.flush();
    const tag = Buffer.from(`object ${sha}\ntype blob\ntag t\ntagger T <t@example.com> 1700000000 +0900\n\nm\n`);
    expect(await writer.writeNow('tag', tag)).toBe(hashGitObject('tag', tag));
  });

  it('計算した ID と書き込んだ ID が異なる場合は例外とする', async () => {
    await setup();
    writer.add('blob', '0'.repeat(40), Buffer.from('content'));
    await expect(writer.flush()).rejects.toThrow('ID が一致しません');
  });
});
