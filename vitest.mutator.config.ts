import { defineConfig } from 'vitest/config';
import baseConfig from './vitest.config';

// @mizchi/mutator 専用の Vitest 設定。
// 通常のテスト設定（vitest.config.ts）をそのまま引き継ぎ、ミューテーション計測と並列実行の負荷、
// および Windows Sandbox 内の遅さでテストがタイムアウトしないよう、タイムアウトだけを延ばす。
// カバレッジ閾値・対象テストは変更しない。
//
// test.projects を使う場合、各プロジェクトの testTimeout / hookTimeout は最上位の値より優先される。
// mergeConfig は配列を連結するため、projects の上書きには使えない。各プロジェクトに直接設定する。
// なお、テスト本体に個別指定したタイムアウト（it(..., 20_000) など）はここでは変わらない。
const MUTATOR_TIMEOUT_MS = 120_000;

const baseTest = baseConfig.test ?? {};
const projects = baseTest.projects?.map((project) =>
  typeof project === 'object' && project !== null && 'test' in project
    ? { ...project, test: { ...project.test, testTimeout: MUTATOR_TIMEOUT_MS, hookTimeout: MUTATOR_TIMEOUT_MS } }
    : project,
);

export default defineConfig({
  ...baseConfig,
  test: {
    ...baseTest,
    testTimeout: MUTATOR_TIMEOUT_MS,
    hookTimeout: MUTATOR_TIMEOUT_MS,
    ...(projects ? { projects } : {}),
  },
});
