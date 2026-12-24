import { describe, expect, it } from 'vitest';
import {
  compareSemVer,
  evaluateGitProbe,
  formatSemVer,
  isSupportedGitVersion,
  MIN_GIT_VERSION,
  parseGitVersion,
} from '../../../../src/main/domain/git-version';

const WIN_GIT_VERSION_RAW = 'git version 2.50.1.windows.1';

describe('parseGitVersion', () => {
  it.each([
    {
      label: 'Git for Windows の表記からバージョンを取り出す',
      input: `${WIN_GIT_VERSION_RAW}\n`,
      expected: { major: 2, minor: 50, patch: 1 },
    },
    {
      label: 'Apple Git の付記を無視する',
      input: 'git version 2.39.5 (Apple Git-154)',
      expected: { major: 2, minor: 39, patch: 5 },
    },
    {
      label: 'patch が省略された表記は 0 とみなす',
      input: 'git version 2.38',
      expected: { major: 2, minor: 38, patch: 0 },
    },
    {
      label: '複数桁の各番号を読む',
      input: 'git version 10.123.45',
      expected: { major: 10, minor: 123, patch: 45 },
    },
    {
      label: '先頭が git version でなければ解析しない',
      input: 'my git version 2.45.2',
      expected: null,
    },
    {
      label: '前後の空白・改行を許容する',
      input: '  git version 2.45.2\r\n',
      expected: { major: 2, minor: 45, patch: 2 },
    },
  ])('$label', ({ input, expected }) => {
    expect(parseGitVersion(input)).toEqual(expected);
  });

  it.each(['', 'v22.23.4', 'git version', 'git version abc', 'hello 2.40.0'])(
    '解析できない出力 %j は null を返す',
    (input) => {
      expect(parseGitVersion(input)).toBeNull();
    },
  );
});

describe('compareSemVer / isSupportedGitVersion', () => {
  it('必須バージョンは 2.38.0（docs/architecture.md 第7節）', () => {
    expect(MIN_GIT_VERSION).toEqual({ major: 2, minor: 38, patch: 0 });
    expect(formatSemVer(MIN_GIT_VERSION)).toBe('2.38.0');
  });

  it('major → minor → patch の順で比較する', () => {
    expect(compareSemVer({ major: 2, minor: 38, patch: 0 }, { major: 2, minor: 38, patch: 0 })).toBe(0);
    expect(compareSemVer({ major: 2, minor: 37, patch: 9 }, { major: 2, minor: 38, patch: 0 })).toBeLessThan(0);
    expect(compareSemVer({ major: 3, minor: 0, patch: 0 }, { major: 2, minor: 99, patch: 99 })).toBeGreaterThan(0);
    expect(compareSemVer({ major: 2, minor: 38, patch: 1 }, { major: 2, minor: 38, patch: 0 })).toBeGreaterThan(0);
  });

  it.each([
    [{ major: 2, minor: 38, patch: 0 }, true],
    [{ major: 2, minor: 50, patch: 1 }, true],
    [{ major: 3, minor: 0, patch: 0 }, true],
    [{ major: 2, minor: 37, patch: 9 }, false],
    [{ major: 1, minor: 99, patch: 0 }, false],
  ])('%j の対応可否は %s', (version, expected) => {
    expect(isSupportedGitVersion(version)).toBe(expected);
  });
});

describe('evaluateGitProbe', () => {
  it.each([
    {
      label: '対応バージョンなら ok',
      stdout: `${WIN_GIT_VERSION_RAW}\n`,
      expected: {
        status: 'ok' as const,
        version: { major: 2, minor: 50, patch: 1 },
        raw: WIN_GIT_VERSION_RAW,
        required: MIN_GIT_VERSION,
      },
    },
    {
      label: '2.38 未満なら unsupported（検出バージョンと必要バージョンを含む）',
      stdout: 'git version 2.37.1',
      expected: {
        status: 'unsupported' as const,
        version: { major: 2, minor: 37, patch: 1 },
        raw: 'git version 2.37.1',
        required: MIN_GIT_VERSION,
      },
    },
  ])('$label', ({ stdout, expected }) => {
    expect(evaluateGitProbe({ kind: 'output', stdout })).toEqual(expected);
  });

  it('git が見つからなければ not_found', () => {
    expect(evaluateGitProbe({ kind: 'not_found' })).toEqual({ status: 'not_found', required: MIN_GIT_VERSION });
  });

  it('実行失敗は error（理由を含む）', () => {
    expect(evaluateGitProbe({ kind: 'failed', message: 'exit code 128: fatal' })).toEqual({
      status: 'error',
      message: 'exit code 128: fatal',
      required: MIN_GIT_VERSION,
    });
  });

  it('出力を解析できなければ error', () => {
    const result = evaluateGitProbe({ kind: 'output', stdout: 'v22.23.4' });
    expect(result.status).toBe('error');
    expect(result).toMatchObject({ message: expect.stringContaining('v22.23.4') });
  });
});
