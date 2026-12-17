import type {
  ShellKind,
  VerificationConfig,
  VerificationIssue,
  VerificationIssueCode,
  VerificationTask,
} from '@shared/types';

/** 成功後クリーンアップを指すタスク ID（docs/specs/verification-tasks.md 3.2）。 */
export const CLEANUP_TASK_ID = 'post-success-cleanup';

/** アプリが渡す環境変数の接頭辞（利用者は上書きできない、docs/domain.md 第5節）。 */
const RESERVED_ENV_PREFIX = 'HISTFORGE_';

/** 環境変数名として受け付ける形式。 */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** 40桁の SHA-1。 */
const FULL_SHA = /^[0-9a-f]{40}$/;

/** OS ごとに使えるシェル（docs/specs/verification-tasks.md 第3節）。 */
const SHELLS: Readonly<Record<'win32' | 'posix', readonly ShellKind[]>> = {
  win32: ['cmd', 'powershell', 'bash'],
  posix: ['sh', 'bash'],
};

/** 検証の問題を集める関数。 */
type Report = (code: VerificationIssueCode, message: string) => void;

/**
 * 1. 処理名: 作業サブディレクトリの判定
 * 2. 処理概要: 出力リポジトリルートからの相対パスで、ルートの外へ出ないかを判定する。
 * 3. 実装理由: 検証タスクが出力リポジトリの外で実行されるのを防ぐため。
 * @param dir 作業サブディレクトリ
 * @returns 受け付けられれば true
 */
export function isSafeWorkingSubDir(dir: string): boolean {
  if (dir.trim() === '') return false;
  if (/^[\\/]/.test(dir) || /^[A-Za-z]:/.test(dir)) return false;
  return !dir.split(/[\\/]/).some((segment) => segment === '..');
}

/**
 * 1. 処理名: シェルの判定
 * 2. 処理概要: 指定されたシェルが実行中の OS で使えるかを判定する。未指定は OS 既定を使うため可とする。
 * 3. 実装理由: Linux で cmd / powershell を指定した設定を保存時に拒否するため。
 * @param shell 指定されたシェル
 * @param platform 実行中の OS
 * @returns 使えれば true
 */
function isSupportedShell(shell: ShellKind | undefined, platform: NodeJS.Platform): boolean {
  if (shell === undefined) return true;
  return SHELLS[platform === 'win32' ? 'win32' : 'posix'].includes(shell);
}

/**
 * 1. 処理名: 環境変数の検証
 * 2. 処理概要: 名前の形式と、アプリが使う接頭辞との衝突を確認する。
 * 3. 実装理由: アプリが渡す HISTFORGE_* を利用者の設定で上書きさせないため。
 * @param env 環境変数
 * @param report 問題の報告先
 */
function checkEnv(env: Record<string, string>, report: Report): void {
  for (const name of Object.keys(env)) {
    if (!ENV_NAME.test(name)) report('INVALID_ENV_NAME', `環境変数名が不正です: ${name}`);
    else if (name.toUpperCase().startsWith(RESERVED_ENV_PREFIX))
      report('RESERVED_ENV_NAME', `${RESERVED_ENV_PREFIX} で始まる環境変数はアプリが設定します: ${name}`);
  }
}

/**
 * 1. 処理名: 検証タスクの検証
 * 2. 処理概要: 表示名・コマンド・タイムアウト・作業サブディレクトリ・環境変数・シェルを確認する。
 * 3. 実装理由: 実行時に失敗する設定を、保存の時点で知らせるため。
 * @param task 検証タスク
 * @param platform 実行中の OS
 * @param report 問題の報告先
 */
function checkTask(task: VerificationTask, platform: NodeJS.Platform, report: Report): void {
  if (task.name.trim() === '') report('EMPTY_TASK_NAME', 'タスク名を入力してください');
  if (task.command.trim() === '') report('EMPTY_COMMAND', 'コマンドを入力してください');
  if (!Number.isInteger(task.timeoutSec) || task.timeoutSec < 0)
    report('INVALID_TIMEOUT', 'タイムアウトは 0 以上の整数（秒）で指定してください');
  if (!isSafeWorkingSubDir(task.workingSubDir))
    report(
      'INVALID_WORKING_DIR',
      `作業ディレクトリは出力リポジトリ内の相対パスで指定してください: ${task.workingSubDir}`,
    );
  checkEnv(task.env, report);
  if (!isSupportedShell(task.shell, platform))
    report('UNSUPPORTED_SHELL', `この OS では使えないシェルです: ${task.shell}`);
}

/**
 * 1. 処理名: 検証設定のバリデーション
 * 2. 処理概要: タスク ID の重複、各タスクの設定、成功後クリーンアップ、手動選択の SHA 形式を確認し、問題を一覧で返す。
 * 3. 実装理由: 不正な検証設定を保存させないため（docs/specs/verification-tasks.md 第3節）。
 * @param config 検証設定
 * @param platform 実行中の OS
 * @returns 問題の一覧（空なら保存できる）
 */
export function validateVerificationConfig(config: VerificationConfig, platform: NodeJS.Platform): VerificationIssue[] {
  const issues: VerificationIssue[] = [];
  const reporter =
    (taskId?: string): Report =>
    (code, message) =>
      issues.push(taskId === undefined ? { code, message } : { code, taskId, message });
  const seen = new Set<string>();
  for (const task of config.tasks) {
    if (seen.has(task.id) || task.id === CLEANUP_TASK_ID)
      reporter(task.id)('DUPLICATE_TASK_ID', `タスク ID が重複しています: ${task.id}`);
    seen.add(task.id);
    checkTask(task, platform, reporter(task.id));
  }
  const cleanup = config.postSuccessCleanup;
  if (cleanup) {
    const report = reporter(CLEANUP_TASK_ID);
    if (cleanup.command.trim() === '') report('EMPTY_COMMAND', '成功後クリーンアップのコマンドを入力してください');
    if (!isSupportedShell(cleanup.shell, platform))
      report('UNSUPPORTED_SHELL', `この OS では使えないシェルです: ${cleanup.shell}`);
  }
  const invalid = config.manualSelection.filter((sha) => !FULL_SHA.test(sha));
  if (invalid.length > 0)
    reporter()('INVALID_MANUAL_SELECTION', `検証対象の指定に不正なコミット ID があります: ${invalid.join(', ')}`);
  return issues;
}
