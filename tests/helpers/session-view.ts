import type { RewriteRecipe, SessionFile, SessionState, SessionView } from '@shared/types';
import { SESSION_SCHEMA_VERSION } from '@shared/types';
import { createDefaultRecipe, createDefaultVerificationConfig } from '../../src/main/domain/session-defaults';

const AT = '2026-01-01T00:00:00.000Z';

/** sessionView の上書き項目。 */
export interface SessionViewOptions {
  state?: SessionState;
  recipe?: Partial<RewriteRecipe>;
  session?: Partial<SessionFile>;
}

/**
 * 画面テスト用の SessionView を作る。
 * @param options 上書き項目
 * @returns SessionView
 */
export function sessionView(options: SessionViewOptions = {}): SessionView {
  const session: SessionFile = {
    schemaVersion: SESSION_SCHEMA_VERSION,
    appVersion: '0.1.0',
    sessionId: 'session-1',
    createdAt: AT,
    updatedAt: AT,
    state: options.state ?? 'PLANNING',
    stateChangedAt: AT,
    source: {
      uri: 'https://example.com/repo.git',
      uriKind: 'https',
      objectFormat: 'sha1',
      defaultBranch: 'main',
      importedAt: AT,
      gitVersion: '2.50.1',
      refsSnapshot: { heads: { main: 'a'.repeat(40), develop: 'b'.repeat(40) }, tags: [] },
    },
    workspace: { repoDirName: 'repo' },
    recipe: { ...createDefaultRecipe(['main']), ...options.recipe },
    verification: createDefaultVerificationConfig(),
    replay: null,
    result: null,
    lastError: null,
    ...options.session,
  };
  return {
    session,
    paths: { root: '/ws', outputRepo: '/ws/repo', scriptDir: '/ws/script', sourceMirror: '/ws/.source-mirror' },
    notices: {},
  };
}
