import type { GitRawDate, Sha } from './common';

/** 文字列置換ルール（docs/specs/rewrite-rules-and-plan.md 2.2、docs/domain.md 3.1.1）。 */
export interface ReplaceRule {
  id: string;
  enabled: boolean;
  pattern: string;
  replacement: string;
  isRegex: boolean;
  caseSensitive: boolean;
  targets: {
    fileContent: boolean;
    filePath: boolean;
    commitMessage: boolean;
    /** Author / Committer および注釈付きタグのタガーの氏名・メール。 */
    authorCommitter: boolean;
  };
  /** 本文置換を限定する glob。パス置換後のパスで照合する。 */
  fileGlobFilter?: string;
}

/** ファイル完全削除ルール。元のパスに対して照合する。 */
export interface DeleteRule {
  id: string;
  enabled: boolean;
  kind: 'path' | 'glob';
  pattern: string;
}

/** 連続2コミット統合（B を直前の親 A へ統合）。 */
export interface SquashDirective {
  /** 統合される側 B。 */
  commit: Sha;
  /** 統合先 A（B の唯一の親）。 */
  into: Sha;
  /** Author / Committer / 日時の引き継ぎ元（既定 'B'）。 */
  metadataFrom: 'A' | 'B';
  /** 統合後メッセージ。null は既定（A と B のメッセージを空行区切りで連結）。 */
  message: string | null;
}

/** 個別コミットメタデータ編集。未指定項目は元値（ルール適用後）を保持する。 */
export interface CommitMetadataOverride {
  authorName?: string;
  authorEmail?: string;
  authorDate?: GitRawDate;
  committerName?: string;
  committerEmail?: string;
  committerDate?: GitRawDate;
  message?: string;
}

export type EmptyCommitPolicy = 'drop' | 'keep';

/** 編集レシピ（docs/domain.md 用語集 RewriteRecipe）。 */
export interface RewriteRecipe {
  /** 保存のたびに +1。リプレイ開始時に ReplayProgress.recipeRevision へ固定する。 */
  revision: number;
  selectedBranches: string[];
  replaceRules: ReplaceRule[];
  deleteRules: DeleteRule[];
  emptyCommitPolicy: EmptyCommitPolicy;
  binaryExtensionDenylist: string[];
  squashes: SquashDirective[];
  /** 元コミットSHA → 上書き値。 */
  commitEdits: Record<Sha, CommitMetadataOverride>;
  applyMessageRulesToTagMessage: boolean;
  /** メッセージ中の旧コミットハッシュを新SHAへ書き換える（既定 true、docs/domain.md 2.2.2）。 */
  rewriteCommitHashesInMessages: boolean;
}
