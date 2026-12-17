/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: 'no-circular',
      severity: 'error',
      comment: '循環依存を禁止する',
      from: {},
      to: {
        circular: true,
      },
    },
    {
      name: 'shared-isolation',
      severity: 'error',
      comment: 'shared 層は main / preload / renderer に依存してはならない',
      from: { path: '^src/shared' },
      to: { path: '^src/(main|preload|renderer)' },
    },
    {
      name: 'renderer-isolation',
      severity: 'error',
      comment: 'renderer 層は main / preload に依存してはならない',
      from: { path: '^src/renderer' },
      to: { path: '^src/(main|preload)' },
    },
    {
      name: 'preload-isolation',
      severity: 'error',
      comment: 'preload 層は main / renderer に依存してはならない',
      from: { path: '^src/preload' },
      to: { path: '^src/(main|renderer)' },
    },
    {
      name: 'main-isolation',
      severity: 'error',
      comment: 'main 層は renderer / preload に依存してはならない',
      from: { path: '^src/main' },
      to: { path: '^src/(renderer|preload)' },
    },
    {
      name: 'domain-isolation',
      severity: 'error',
      comment: 'domain 層は infra / services / ipc に依存してはならない',
      from: { path: '^src/main/domain' },
      to: { path: '^src/main/(infra|services|ipc)' },
    },
    {
      name: 'infra-no-upper-layers',
      severity: 'error',
      comment: 'infra 層は services / ipc に依存してはならない',
      from: { path: '^src/main/infra' },
      to: { path: '^src/main/(services|ipc)' },
    },
    {
      name: 'services-no-ipc',
      severity: 'error',
      comment: 'services 層は ipc に依存してはならない',
      from: { path: '^src/main/services' },
      to: { path: '^src/main/ipc' },
    },
  ],
  options: {
    doNotFollow: {
      path: 'node_modules',
    },
    tsPreCompilationDeps: true,
    tsConfig: {
      fileName: 'tsconfig.json',
    },
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['import', 'require', 'node', 'default'],
      mainFields: ['main', 'types', 'typings'],
    },
  },
};
