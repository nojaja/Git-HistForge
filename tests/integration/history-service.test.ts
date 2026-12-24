import type { HistoryRow, HistorySide, HistoryViewInfo, ReplaceRule } from '@shared/types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HistoryService } from '../../src/main/services/history-service';
import { PlanService } from '../../src/main/services/plan-service';
import { createReplayFixture, type ReplayFixture } from '../helpers/replay-fixture';

const SECRET = 'secret.key';
const TAG_V1 = 'refs/tags/v1';
const MAIN_REF = 'refs/heads/main';
const DELETE_SECRET = { id: 'del', enabled: true, kind: 'path' as const, pattern: SECRET };

/**
 * テスト用の文字列置換ルールを作る。
 * @param pattern 検索文字列
 * @param replacement 置換後の文字列
 * @param target 適用対象
 * @returns ルール
 */
function replaceRule(pattern: string, replacement: string, target: keyof ReplaceRule['targets']): ReplaceRule {
  return {
    id: pattern,
    enabled: true,
    pattern,
    replacement,
    isRegex: false,
    caseSensitive: true,
    targets: { fileContent: false, filePath: false, commitMessage: false, authorCommitter: false, [target]: true },
  };
}

describe('HistoryService（docs/specs/gui-views.md 2.5）', () => {
  let fixture: ReplayFixture;
  let history: HistoryService;
  const c: string[] = [];

  beforeEach(async () => {
    c.length = 0;
    fixture = await createReplayFixture(async (repo) => {
      c.push(await repo.commit({ 'app.txt': 'v1\n' }, 'init'));
      c.push(await repo.commit({ [SECRET]: 'token\n', 'app.txt': 'v2\n' }, 'add key'));
      await repo.run(['checkout', '-q', '-b', 'feature']);
      c.push(await repo.commit({ [SECRET]: 'token2\n' }, 'only key'));
      await repo.run(['checkout', '-q', 'main']);
      c.push(await repo.commit({ 'app.txt': 'v3\n', 'bin.dat': Buffer.from([0, 1, 2]) }, 'third'));
      await repo.run(['merge', '-q', '--no-ff', '-m', 'merge feature', 'feature']);
      c.push(await repo.run(['rev-parse', 'HEAD']));
      await repo.run(['tag', 'v1', c[3] as string]);
    });
    await fixture.saveRecipe({ deleteRules: [DELETE_SECRET] });
    const plan = new PlanService({ git: fixture.source.git, workspace: fixture.workspace });
    history = new HistoryService({
      git: fixture.source.git,
      workspace: fixture.workspace,
      plan,
      predict: (recipe) => plan.dryRun(recipe),
    });
  });

  afterEach(async () => {
    await history.close();
    await fixture.cleanup();
  });

  const allRows = async (info: HistoryViewInfo, side: HistorySide): Promise<HistoryRow[]> =>
    history.rows({ viewId: info.viewId, side, start: 0, count: info[side].rowCount });

  /** 編集後グラフの形（件名・バッジ・参照・レーン）。 */
  const shape = (rows: HistoryRow[]): unknown[] =>
    rows.map((row) => [row.subject, row.placeholder, row.badges, row.refs, row.layout]);

  it('予測（行揃え）: ドロップは空欄、参照は対応先へ移り、選択の対応行を持つ', async () => {
    const info = await history.open({ source: 'plan', mode: 'aligned' });
    expect(info.predictionError).toBeNull();
    expect(info.left.rowCount).toBe(5);
    expect(info.right.rowCount).toBe(5);
    const left = await allRows(info, 'left');
    const right = await allRows(info, 'right');
    expect(left.map((row) => row.subject)).toEqual(['merge feature', 'third', 'only key', 'add key', 'init']);
    expect(left[1]?.refs).toEqual([TAG_V1]);
    expect(left[0]?.refs).toContain(MAIN_REF);
    // feature 側がすべてドロップされ、差分のなくなったマージも剪定される
    expect(right[0]).toMatchObject({ sha: null, placeholder: 'dropped', badges: ['deletions', 'dropped'] });
    expect(right[2]).toMatchObject({ sha: null, placeholder: 'dropped', badges: ['deletions', 'dropped'] });
    expect(left[3]?.badges).toContain('deletions');
    expect((await history.commitDetail(info.viewId, 'right', 3))?.removedFiles).toMatchObject([
      { path: SECRET, status: 'D', recipeDeletion: true, oldBlob: expect.any(String), newBlob: null },
    ]);
    expect(
      (await history.commitDetail(info.viewId, 'left', 3))?.files.find((file) => file.path === SECRET)?.recipeDeletion,
    ).toBe(true);
    expect(left.map((row) => row.counterpart)).toEqual([1, 1, 3, 3, 4]);
    expect(right.map((row) => row.counterpart)).toEqual([null, 1, null, 3, 4]);
    expect(right[3]?.badges).toContain('deletions');
    expect(right[1]?.refs).toEqual([MAIN_REF, TAG_V1]);
    expect(right[3]?.refs).toEqual(['refs/heads/feature']);

    const independent = await history.open({ source: 'plan', mode: 'independent' });
    expect(independent.right.rowCount).toBe(3);
    const leftIndependent = await allRows(independent, 'left');
    expect(leftIndependent.map((row) => row.counterpart)).toEqual([0, 0, 1, 1, 2]);
  });

  it('統合後のコミットのメタデータと、削除ルール適用後の親との差分を予測する', async () => {
    const [root, child] = c as [string, string];
    const recipe = {
      ...fixture.workspace.store.current.recipe,
      squashes: [{ commit: child, into: root, metadataFrom: 'A' as const, message: null }],
      commitEdits: { [child]: { message: '予測メッセージ', authorName: 'Edited Author' } },
    };
    const info = await history.open({ source: 'plan', mode: 'aligned', recipe });
    expect(info.predictionError).toBeNull();
    expect(info.right.commitCount).toBe(2);
    const rows = await allRows(info, 'right');
    const result = rows.find((row) => row.origSha === child);
    expect(result).toMatchObject({
      subject: '予測メッセージ',
      authorName: 'Edited Author',
      badges: expect.arrayContaining(['squash', 'edited']),
    });
    expect(rows.find((row) => row.origSha === root)).toMatchObject({ sha: null, placeholder: 'squashed' });
    const detail = await history.commitDetail(info.viewId, 'right', result?.index ?? -1);
    expect(detail).toMatchObject({
      parents: [],
      message: '予測メッセージ',
      files: [expect.objectContaining({ path: 'app.txt', status: 'A', added: 1, deleted: 0 })],
    });
  });

  it('レシピにエラーがあれば予測せず、右側は未処理の空欄とする', async () => {
    const recipe = { ...fixture.workspace.store.current.recipe, selectedBranches: [] };
    const info = await history.open({ source: 'plan', mode: 'aligned', recipe });
    expect(info.predictionError).toContain('エラー');
    expect(info.left.rowCount).toBe(0);
  });

  it('予測のコミットと変更ファイルに置換を示し、元ファイルと置換後の差分を取得できる', async () => {
    const recipe = {
      ...fixture.workspace.store.current.recipe,
      replaceRules: [
        { ...replaceRule('skip', 'none', 'fileContent'), enabled: false },
        replaceRule('v3', 'masked', 'fileContent'),
        replaceRule('app.txt', 'clean.txt', 'filePath'),
        replaceRule('masked', 'redacted', 'fileContent'),
      ],
    };
    const info = await history.open({ source: 'plan', mode: 'aligned', recipe });
    const rows = await allRows(info, 'right');
    const row = rows.find((item) => item.origSha === c[3]);
    expect(row?.badges).toContain('replacement');
    expect(row?.replacementRuleNumbers).toEqual([2, 3, 4]);
    expect(rows.find((item) => item.origSha === c[2])?.badges).not.toContain('replacement');
    const detail = await history.commitDetail(info.viewId, 'right', row?.index ?? -1);
    const replacement = detail?.files.find((entry) => entry.path === 'clean.txt')?.replacement;
    expect(replacement).toMatchObject({
      oldPath: 'app.txt',
      path: 'clean.txt',
      pathRuleNumbers: [3],
      contentRuleNumbers: [2, 4],
    });
    expect(detail?.files.find((entry) => entry.path === 'bin.dat')?.replacement).toBeUndefined();
    const request = {
      viewId: info.viewId,
      before: { side: 'left', blob: replacement?.oldBlob ?? null, path: 'app.txt' },
      after: { side: 'right', blob: replacement?.newBlob ?? null, path: 'clean.txt' },
    } as const;
    const content = await history.fileContent(request);
    expect(content).toEqual({
      kind: 'text',
      before: { text: 'v3\n', encoding: 'utf8' },
      after: { text: 'redacted\n', encoding: 'utf8' },
    });
    await expect(
      history.fileContent({ ...request, rule: { target: 'fileContent', number: 4 } }),
    ).resolves.toMatchObject({
      before: { text: 'masked\n' },
      after: { text: 'redacted\n' },
    });
    await expect(history.fileContent({ ...request, rule: { target: 'filePath', number: 3 } })).resolves.toMatchObject({
      paths: { before: 'app.txt', after: 'clean.txt' },
    });
    expect(detail?.sourceFiles?.map((file) => file.path)).toEqual(['app.txt', 'bin.dat']);
    const paths = (await history.treeFiles(info.viewId, 'right', row?.index ?? -1)).map((file) => file.path);
    expect(paths.sort()).toEqual(['bin.dat', 'clean.txt']);
  });

  it('置換で空になったコミットも予測の行揃えで見つけられる', async () => {
    const recipe = {
      ...fixture.workspace.store.current.recipe,
      replaceRules: [replaceRule('v2', 'v1', 'fileContent')],
    };
    const info = await history.open({ source: 'plan', mode: 'aligned', recipe });
    const row = (await allRows(info, 'right')).find((item) => item.origSha === c[1]);
    expect(row).toMatchObject({ placeholder: 'dropped', badges: ['replacement', 'deletions', 'dropped'] });
    expect(
      await history.search({
        viewId: info.viewId,
        side: 'right',
        query: '文字列置換',
        regex: false,
        caseSensitive: false,
      }),
    ).toEqual([row?.index]);
    expect(await history.correspondence(info.viewId, row?.index ?? -1)).toMatchObject({
      replacements: [{ oldPath: 'app.txt', path: 'app.txt' }],
    });
  });

  it('予測の対応比較は、ルールの影響を受けたファイルを変更種別ごとの状態で返す', async () => {
    const recipe = {
      ...fixture.workspace.store.current.recipe,
      replaceRules: [replaceRule('v3', 'v9', 'fileContent'), replaceRule('bin.dat', 'bin.raw', 'filePath')],
    };
    const info = await history.open({ source: 'plan', mode: 'aligned', recipe });
    const row = (await allRows(info, 'right')).find((item) => item.origSha === c[3]);
    const correspondence = await history.correspondence(info.viewId, row?.index ?? -1);
    expect(correspondence).toMatchObject({ origSha: c[3], newSha: row?.sha, predicted: true, metadata: [] });
    expect(correspondence?.files).toEqual([
      { status: 'M', path: 'app.txt', oldPath: null, oldBlob: null, newBlob: null, added: null, deleted: null },
      { status: 'R', path: 'bin.dat', oldPath: null, oldBlob: null, newBlob: null, added: null, deleted: null },
    ]);
  });

  it('リプレイ前は未処理、完了後は予測グラフと同じ形になる', async () => {
    const predicted = await history.open({ source: 'plan', mode: 'aligned' });
    const before = await history.open({ source: 'replay', mode: 'aligned' });
    expect((await allRows(before, 'right')).every((row) => row.placeholder === 'pending')).toBe(true);

    await fixture.service.start();
    await fixture.service.finalize();
    const output = await history.open({ source: 'output', mode: 'aligned' });
    const outputRight = await allRows(output, 'right');
    expect(shape(outputRight)).toEqual(shape(await allRows(predicted, 'right')));
    expect(outputRight[1]?.sha).toBe(await fixture.out(['rev-parse', 'main']));
  });

  it('詳細・2コミット比較・対応比較・差分を返す（完了後も元側はミラーから読める）', async () => {
    await fixture.service.start();
    await fixture.service.finalize();
    const info = await history.open({ source: 'output', mode: 'aligned' });

    const detail = await history.commitDetail(info.viewId, 'left', 3);
    expect(detail).toMatchObject({ sha: c[1], author: { name: 'Test Author' }, message: 'add key\n' });
    expect(detail?.files.map((file) => [file.status, file.path, file.added, file.deleted])).toEqual([
      ['M', 'app.txt', 1, 1],
      ['A', SECRET, 1, 0],
    ]);
    expect(await history.commitDetail(info.viewId, 'right', 2)).toBeNull();
    expect((await history.compareRows(info.viewId, 'left', 4, 1)).map((file) => file.path)).toEqual([
      'app.txt',
      'bin.dat',
      SECRET,
    ]);

    const correspondence = await history.correspondence(info.viewId, 3);
    expect(correspondence?.metadata).toEqual([]);
    expect(correspondence?.files).toEqual([expect.objectContaining({ status: 'D', path: SECRET, newBlob: null })]);
    expect(await history.correspondence(info.viewId, 2)).toMatchObject({ newSha: null });

    const appChange = detail?.files[0];
    const diff = await history.fileDiff({
      viewId: info.viewId,
      before: { side: 'left', blob: appChange?.oldBlob ?? null, path: 'app.txt' },
      after: { side: 'left', blob: appChange?.newBlob ?? null, path: 'app.txt' },
    });
    expect(diff.kind === 'text' && diff.patch).toContain('-v1\n+v2');
    const binary = (await history.commitDetail(info.viewId, 'left', 1))?.files.find((file) => file.path === 'bin.dat');
    expect(
      await history.fileDiff({
        viewId: info.viewId,
        before: { side: 'left', blob: null, path: 'bin.dat' },
        after: { side: 'left', blob: binary?.newBlob ?? null, path: 'bin.dat' },
      }),
    ).toMatchObject({ kind: 'binary', oldSize: null, newSize: 3 });
    expect(history.repositoryFor(info.viewId, { side: 'right', blob: null, path: 'x' })).toBe(
      fixture.workspace.layout.outputRepo,
    );
  });

  it('検索: メッセージ・SHA 前方一致・参照名・正規表現', async () => {
    const info = await history.open({ source: 'plan', mode: 'aligned' });
    const search = (query: string, regex = false, caseSensitive = false) =>
      history.search({ viewId: info.viewId, side: 'left', query, regex, caseSensitive });
    expect(await search('KEY')).toEqual([2, 3]);
    expect(await search('KEY', false, true)).toEqual([]);
    expect(await search((c[0] as string).slice(0, 7))).toEqual([4]);
    expect(await search('v1')).toEqual([1]);
    expect(await search('^(init|third)$', true)).toEqual([]);
    expect(await search('^(init|third)', true)).toEqual([1, 4]);
    expect(await search('')).toEqual([]);
  });

  it('SHA 指定: 詳細・同一リポジトリ内とリポジトリをまたぐ差分・パスの絞り込み', async () => {
    await fixture.service.start();
    await fixture.service.finalize();
    const outputMain = await fixture.out(['rev-parse', 'main']);
    const source = (sha: string) => ({ side: 'source' as const, sha });

    const tagged = await history.commitBySha(source(c[3] as string));
    expect(tagged).toMatchObject({ message: 'third\n', refs: [TAG_V1] });
    expect((await history.commitBySha({ side: 'output', sha: outputMain })).refs).toContain(MAIN_REF);

    const within = await history.diffBySha(source(c[0] as string), source(c[1] as string), null);
    expect(within.files.map((file) => [file.status, file.path])).toEqual([
      ['M', 'app.txt'],
      ['A', SECRET],
    ]);
    expect(within).toMatchObject({ total: 2, truncated: false });

    const across = await history.diffBySha(source(c[1] as string), { side: 'output', sha: outputMain }, SECRET);
    expect(across.files).toEqual([expect.objectContaining({ status: 'D', path: SECRET })]);
    expect(across.files[0]?.diff.kind).toBe('text');

    await expect(history.commitBySha(source('f'.repeat(40)))).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      history.diffBySha(source(c[0] as string), { side: 'output', sha: c[1] as string }, null),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('行の範囲は先頭と件数で切り出し、開いたビューは新しい 8 件だけを残す', async () => {
    const first = await history.open({ source: 'plan', mode: 'aligned' });
    const rows = (start: number, count: number, viewId = first.viewId) =>
      history.rows({ viewId, side: 'left', start, count });
    expect((await rows(1, 1)).map((row) => row.index)).toEqual([1]);
    expect((await rows(-3, 2)).map((row) => row.index)).toEqual([0, 1]);
    const later = [];
    for (let n = 0; n < 7; n++) later.push(await history.open({ source: 'plan', mode: 'aligned' }));
    expect(await rows(0, 1)).toHaveLength(1);
    later.push(await history.open({ source: 'plan', mode: 'aligned' }));
    await expect(rows(0, 1)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    for (const view of later) expect(await rows(0, 1, view.viewId)).toHaveLength(1);
  });

  it('古いビュー ID は NOT_FOUND', async () => {
    await expect(history.rows({ viewId: 999, side: 'left', start: 0, count: 1 })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
});
