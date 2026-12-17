import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  isShallowRepository,
  readDag,
  readDefaultBranch,
  readObjectFormat,
  readRefsSnapshot,
  readWorkingTreeStatus,
} from '../../src/main/infra/mirror-repo';
import { createTestRepo, type TestRepo } from '../helpers/git-repo';

describe('ミラーリポジトリの照会（実 git CLI）', () => {
  let repo: TestRepo;
  let a: string;
  let b: string;
  let c: string;

  beforeAll(async () => {
    repo = await createTestRepo();
    a = await repo.commit({ 'a.txt': '1' }, 'A');
    b = await repo.commit({ 'a.txt': '2' }, 'B');
    await repo.run(['branch', 'feature', a]);
    await repo.run(['checkout', '-q', 'feature']);
    c = await repo.commit({ 'c.txt': '3' }, 'C');
    await repo.run(['checkout', '-q', 'main']);
    await repo.run(['tag', 'light', a]);
    await repo.run(['tag', '-a', '-m', 'annotated', 'v1', b]);
    await repo.run(['tag', '-a', '-m', 'tag of tag', 'v1-signed', 'v1']);
    await repo.run(['tag', 'tree-tag', `${b}^{tree}`]);
    await repo.run(['update-ref', 'refs/notes/commits', a]);
  });

  afterAll(async () => {
    await repo.cleanup();
  });

  it('ブランチ・タグ（剥がした最終ターゲット）・その他の参照を取得する', async () => {
    const snapshot = await readRefsSnapshot(repo.git, repo.path);
    expect(snapshot.heads).toEqual({ main: b, feature: c });
    const tags = Object.fromEntries(snapshot.tags.map((tag) => [tag.name, [tag.kind, tag.targetSha, tag.targetType]]));
    expect(tags).toEqual({
      light: ['lightweight', a, 'commit'],
      v1: ['annotated', b, 'commit'],
      'v1-signed': ['annotated', b, 'commit'],
      'tree-tag': ['lightweight', await repo.run(['rev-parse', `${b}^{tree}`]), 'tree'],
    });
    expect(snapshot.tags.find((tag) => tag.name === 'v1')?.tagObjectSha).toBe(await repo.run(['rev-parse', 'v1']));
    expect(snapshot.otherRefs).toEqual(['refs/notes/commits']);
  });

  it('全ブランチの DAG（親・Committer 日時）を取得する', async () => {
    const dag = await readDag(repo.git, repo.path);
    expect([...dag.keys()].sort()).toEqual([a, b, c].sort());
    expect(dag.get(c)).toEqual({ sha: c, parents: [a], committerTime: 1_700_000_120 });
    expect(dag.get(a)?.parents).toEqual([]);
  });

  it('既定ブランチ・オブジェクト形式・shallow 判定・作業ツリーの変更有無を取得する', async () => {
    await expect(readDefaultBranch(repo.git, repo.path)).resolves.toBe('main');
    await expect(readObjectFormat(repo.git, repo.path)).resolves.toBe('sha1');
    await expect(isShallowRepository(repo.git, repo.path)).resolves.toBe(false);
    await expect(readWorkingTreeStatus(repo.git, repo.path)).resolves.toBe('clean');
    await repo.run(['checkout', '-q', '--detach']);
    await expect(readDefaultBranch(repo.git, repo.path)).resolves.toBeNull();
    await repo.run(['checkout', '-q', 'main']);
  });
});
