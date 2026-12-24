import type { ChangedFile, FileChangeEntry, FileReplacement } from '@shared/types';
import { describe, expect, it } from 'vitest';
import {
  diffPredictedTrees,
  markFileReplacements,
  removedFilesOf,
  replacementsOf,
} from '../../../../src/main/domain/predicted-diff';
import { MemoryRepo } from '../../../helpers/memory-repo';

/**
 * 文字列置換の前後を作る。
 * @param oldPath 元のパス
 * @param path 置換後のパス
 * @param oldBlob 元の blob
 * @param newBlob 置換後の blob
 * @returns 置換の前後
 */
function replacement(oldPath: string, path: string, oldBlob: string, newBlob: string): FileReplacement {
  return { oldPath, path, oldBlob, newBlob, pathRuleNumbers: [1], contentRuleNumbers: [2] };
}

/**
 * 変更ファイルの一覧の項目を作る。
 * @param path パス
 * @param newBlob 新しい blob
 * @returns 変更ファイル
 */
function entry(path: string, newBlob: string | null): FileChangeEntry {
  return { status: 'M', path, oldPath: null, oldBlob: 'o', newBlob, added: null, deleted: null };
}

/** 削除ルールの対象にするファイル。 */
const SECRET = 'secret.key';

describe('replacementsOf', () => {
  it('置換のあるファイルだけを、同じ前後の組は1つにまとめて返す', () => {
    const first = replacement('a.txt', 'b.txt', 'o1', 'n1');
    const files: ChangedFile[] = [
      { path: 'a.txt', kinds: ['content'], replacement: first },
      { path: 'plain.txt', kinds: ['content'] },
      { path: 'a.txt', kinds: ['renamed'], replacement: { ...first, pathRuleNumbers: [9] } },
      { path: 'c.txt', kinds: ['content'], replacement: replacement('a.txt', 'b.txt', 'o1', 'n2') },
    ];
    const result = replacementsOf(files);
    expect(result.map((r) => r.newBlob)).toEqual(['n1', 'n2']);
    expect(result[0]?.pathRuleNumbers).toEqual([9]);
  });

  it.each<[string, FileReplacement]>([
    ['元のパス', replacement('x.txt', 'b.txt', 'o1', 'n1')],
    ['置換後のパス', replacement('a.txt', 'x.txt', 'o1', 'n1')],
    ['元の blob', replacement('a.txt', 'b.txt', 'ox', 'n1')],
  ])('%s が違えば別の置換として残す', (_name, other) => {
    const files: ChangedFile[] = [
      { path: 'a.txt', kinds: ['content'], replacement: replacement('a.txt', 'b.txt', 'o1', 'n1') },
      { path: 'a.txt', kinds: ['content'], replacement: other },
    ];
    expect(replacementsOf(files)).toHaveLength(2);
  });
});

describe('markFileReplacements', () => {
  it('置換後のパスと blob が一致するファイルに置換を付け、付かなかった置換を返す', () => {
    const hit = replacement('old.txt', 'new.txt', 'o1', 'n1');
    const miss = replacement('other.txt', 'other.txt', 'o2', 'n2');
    const files = [entry('new.txt', 'n1'), entry('new.txt', 'nX'), entry('other.txt', 'nY')];
    expect(markFileReplacements(files, [hit, miss])).toEqual([miss]);
    expect(files.map((file) => file.replacement)).toEqual([hit, undefined, undefined]);
  });

  it('元の履歴では元のパスと blob で照合する', () => {
    const hit = replacement('old.txt', 'new.txt', 'o1', 'n1');
    const files = [entry('old.txt', 'o1'), entry('new.txt', 'n1')];
    expect(markFileReplacements(files, [hit], true)).toEqual([]);
    expect(files.map((file) => file.replacement)).toEqual([hit, undefined]);
  });
});

describe('removedFilesOf', () => {
  it('削除ルールの対象だけを D の項目にする（サブモジュールは blob なし）', () => {
    const removed = removedFilesOf([
      { path: SECRET, kinds: ['deleted'], deletedBlob: 'b1' },
      { path: 'sub', kinds: ['deleted'], deletedBlob: null },
      { path: 'kept.txt', kinds: ['content'] },
    ]);
    expect([...removed.keys()]).toEqual([SECRET, 'sub']);
    expect(removed.get(SECRET)).toStrictEqual({
      status: 'D',
      path: SECRET,
      oldPath: null,
      oldBlob: 'b1',
      newBlob: null,
      added: null,
      deleted: null,
      recipeDeletion: true,
    });
    expect(removed.get('sub')?.oldBlob).toBeNull();
  });
});

describe('diffPredictedTrees', () => {
  it('テキストは追加・削除行数を数え、バイナリは数えない', async () => {
    const repo = new MemoryRepo();
    const before = repo.tree({
      'edit.txt': 'a\nb\nc\n',
      'gone.txt': 'x\ny\n',
      'bin.dat': Buffer.from([0, 1, 2]),
      'same.txt': 's\n',
    });
    const after = repo.tree({
      'edit.txt': 'a\nB\nc\nd\n',
      'new.txt': '1\n2\n3\n',
      'bin.dat': Buffer.from([0, 1, 3]),
      'same.txt': 's\n',
    });
    const entries = await diffPredictedTrees(repo, before, after);
    const counts = Object.fromEntries(entries.map((e) => [e.path, [e.status, e.added, e.deleted]]));
    expect(counts).toEqual({
      'bin.dat': ['M', null, null],
      'edit.txt': ['M', 2, 1],
      'gone.txt': ['D', 0, 2],
      'new.txt': ['A', 3, 0],
    });
  });

  it('blob を読めなければ行数は数えない', async () => {
    const repo = new MemoryRepo();
    const before = repo.tree({ 'a.txt': 'a\n' });
    const after = repo.tree({ 'a.txt': { mode: '100644', sha: 'e'.repeat(40) } });
    const [only] = await diffPredictedTrees(repo, before, after);
    expect(only).toMatchObject({ path: 'a.txt', added: null, deleted: null });
  });
});
