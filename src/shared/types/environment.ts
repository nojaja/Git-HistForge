import type { SemVer } from './common';

/** git CLI の検出結果（docs/specs/workspace-and-session.md 3.1）。 */
export type GitEnvironment =
  | { status: 'ok'; version: SemVer; raw: string; required: SemVer }
  | { status: 'unsupported'; version: SemVer; raw: string; required: SemVer }
  | { status: 'not_found'; required: SemVer }
  | { status: 'error'; message: string; required: SemVer };
