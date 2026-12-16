// @ts-check
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import pluginVue from 'eslint-plugin-vue';
import globals from 'globals';

export default tseslint.config(
  {
    ignores: [
      'node_modules/**',
      'out/**',
      'dist/**',
      'release/**',
      'coverage/**',
      'docs/reference/**',
      'docs/artifacts/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.strict,
  ...pluginVue.configs['flat/recommended'],
  {
    files: ['**/*.vue'],
    languageOptions: {
      parserOptions: { parser: tseslint.parser, extraFileExtensions: ['.vue'] },
    },
  },
  {
    files: ['src/renderer/**/*.{ts,vue}', 'tests/unit/renderer/**/*.ts'],
    languageOptions: { globals: { ...globals.browser } },
  },
  {
    files: ['src/main/**/*.ts', 'src/preload/**/*.ts', 'tests/**/*.ts', '*.config.{ts,mjs}'],
    languageOptions: { globals: { ...globals.node } },
  },
  {
    rules: {
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      // 子プロセスはシェル文字列ではなく引数配列で起動する（AGENTS.md / architecture.md）
      'no-restricted-imports': [
        'error',
        {
          paths: [
            { name: 'isomorphic-git', message: 'git CLI を使用すること（ADR 0001）' },
            { name: 'nodegit', message: 'git CLI を使用すること（ADR 0001）' },
            { name: 'simple-git', message: 'git CLI を child_process.spawn で直接使用すること（ADR 0001）' },
          ],
        },
      ],
    },
  },
);
