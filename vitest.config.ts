import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';
import vue from '@vitejs/plugin-vue';

const alias = { '@shared': resolve(__dirname, 'src/shared') };

export default defineConfig({
  test: {
    coverage: {
      provider: 'v8',
      include: ['src/**/*.{ts,vue}'],
      exclude: ['src/**/*.d.ts', 'src/main/index.ts', 'src/preload/index.ts', 'src/renderer/main.ts'],
      thresholds: {
        lines: 50,
        functions: 50,
        branches: 50,
        statements: 50,
      },
    },
    projects: [
      {
        resolve: { alias },
        test: {
          name: 'unit',
          environment: 'node',
          include: ['tests/unit/**/*.test.ts'],
          exclude: ['docs/**', 'node_modules/**', 'out/**', 'release/**', 'tests/unit/renderer/**'],
        },
      },
      {
        resolve: { alias },
        plugins: [vue()],
        test: {
          name: 'renderer',
          environment: 'happy-dom',
          include: ['tests/unit/renderer/**/*.test.ts'],
          exclude: ['docs/**', 'node_modules/**', 'out/**', 'release/**'],
        },
      },
      {
        resolve: { alias },
        test: {
          name: 'integration',
          environment: 'node',
          include: ['tests/integration/**/*.test.ts'],
          exclude: ['docs/**', 'node_modules/**', 'out/**', 'release/**'],
          testTimeout: 30_000,
          hookTimeout: 30_000,
          // git・PowerShell・node を多数起動するため、全コアで同時に流すと CPU の奪い合いで制限時間を超える
          // unit・renderer と並列数を分けるため、それらの後のグループで実行する
          maxWorkers: '25%',
          sequence: { groupOrder: 1 },
        },
      },
    ],
  },
});
