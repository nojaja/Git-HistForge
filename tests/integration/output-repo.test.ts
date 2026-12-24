import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { OutputRepo } from '../../src/main/infra/output-repo';
import { createTestRepo, type TestRepo } from '../helpers/git-repo';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0)) await dispose();
});

/**
 * 3ファイルをコミットしたリポジトリと、その出力リポジトリ操作を作る。
 * @returns リポジトリと操作
 */
async function setup(): Promise<{ repo: TestRepo; output: OutputRepo }> {
  const repo = await createTestRepo();
  cleanup.push(repo.cleanup);
  await repo.commit({ 'a.txt': 'a0', 'b.txt': 'b0', 'c.txt': 'c0' }, 'base');
  return { repo, output: new OutputRepo(repo.git, repo.path) };
}

describe('出力リポジトリの作業ツリー操作（実 git CLI）', () => {
  it('指定した複数のファイルだけをステージしてツリーを書き込む', async () => {
    const { repo, output } = await setup();
    for (const name of ['a.txt', 'b.txt', 'c.txt']) await writeFile(join(repo.path, name), `${name} changed`);
    const tree = await output.stageAndWriteTree(['a.txt', 'b.txt']);
    const show = (path: string) => repo.run(['cat-file', '-p', `${tree}:${path}`]);
    expect(await Promise.all(['a.txt', 'b.txt', 'c.txt'].map(show))).toEqual(['a.txt changed', 'b.txt changed', 'c0']);
  });

  it('blob をサブディレクトリへ書き出し、作業ツリーのファイルを読める（なければ null）', async () => {
    const { repo, output } = await setup();
    const blob = await repo.run(['rev-parse', 'HEAD:b.txt']);
    await output.writeBlobToWorktree('new/dir/b.copy', blob);
    expect(await readFile(join(repo.path, 'new', 'dir', 'b.copy'), 'utf8')).toBe('b0');
    expect((await output.readWorktreeFile('new/dir/b.copy'))?.toString()).toBe('b0');
    await expect(output.readWorktreeFile('missing.txt')).resolves.toBeNull();
  });

  it('ツリーを作業ツリーへ展開し終えてから戻る', async () => {
    const { repo, output } = await setup();
    const tree = await repo.run(['rev-parse', 'HEAD^{tree}']);
    await writeFile(join(repo.path, 'a.txt'), 'dirty');
    await output.readTreeIntoWorktree(tree);
    expect(await readFile(join(repo.path, 'a.txt'), 'utf8')).toBe('a0');
  });
});
