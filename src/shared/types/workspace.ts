import type { IsoDateTime } from './common';
import type { CommitMetadataOverride } from './recipe';
import type { SessionFile, SessionState } from './session';

/** 最近のワークスペース（認証情報・編集レシピは保持しない、docs/architecture.md 3.2）。 */
export interface RecentWorkspace {
  /** ワークスペースの絶対パス。 */
  path: string;
  state: SessionState;
  progress: { confirmed: number; total: number } | null;
  openedAt: IsoDateTime;
}

/** 出力リポジトリ作業ツリーの変更（`git status --porcelain` の1件）。 */
export interface WorktreeChange {
  /** インデックス側・作業ツリー側の状態（例: ` M`, `??`, `UU`）。 */
  status: string;
  path: string;
}

/** 画面に表示するワークスペースの絶対パス。 */
export interface WorkspacePaths {
  root: string;
  outputRepo: string;
  scriptDir: string;
  sourceMirror: string;
}

/** 開いているワークスペースの表示用情報。 */
export interface SessionView {
  session: SessionFile;
  paths: WorkspacePaths;
  /** 取り込み時の通知（ローカルの入力元に未コミットの変更があった等）。 */
  notices: { dirtySource?: boolean };
}

/** ワークスペース作成の要求。 */
export interface CreateWorkspaceRequest {
  sourceUri: string;
  parentDir: string;
  workspaceName: string;
  repoDirName?: string;
  /** 初期レシピで書き換え対象にするブランチ（省略時はすべて）。 */
  branches?: string[];
}

/** レシピの検証エラー（画面表示用）。 */
export interface RecipeIssue {
  code: string;
  message: string;
  /** 対象（ブランチ名・ルール ID・コミット SHA）。 */
  target?: string;
}

/** やり直しの要求（docs/specs/replay-and-intervention.md 3.1）。 */
export interface RetryRequest {
  /** 取り込むファイル（Git 内部パス）。null はすべての変更。 */
  files: string[] | null;
  edit: CommitMetadataOverride | null;
}

/** 外部ツールで開く対象。 */
export type OpenTarget = 'workspace' | 'outputRepo' | 'scriptDir';

/** 開き方（外部エディタ・ファイラー・ターミナル）。 */
export type OpenTool = 'editor' | 'folder' | 'terminal';
