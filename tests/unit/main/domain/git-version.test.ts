import { describe, expect, it } from 'vitest';
import {
  MIN_GIT_VERSION,
  compareSemVer,
  evaluateGitProbe,
  formatSemVer,
  isSupportedGitVersion,
  parseGitVersion,
} from '../../../../src/main/domain/git-version';

describe('parseGitVersion', () => {
  it('Git for Windows の表記からバージョンを取り出す', () => {
    expect(parseGitVersion('git version 2.50.1.windows.1\n')).toEqual({ major: 2, minor: 50, patch: 1 });
  });

  it('Apple Git の付記を無視する', () => {
    expect(parseGitVersion('git version 2.39.5 (Apple Git-154)')).toEqual({ major: 2, minor: 39, patch: 5 });
  });

  it('patch が省略された表記は 0 とみなす', () => {
    expect(parseGitVersion('git version 2.38')).toEqual({ major: 2, minor: 38, patch: 0 });
  });

  it('前後の空白・改行を許容する', () => {
    expect(parseGitVersion('  git version 2.45.2\r\n')).toEqual({ major: 2, minor: 45, patch: 2 });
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
  it('対応バージョンなら ok', () => {
    expect(evaluateGitProbe({ kind: 'output', stdout: 'git version 2.50.1.windows.1\n' })).toEqual({
      status: 'ok',
      version: { major: 2, minor: 50, patch: 1 },
      raw: 'git version 2.50.1.windows.1',
      required: MIN_GIT_VERSION,
    });
  });

  it('2.38 未満なら unsupported（検出バージョンと必要バージョンを含む）', () => {
    expect(evaluateGitProbe({ kind: 'output', stdout: 'git version 2.37.1' })).toEqual({
      status: 'unsupported',
      version: { major: 2, minor: 37, patch: 1 },
      raw: 'git version 2.37.1',
      required: MIN_GIT_VERSION,
    });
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
