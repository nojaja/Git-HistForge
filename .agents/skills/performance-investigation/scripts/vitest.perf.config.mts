import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// 諤ｧ閭ｽ險域ｸｬ蟆ら畑縺ｮ險ｭ螳壹る壼ｸｸ縺ｮ `npm test` / `npm run qa` 縺ｫ縺ｯ蜷ｫ縺ｾ繧後↑縺・・// 螳溯｡・ npx vitest run --config .agents/skills/performance-investigation/scripts/vitest.perf.config.mts
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

export default defineConfig({
  root: repoRoot,
  resolve: { alias: { '@shared': resolve(repoRoot, 'src/shared') } },
  test: {
    name: 'perf',
    environment: 'node',
    include: ['.agents/skills/performance-investigation/scripts/*.perf.ts'],
    fileParallelism: false,
    testTimeout: 3_600_000,
    hookTimeout: 600_000,
  },
});
