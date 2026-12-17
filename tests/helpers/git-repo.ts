import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { GitCli } from '../../src/main/infra/git-cli';
import { createTempDir } from './temp-dir';

/** コミット時に書き込むファイル内容（null は削除）。 */
export type FileChanges = Record<string, string | Buffer | null>;

/** テスト用の一時 git リポジトリ。 */
export interface TestRepo {
  path: string;
  git: GitCli;
  /** git を実行し標準出力（末尾改行除去）を返す。 */
  run(args: readonly string[]): Promise<string>;
  /** ファイルを書き換えてコミットし、新しいコミット SHA を返す。日時は呼び出しごとに1分ずつ進む。 */
  commit(changes: FileChanges, message: string): Promise<string>;
  cleanup(): Promise<void>;
}

const BASE_TIME = 1_700_000_000;

/** 決定論的な Author / Committer で一時リポジトリを作る（初期ブランチ main）。 */
export async function createTestRepo(): Promise<TestRepo> {
  const temp = await createTempDir('histforge-repo-');
  const git = new GitCli();
  let tick = 0;

  const run = async (args: readonly string[]): Promise<string> =>
    (await git.runText(args, { cwd: temp.path })).trimEnd();

  await run(['init', '-q', '-b', 'main']);
  await run(['config', 'core.autocrlf', 'false']);

  const writeChanges = async (changes: FileChanges): Promise<void> => {
    for (const [file, content] of Object.entries(changes)) {
      const target = join(temp.path, ...file.split('/'));
      if (content === null) {
        await rm(target, { force: true });
        continue;
      }
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content);
    }
  };

  return {
    path: temp.path,
    git,
    run,
    async commit(changes, message) {
      await writeChanges(changes);
      await run(['add', '-A']);
      const date = `${BASE_TIME + tick++ * 60} +0900`;
      await git.run(['commit', '-q', '--allow-empty', '-m', message], {
        cwd: temp.path,
        env: {
          GIT_AUTHOR_NAME: 'Test Author',
          GIT_AUTHOR_EMAIL: 'author@example.com',
          GIT_AUTHOR_DATE: date,
          GIT_COMMITTER_NAME: 'Test Committer',
          GIT_COMMITTER_EMAIL: 'committer@example.com',
          GIT_COMMITTER_DATE: date,
        },
      });
      return run(['rev-parse', 'HEAD']);
    },
    cleanup: temp.cleanup,
  };
}
