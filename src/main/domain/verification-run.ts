import path from 'node:path';
import type { GitRawDate, Sha, ShellKind, VerificationTask } from '@shared/types';

/** パス衝突時に、2番目以降の候補を展開するファイル名の接尾辞。 */
export const COLLISION_SUFFIX = '.histforge-conflict-';

/** コンフリクトマーカー（行頭）。 */
const CONFLICT_MARKERS: readonly string[] = Object.freeze(['<<<<<<< ', '>>>>>>> ']);

/**
 * 1. 処理名: 検証用環境変数の入力
 * 2. 処理概要: HISTFORGE_* 環境変数（docs/domain.md 第5節）の値の元になる情報。
 * 3. 実装理由: 環境変数の組み立てを純粋関数にしてテストできるようにするため。
 */
export interface VerificationEnvInput {
  workspaceDir: string;
  workRepoDir: string;
  scriptDir: string;
  origSha: Sha;
  newSha: Sha | null;
  origCommitDate: GitRawDate;
  origAuthorName: string;
  origAuthorEmail: string;
  replayIndex: number;
  replayTotal: number;
}

/**
 * 1. 処理名: 検証用環境変数の組み立て
 * 2. 処理概要: 検証タスクへ自動付与する HISTFORGE_* 環境変数を返す。
 * 3. 実装理由: リポジトリ内コマンドと外部スクリプトの双方へ同じ情報を渡すため（docs/domain.md 第5節）。
 * @param input 環境変数の元になる情報
 * @returns 環境変数
 */
export function buildVerificationEnv(input: VerificationEnvInput): Record<string, string> {
  return {
    HISTFORGE_WORKSPACE_DIR: input.workspaceDir,
    HISTFORGE_WORK_REPO_DIR: input.workRepoDir,
    HISTFORGE_EXTERNAL_SCRIPT_DIR: input.scriptDir,
    HISTFORGE_ORIG_COMMIT_SHA: input.origSha,
    HISTFORGE_NEW_COMMIT_SHA: input.newSha ?? '',
    HISTFORGE_ORIG_COMMIT_DATE: input.origCommitDate,
    HISTFORGE_ORIG_AUTHOR_NAME: input.origAuthorName,
    HISTFORGE_ORIG_AUTHOR_EMAIL: input.origAuthorEmail,
    HISTFORGE_REPLAY_INDEX: String(input.replayIndex),
    HISTFORGE_REPLAY_TOTAL: String(input.replayTotal),
  };
}

/**
 * 1. 処理名: OS 既定のシェル
 * 2. 処理概要: シェル未指定時のシェル（Windows: cmd、それ以外: sh）を返す。
 * 3. 実装理由: タスク定義の shell 未指定時の規則（docs/specs/verification-tasks.md 3.1）を1か所にまとめるため。
 * @param platform 実行中の OS
 * @returns シェル
 */
export function defaultShell(platform: NodeJS.Platform): ShellKind {
  return platform === 'win32' ? 'cmd' : 'sh';
}

/**
 * 1. 処理名: 解決済みのタスクコマンド
 * 2. 処理概要: シェルへ渡すコマンド行と、外部スクリプトの絶対パス（リポジトリ内コマンドは null）。
 * 3. 実装理由: 実行直前のスクリプト存在確認と、コマンド行の組み立てを分けて扱うため。
 */
export interface ResolvedTaskCommand {
  command: string;
  scriptPath: string | null;
}

/**
 * 1. 処理名: 先頭トークンの分割
 * 2. 処理概要: コマンド行の先頭トークン（引用符で囲まれていればその中身）と残りを返す。
 * 3. 実装理由: 外部スクリプトのパス部分だけを解決するため。
 * @param command コマンド行
 * @returns 先頭トークン・引用符の有無・残り
 */
function splitFirstToken(command: string): { token: string; quoted: boolean; rest: string } {
  const trimmed = command.trimStart();
  if (trimmed.startsWith('"')) {
    const close = trimmed.indexOf('"', 1);
    if (close !== -1) return { token: trimmed.slice(1, close), quoted: true, rest: trimmed.slice(close + 1) };
  }
  const space = trimmed.search(/\s/);
  return space === -1
    ? { token: trimmed, quoted: false, rest: '' }
    : { token: trimmed.slice(0, space), quoted: false, rest: trimmed.slice(space) };
}

/**
 * 1. 処理名: タスクコマンドの解決
 * 2. 処理概要: 外部スクリプトのタスクは、先頭トークンが相対パスなら `<workspace>/script/` 基準の絶対パスへ解決して
 *    コマンド行を組み立て直す（空白を含むパスは引用符で囲む）。リポジトリ内コマンドはそのまま返す。
 * 3. 実装理由: 外部スクリプトの実行規則（docs/specs/verification-tasks.md 3.1）を実装するため。
 * @param task 検証タスク
 * @param scriptDir `<workspace>/script/` の絶対パス
 * @returns 解決済みのコマンド
 */
export function resolveTaskCommand(task: VerificationTask, scriptDir: string): ResolvedTaskCommand {
  if (task.sourceType === 'in_repo') return { command: task.command, scriptPath: null };
  const { token, quoted, rest } = splitFirstToken(task.command);
  const scriptPath = path.isAbsolute(token) ? token : path.resolve(scriptDir, token);
  const needsQuotes = quoted || /\s/.test(scriptPath);
  return { command: `${needsQuotes ? `"${scriptPath}"` : scriptPath}${rest}`, scriptPath };
}

/**
 * 1. 処理名: コンフリクトマーカーの検出
 * 2. 処理概要: 行頭に `<<<<<<< ` または `>>>>>>> ` があるかを判定する。
 * 3. 実装理由: コンフリクト未解消のまま確定しようとした操作をブロックするため（docs/specs/replay-and-intervention.md 5章）。
 * @param content ファイル内容
 * @returns マーカーが残っていれば true
 */
export function hasConflictMarkers(content: Buffer): boolean {
  const text = content.toString('latin1');
  return CONFLICT_MARKERS.some((marker) => text.startsWith(marker) || text.includes(`\n${marker}`));
}

/**
 * 1. 処理名: 衝突候補ファイルのパス
 * 2. 処理概要: 衝突先パスに、n 番目の候補を表す接尾辞を付ける。
 * 3. 実装理由: 2番目以降の衝突候補を `<衝突先パス>.histforge-conflict-<n>` として展開するため。
 * @param gitPath 衝突先パス（Git 内部パス）
 * @param n 候補番号（1始まり）
 * @returns 候補ファイルのパス
 */
export function collisionCandidatePath(gitPath: string, n: number): string {
  return `${gitPath}${COLLISION_SUFFIX}${n}`;
}

/**
 * 1. 処理名: 衝突候補ファイルの判定
 * 2. 処理概要: パスが衝突候補ファイルの命名規則に合うかを判定する。
 * 3. 実装理由: 候補ファイルが残ったまま確定する操作をブロックするため。
 * @param gitPath Git 内部パス
 * @returns 衝突候補ファイルなら true
 */
export function isCollisionCandidate(gitPath: string): boolean {
  const index = gitPath.lastIndexOf(COLLISION_SUFFIX);
  return index !== -1 && /^\d+$/.test(gitPath.slice(index + COLLISION_SUFFIX.length));
}
