import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CatFileBatch } from '../../src/main/infra/cat-file-batch';
import { GitAbortedError, GitCli, GitCommandError, GitNotFoundError } from '../../src/main/infra/git-cli';
import { createTestRepo, type TestRepo } from '../helpers/git-repo';

/** git の blob オブジェクト ID を計算する。 */
function blobSha(content: Buffer): string {
  return createHash('sha1')
    .update(Buffer.concat([Buffer.from(`blob ${content.length}\0`), content]))
    .digest('hex');
}

describe('GitCli（実 git CLI）', () => {
  let repo: TestRepo;
  let firstCommit: string;
  const binary = Buffer.from([0x00, 0x01, 0xff, 0x0a, 0x00]);

  beforeAll(async () => {
    repo = await createTestRepo();
    firstCommit = await repo.commit({ 'README.md': 'hello\n', '資料/社外秘.txt': '機密\n', 'bin.dat': binary }, 'init');
  });

  afterAll(async () => {
    await repo.cleanup();
  });

  it('コマンドを引数配列で実行し、標準出力を返す', async () => {
    await expect(repo.run(['rev-parse', 'HEAD'])).resolves.toBe(firstCommit);
  });

  it('日本語ファイル名をエスケープせずに出力する（core.quotepath=false）', async () => {
    const files = (await repo.run(['ls-files'])).split('\n');
    expect(files).toContain('資料/社外秘.txt');
  });

  it('引数中の空白やシェルのメタ文字を解釈しない', async () => {
    const message = 'a; echo injected && $(whoami) "quoted"';
    const sha = await repo.commit({}, message);
    await expect(repo.run(['log', '-1', '--format=%s', sha])).resolves.toBe(message);
  });

  it('標準入力を渡し、バイナリの標準出力をそのまま返す', async () => {
    const written = await repo.git.runText(['hash-object', '-w', '--stdin'], { cwd: repo.path, input: binary });
    expect(written.trim()).toBe(blobSha(binary));
    const { stdout } = await repo.git.run(['cat-file', 'blob', blobSha(binary)], { cwd: repo.path });
    expect(Buffer.compare(stdout, binary)).toBe(0);
  });

  it('非ゼロ終了は GitCommandError（引数・終了コード・stderr を含む）', async () => {
    const error = await repo.git.run(['rev-parse', '--verify', 'no-such-ref'], { cwd: repo.path }).catch((e) => e);
    expect(error).toBeInstanceOf(GitCommandError);
    expect(error).toMatchObject({ exitCode: 128, args: ['rev-parse', '--verify', 'no-such-ref'] });
    expect((error as GitCommandError).stderr).toMatch(/fatal/);
  });

  it('許可した終了コードはエラーにしない', async () => {
    await repo.commit({ 'README.md': 'changed\n' }, 'change');
    const result = await repo.git.run(['diff', '--quiet', 'HEAD~1', 'HEAD'], { cwd: repo.path, okExitCodes: [0, 1] });
    expect(result.exitCode).toBe(1);
  });

  it('中断シグナルで中断すると GitAbortedError（プロセスツリー終了処理を呼ぶ）', async () => {
    const killed: number[] = [];
    const git = new GitCli({
      killTree: async (pid) => {
        killed.push(pid);
        process.kill(pid);
      },
    });
    await expect(git.run(['--version'], { cwd: repo.path, signal: AbortSignal.abort() })).rejects.toBeInstanceOf(
      GitAbortedError,
    );
    expect(killed).toHaveLength(1);
  });

  it('プロセスツリー終了処理がなくても中断でき、中断エラーは操作名を示す', async () => {
    const git = new GitCli();
    await expect(git.run(['--version'], { cwd: repo.path, signal: AbortSignal.abort() })).rejects.toMatchObject({
      name: 'GitAbortedError',
      message: 'git --version を中断しました',
      args: ['--version'],
    });
    expect(new GitAbortedError([]).message).toBe('git  を中断しました');
  });

  it('git が見つからない場合は GitNotFoundError', async () => {
    const missing = new GitCli({ gitExecutable: join(repo.path, 'no-such-git') });
    await expect(missing.run(['--version'], { cwd: repo.path })).rejects.toBeInstanceOf(GitNotFoundError);
  });

  describe('CatFileBatch（常駐 cat-file --batch）', () => {
    let batch: CatFileBatch;

    beforeAll(() => {
      batch = CatFileBatch.start(repo.git, repo.path);
    });

    afterAll(async () => {
      await batch.close();
    });

    it('blob・commit を読み出し、存在しないオブジェクトは null を返す', async () => {
      const blob = await batch.read(blobSha(binary));
      expect(blob).toMatchObject({ type: 'blob', size: binary.length });
      expect(Buffer.compare(blob?.content ?? Buffer.alloc(0), binary)).toBe(0);

      const commit = await batch.read(firstCommit);
      expect(commit?.type).toBe('commit');
      expect(commit?.content.toString('utf8')).toMatch(/^tree [0-9a-f]{40}\n/);

      await expect(batch.read('0'.repeat(40))).resolves.toBeNull();
    });

    it('並行して要求しても要求順に正しく対応付ける', async () => {
      const shas = [firstCommit, blobSha(binary), '0'.repeat(40)];
      const requests = Array.from({ length: 60 }, (_, i) => shas[i % shas.length] as string);
      const results = await Promise.all(requests.map((sha) => batch.read(sha)));
      results.forEach((result, i) => {
        if (i % 3 === 2) {
          expect(result).toBeNull();
        } else {
          expect(result?.sha).toBe(requests[i]);
        }
      });
    });
  });
});
