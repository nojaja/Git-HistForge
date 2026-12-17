import { defineConfig, mergeConfig } from 'vitest/config';
import baseConfig from './vitest.config';

// @mizchi/mutator 専用の Vitest 設定。
// 通常のテスト設定（vitest.config.ts）をそのまま引き継ぎ、ミューテーション計測と並列実行の負荷で
// 長時間シミュレーション系テストが 30 秒を超えないよう、タイムアウトだけを延長する。
// カバレッジ閾値・対象テストは変更しない。
export default mergeConfig(
  baseConfig,
  defineConfig({
    test: {
      testTimeout: 120000,
    },
  }),
);
