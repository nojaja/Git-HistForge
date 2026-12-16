import type { Sha } from './common';

export type VerificationMode =
  | 'impacted_and_descendants'
  | 'directly_modified_only'
  | 'all_commits'
  | 'manual_selection';

export type ShellKind = 'cmd' | 'powershell' | 'bash' | 'sh';

/** 検証タスク（docs/specs/verification-tasks.md 第3節）。 */
export interface VerificationTask {
  id: string;
  name: string;
  enabled: boolean;
  sourceType: 'in_repo' | 'external_script';
  /** in_repo: 実行コマンド。external_script: 先頭トークンを <workspace>/script/ 基準で解決するコマンド行。 */
  command: string;
  /** 出力リポジトリルートからの相対作業ディレクトリ（既定 '.'）。 */
  workingSubDir: string;
  env: Record<string, string>;
  /** タイムアウト秒数（既定 300、0 は無制限）。 */
  timeoutSec: number;
  /** 未指定時は OS 既定（Windows: cmd、Linux: sh）。 */
  shell?: ShellKind;
}

/** 検証設定（セッション全体で1つ、docs/specs/verification-tasks.md 3.2）。 */
export interface VerificationConfig {
  mode: VerificationMode;
  manualSelection: Sha[];
  tasks: VerificationTask[];
  /** 検証成功後の git clean モード（既定 'fd'）。 */
  cleanMode: 'fd' | 'fdx';
  postSuccessCleanup: { command: string; shell?: ShellKind } | null;
}
