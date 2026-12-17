import { defineConfig } from '@mizchi/mutator';

/**
 * `@mizchi/mutator` 設定テンプレート
 *
 * 変更差分に対して高速にミューテーションテストを実行し、
 * テストコードのアサーション品質（Killed / Survived）を検証する。
 */
export default defineConfig({
  include: ['src/**/*.{ts,tsx,js,jsx}'],
  exclude: ['src/**/*.d.ts', 'src/**/*.test.{ts,tsx}', 'src/**/*.spec.{ts,tsx}'],
  reporters: ['text', 'json'],
  // 標準品質ゲート: 100% 未満で失敗（low: 100, high: 100, break: 100）
  thresholds: {
    high: 100,
    low: 100,
    break: 100,
  },
  // 計測下で長時間テストがタイムアウトしないよう、タイムアウトを延ばした mutator 専用設定を使う
  vitestConfig: 'vitest.mutator.config.ts',
});
