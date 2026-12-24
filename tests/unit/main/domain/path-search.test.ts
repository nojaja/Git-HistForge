import { describe, expect, it } from 'vitest';
import {
  createPathQueryMatcher,
  PathQueryError,
  parseNameOnlyOutput,
  searchPaths,
} from '../../../../src/main/domain/path-search';

const APP = 'src/app.ts';
const UTIL = 'src/lib/util.ts';
const PATHS = ['README.md', 'config/Secret.key', APP, UTIL, '.env'];

describe('履歴内パスの検索', () => {
  it.each<[string, string, string[]]>([
    ['空の検索語はすべて', '  ', PATHS],
    ['部分一致は大文字小文字を区別しない', 'secret', ['config/Secret.key']],
    ['glob の * は / をまたがない', 'src/*.ts', [APP]],
    ['glob の ** は階層をまたぐ', '**/*.ts', [APP, UTIL]],
    ['glob の文字クラスと拡張子の選択肢を組み合わせる', '**/[au]*.{ts,key}', [APP, UTIL]],
    ['glob はドットファイルも対象', '*', ['README.md', '.env']],
  ])('%s', (_name, query, expected) => {
    expect(PATHS.filter(createPathQueryMatcher(query))).toEqual(expected);
  });

  it('不正な glob は INVALID_QUERY のエラーにする', () => {
    expect(() => createPathQueryMatcher('/root/*')).toThrow(PathQueryError);
    expect(() => createPathQueryMatcher('/root/*')).toThrow(
      expect.objectContaining({ code: 'INVALID_QUERY', name: 'PathQueryError' }),
    );
  });

  it('完全一致の検索ではパスの glob 記号と大小文字をそのまま扱う', () => {
    const query = 'config/[local].txt';
    const paths = ['config/l.txt', 'config/[LOCAL].txt', query];
    expect(searchPaths(paths, { query, mode: 'exact', limit: 10 }).paths).toEqual([query]);
  });

  it.each<[number, string[], boolean]>([
    [10, [APP, UTIL], false],
    [2, [APP, UTIL], false],
    [1, [APP], true],
  ])('上限 %s 件で切り詰め、総数を返す', (limit, paths, truncated) => {
    expect(searchPaths(PATHS, { query: 'src/', limit })).toEqual({ paths, total: 2, truncated });
  });

  it('git log --name-only -z の出力を重複なしで整列したパスにする', () => {
    const output = 'b.txt\0a.txt\0\nb.txt\0\ndir/c d.txt\0\n\ne.txt\0f\ng.txt\0';
    expect(parseNameOnlyOutput(output)).toEqual(['a.txt', 'b.txt', 'dir/c d.txt', 'e.txt', 'f\ng.txt']);
  });
});
