import { describe, expect, it } from 'vitest';
import { buildGitEnv } from '../../../../src/main/infra/git-env';

describe('git 実行環境変数（docs/architecture.md 第7節）', () => {
  it('ハング防止・書き込み防止・置換参照無効化・LFS ダウンロード抑止の変数を付与する', () => {
    expect(buildGitEnv({ PATH: '/bin' })).toEqual({
      PATH: '/bin',
      GIT_TERMINAL_PROMPT: '0',
      GIT_OPTIONAL_LOCKS: '0',
      GIT_NO_REPLACE_OBJECTS: '1',
      GIT_LFS_SKIP_SMUDGE: '1',
      LC_ALL: 'C',
    });
  });

  it('ベース環境の同名変数を上書きする', () => {
    expect(buildGitEnv({ GIT_TERMINAL_PROMPT: '1', LC_ALL: 'ja_JP.UTF-8' })).toMatchObject({
      GIT_TERMINAL_PROMPT: '0',
      LC_ALL: 'C',
    });
  });
});
