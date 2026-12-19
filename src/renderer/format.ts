import { type ChangeBadge, type ExecutionLogRecord, REPLACEMENT_BADGE_LABEL, type SessionState } from '@shared/types';

/** 状態の表示名。 */
export const STATE_LABELS: Readonly<Record<SessionState, string>> = {
  INITIALIZING: '取り込み中',
  PLANNING: '計画中',
  REPLAYING: 'リプレイ中',
  VERIFYING: '検証中',
  PAUSED_CONFLICT: 'コンフリクトで停止',
  PAUSED_VERIFY_FAILED: '検証失敗で停止',
  PAUSED_USER: '一時停止',
  READY_TO_FINALIZE: '最終化待ち',
  FINALIZING: '最終化中',
  COMPLETED: '完了',
  ABORTED: '中止',
  FAILED: '失敗',
};

/** 差分バッジの表示名。 */
export const BADGE_LABELS: Readonly<Record<ChangeBadge, string>> = {
  replacement: REPLACEMENT_BADGE_LABEL,
  deletions: 'ファイル削除',
  paths: 'パス',
  content: '本文',
  metadata: 'メタデータ',
  edited: 'メタデータ編集',
  parents: '親',
  squash: '統合',
  dropped: 'ドロップ',
  non_merge: '非マージ化',
  manual: '手動修正',
};

/**
 * 置換バッジにルールの定義番号を添える。
 * @param label バッジ名
 * @param numbers 定義番号
 * @returns 表示ラベル
 */
export function ruleBadgeLabel(label: string, numbers?: readonly number[]): string {
  return numbers?.length ? `${label} ${numbers.map((number) => `#${number}`).join(', ')}` : label;
}

/**
 * 1. 処理名: 短縮 SHA
 * 2. 処理概要: SHA の先頭8文字を返す。
 * 3. 実装理由: 一覧で SHA を読みやすく表示するため。
 * @param sha SHA
 * @returns 短縮 SHA
 */
export function shortSha(sha: string | null | undefined): string {
  return sha ? sha.slice(0, 8) : '';
}

/**
 * 1. 処理名: UNIX 秒の表示
 * 2. 処理概要: UNIX 秒を `YYYY/MM/DD HH:mm:ss` 形式（ローカル時刻）にする。
 * 3. 実装理由: 履歴グラフの日時列を一定の幅で表示するため。
 * @param seconds UNIX 秒
 * @returns 表示文字列
 */
export function formatTime(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds)) return '';
  const date = new Date(seconds * 1000);
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** ログ1件の表示。 */
export interface LogLine {
  tone: 'info' | 'stderr' | 'warn' | 'error' | 'mcp' | 'state';
  /** 発生元の表示（「MCP」など）。 */
  label: string;
  text: string;
}

/**
 * 1. 処理名: 終了記録の表示
 * 2. 処理概要: git 操作・タスクの終了コード・タイムアウト・中断を1行にする。
 * 3. 実装理由: ログの分岐を小さく保つため。
 * @param record 終了記録
 * @returns 表示文字列
 */
function runEndText(record: Extract<ExecutionLogRecord, { kind: 'run_end' }>): string {
  if (record.timedOut) return `タイムアウトしました（${record.durationMs} ms）`;
  if (record.killedByUser) return `中断しました（${record.durationMs} ms）`;
  return `終了コード ${record.exitCode ?? record.signal}（${record.durationMs} ms）`;
}

/**
 * 1. 処理名: ログの表示
 * 2. 処理概要: 実行ログ1件を、表示の種別・発生元・本文にする。MCP 経由の操作は「MCP」と表示する。
 * 3. 実装理由: ログビューアで種類ごとに色・ラベルを変えて表示するため（docs/specs/gui-views.md 2.6）。
 * @param record 実行ログ
 * @returns 表示
 */
export function describeLog(record: ExecutionLogRecord): LogLine {
  switch (record.kind) {
    case 'state':
      return {
        tone: 'state',
        label: '状態',
        text: `${record.from} → ${record.to}${record.note ? `（${record.note}）` : ''}`,
      };
    case 'git_start':
      return { tone: 'info', label: 'git', text: `git ${record.args.join(' ')}` };
    case 'task_start':
      return { tone: 'info', label: 'タスク', text: `${record.taskName}（${record.attempt}回目）: ${record.command}` };
    case 'output':
      return { tone: record.stream === 'stderr' ? 'stderr' : 'info', label: '', text: record.text };
    case 'run_end':
      return { tone: 'info', label: '終了', text: runEndText(record) };
    case 'mcp_call':
      return {
        tone: 'mcp',
        label: 'MCP',
        text: `${record.tool}（${record.clientName}）: ${record.resultCode} ${record.argsSummary}`,
      };
    case 'app':
      return { tone: record.level === 'info' ? 'info' : record.level, label: 'アプリ', text: record.message };
  }
  return { tone: 'info', label: '', text: '' };
}
