import { join, resolve } from 'node:path';
import type { CommitMapRecord, VerificationTask } from '@shared/types';
import { describe, expect, it } from 'vitest';
import { findFirstChangedCommits, summarizeCompletion } from '../../../../src/main/domain/completion-summary';
import { compileReplaceRules, rulesForTarget } from '../../../../src/main/domain/replace';
import { parseTag, rewriteTagObject, stripTagSignature } from '../../../../src/main/domain/tag-rewrite';
import {
  buildVerificationEnv,
  collisionCandidatePath,
  defaultShell,
  hasConflictMarkers,
  isCollisionCandidate,
  resolveTaskCommand,
} from '../../../../src/main/domain/verification-run';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const TAGGER = 'tagger Alice <alice@acme.test> 1700000000 +0900';

/** テスト用のタグオブジェクト。 */
function tagObject(message: string, extraHeaders = ''): Buffer {
  return Buffer.from(`object ${A}\ntype commit\ntag v1\n${TAGGER}\n${extraHeaders}\n${message}`);
}

describe('注釈付きタグの書き換え（docs/domain.md 2.4）', () => {
  const rules = compileReplaceRules([
    {
      id: 'r',
      enabled: true,
      pattern: 'acme',
      replacement: 'nova',
      isRegex: false,
      caseSensitive: true,
      targets: { fileContent: false, filePath: false, commitMessage: true, authorCommitter: true },
    },
  ]).compiled;

  it('指す先を替え、タガーとメッセージへルールを適用し、署名を取り除く', () => {
    const signed = tagObject('acme release\n-----BEGIN PGP SIGNATURE-----\nsig\n-----END PGP SIGNATURE-----\n');
    const result = rewriteTagObject(signed, {
      target: B,
      messageRules: rulesForTarget(rules, 'commitMessage'),
      personRules: rulesForTarget(rules, 'authorCommitter'),
      lookupHash: null,
    });
    expect(result.content.toString()).toBe(
      `object ${B}\ntype commit\ntag v1\ntagger Alice <alice@nova.test> 1700000000 +0900\n\nnova release\n`,
    );
  });

  it('ルールに該当しないタガー行と gpgsig 以外のヘッダはバイト列のまま保ち、旧ハッシュを書き換える', () => {
    const original = Buffer.from(
      `object ${A}\ntype tag\ntag outer\ntagger Bob  <b@x> 1 +0000\ngpgsig x\n y\n\nsee ${A.slice(0, 7)}\n`,
    );
    const result = rewriteTagObject(original, {
      target: B,
      messageRules: [],
      personRules: rulesForTarget(rules, 'authorCommitter'),
      lookupHash: () => ({ kind: 'resolved', sha: B }),
    });
    expect(result.content.toString()).toBe(
      `object ${B}\ntype tag\ntag outer\ntagger Bob  <b@x> 1 +0000\n\nsee ${B.slice(0, 7)}\n`,
    );
    expect(parseTag(original)).toMatchObject({ object: A, type: 'tag' });
  });

  it('解決できない旧ハッシュを返し、不正な object ヘッダは例外とする', () => {
    const result = rewriteTagObject(tagObject(`ref ${A.slice(0, 8)}\n`), {
      target: B,
      messageRules: [],
      personRules: [],
      lookupHash: () => ({ kind: 'unresolved', reason: 'not_found' }),
    });
    expect(result.unresolved).toEqual([{ token: A.slice(0, 8), reason: 'not_found' }]);
    expect(() => parseTag(Buffer.from('object xyz\ntype commit'))).toThrow('object');
  });

  it.each([
    ['署名なし', 'msg\n', 'msg\n'],
    ['先頭が署名', '-----BEGIN SSH SIGNATURE-----\nx\n', ''],
    ['行の途中は署名とみなさない', 'a -----BEGIN PGP SIGNATURE-----\n', 'a -----BEGIN PGP SIGNATURE-----\n'],
  ])('署名の除去: %s', (_name, message, expected) => {
    expect(stripTagSignature(Buffer.from(message)).toString()).toBe(expected);
  });
});

describe('検証タスクの実行補助（docs/specs/verification-tasks.md 3.1・docs/domain.md 第5節）', () => {
  const scriptDir = resolve('/ws', 'script');
  const task = (command: string, sourceType: VerificationTask['sourceType'] = 'external_script'): VerificationTask => ({
    id: 't',
    name: 't',
    enabled: true,
    sourceType,
    command,
    workingSubDir: '.',
    env: {},
    timeoutSec: 300,
  });

  it('HISTFORGE_* 環境変数を組み立てる', () => {
    expect(
      buildVerificationEnv({
        workspaceDir: '/ws',
        workRepoDir: '/ws/repo',
        scriptDir,
        origSha: A,
        newSha: null,
        origCommitDate: '1700000000 +0900',
        origAuthorName: 'Alice',
        origAuthorEmail: 'a@x',
        replayIndex: 3,
        replayTotal: 10,
      }),
    ).toMatchObject({ HISTFORGE_NEW_COMMIT_SHA: '', HISTFORGE_REPLAY_INDEX: '3', HISTFORGE_REPLAY_TOTAL: '10' });
  });

  it('外部スクリプトの相対パスを script ディレクトリ基準で解決し、空白を含むパスは引用符で囲む', () => {
    expect(resolveTaskCommand(task('check.sh --fast'), scriptDir)).toEqual({
      command: `${join(scriptDir, 'check.sh')} --fast`,
      scriptPath: join(scriptDir, 'check.sh'),
    });
    expect(resolveTaskCommand(task('"my check.sh" a'), scriptDir).command).toBe(
      `"${join(scriptDir, 'my check.sh')}" a`,
    );
    const absolute = join(process.cwd(), 'x.sh');
    expect(resolveTaskCommand(task(absolute), scriptDir)).toEqual({ command: absolute, scriptPath: absolute });
    expect(resolveTaskCommand(task('npm test', 'in_repo'), scriptDir)).toEqual({
      command: 'npm test',
      scriptPath: null,
    });
  });

  it('OS 既定のシェル・コンフリクトマーカー・衝突候補ファイル名を判定する', () => {
    expect([defaultShell('win32'), defaultShell('linux')]).toEqual(['cmd', 'sh']);
    expect(hasConflictMarkers(Buffer.from('a\n<<<<<<< ours\nb\n'))).toBe(true);
    expect(hasConflictMarkers(Buffer.from('>>>>>>> theirs\n'))).toBe(true);
    expect(hasConflictMarkers(Buffer.from('a <<<<<<< b\n'))).toBe(false);
    expect(collisionCandidatePath('dir/a.txt', 2)).toBe('dir/a.txt.histforge-conflict-2');
    expect(isCollisionCandidate('dir/a.txt.histforge-conflict-2')).toBe(true);
    expect(isCollisionCandidate('dir/a.txt.histforge-conflict-x')).toBe(false);
    expect(isCollisionCandidate('dir/a.txt')).toBe(false);
  });
});

describe('完了サマリ', () => {
  /** テスト用の確定記録。 */
  const record = (
    origSha: string,
    outcome: CommitMapRecord['outcome'],
    extra: Partial<CommitMapRecord> = {},
  ): CommitMapRecord => ({
    v: 1,
    seq: 1,
    replayIndex: 1,
    origSha,
    newSha: origSha,
    newTreeSha: null,
    ruleTreeSha: A,
    newParents: [],
    outcome,
    changes: {
      deletions: false,
      paths: false,
      content: false,
      metadata: false,
      parents: false,
      degenerateParentsTrimmed: false,
    },
    manuallyModified: false,
    conflictResolved: false,
    verification: 'not_target',
    verifyAttempts: 0,
    recipeRevision: 1,
    at: '2026-01-01T00:00:00.000Z',
    ...extra,
  });

  it('最初に変更されたコミットを求め、確定記録を集計する', () => {
    const records = [
      record('1', 'reused', { verifyAttempts: 1, verification: 'passed' }),
      record('2', 'rewritten', { manuallyModified: true, verifyAttempts: 2, verification: 'passed' }),
      record('3', 'dropped_empty'),
      record('4', 'rewritten', {
        changes: {
          deletions: false,
          paths: false,
          content: false,
          metadata: false,
          parents: true,
          degenerateParentsTrimmed: true,
        },
        verification: 'skipped_by_user',
      }),
      record('5', 'squashed_into_next'),
      record('6', 'squash_result'),
    ];
    const parents: Record<string, string[]> = {
      '1': [],
      '2': ['1'],
      '3': ['1'],
      '4': ['2', '3'],
      '5': ['1'],
      '6': ['5'],
    };
    const first = findFirstChangedCommits(records, (sha) => parents[sha] ?? []);
    expect(first).toEqual(['2', '3', '5']);
    expect(
      summarizeCompletion(records, {
        refMap: [],
        tagsRetargeted: 1,
        firstChangedCommits: first,
        purgeVerified: true,
        remoteVerifiedEmpty: true,
      }),
    ).toMatchObject({
      commitsBefore: 6,
      commitsAfter: 4,
      dropped: 1,
      squashed: 1,
      manuallyModified: 1,
      mergesBecameNonMerge: 1,
      verifyRuns: 3,
      verifySkipped: 1,
    });
  });
});
