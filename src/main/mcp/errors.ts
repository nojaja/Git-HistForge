import { PlanError } from '../services/plan-service';

/** MCP のツールが返すエラーコード（docs/specs/mcp-interface.md 第7節）。 */
export type McpErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NO_ACTIVE_WORKSPACE'
  | 'INVALID_STATE'
  | 'REVISION_CONFLICT'
  | 'CONFIRMATION_REQUIRED'
  | 'BUSY'
  | 'GIT_UNSUPPORTED'
  | 'NOT_FOUND'
  | 'INVALID_RECIPE'
  | 'PLAN_BLOCKED'
  | 'SCRIPT_NOT_FOUND'
  | 'REMOTE_NOT_EMPTY'
  | 'HEAD_MISMATCH'
  | 'CONFLICT_UNRESOLVED'
  | 'INTERNAL_ERROR';

/** ツールのエラー応答。 */
export interface McpErrorBody {
  code: McpErrorCode;
  message: string;
  details?: unknown;
}

/** そのまま MCP のコードとして返すサービスのエラーコード。 */
const PASSTHROUGH: ReadonlySet<string> = new Set<McpErrorCode>([
  'NO_ACTIVE_WORKSPACE',
  'INVALID_STATE',
  'REVISION_CONFLICT',
  'BUSY',
  'NOT_FOUND',
  'INVALID_RECIPE',
  'PLAN_BLOCKED',
  'SCRIPT_NOT_FOUND',
  'REMOTE_NOT_EMPTY',
  'HEAD_MISMATCH',
  'CONFLICT_UNRESOLVED',
]);

/** サービスのエラーコードから MCP のコードへの読み替え。 */
const TRANSLATED: Readonly<Record<string, McpErrorCode>> = {
  NOT_EDITABLE: 'INVALID_STATE',
  INVALID_VERIFICATION: 'INVALID_ARGUMENT',
  INVALID_URI: 'INVALID_ARGUMENT',
  INVALID_NAME: 'INVALID_ARGUMENT',
  WORKSPACE_NOT_EMPTY: 'INVALID_ARGUMENT',
  GIT_UNAVAILABLE: 'GIT_UNSUPPORTED',
  SESSION_NOT_FOUND: 'NOT_FOUND',
  INVALID_QUERY: 'INVALID_ARGUMENT',
};

/**
 * 1. 処理名: MCP ツールのエラー
 * 2. 処理概要: MCP の層で判定した拒否理由（確認フラグなし・引数の誤り等）を表す。
 * 3. 実装理由: サービスのエラーと同じ形でツールの結果に変換するため。
 */
export class McpToolError extends Error {
  /**
   * 1. 処理名: MCP ツールのエラーの生成
   * 2. 処理概要: コード・メッセージ・詳細を保持する。
   * 3. 実装理由: 呼び出し側が詳細（許可される状態など）を受け取れるようにするため。
   * @param code エラーコード
   * @param message メッセージ
   * @param details 詳細
   */
  constructor(
    readonly code: McpErrorCode,
    message: string,
    readonly details: unknown = undefined,
  ) {
    super(message);
    this.name = 'McpToolError';
  }
}

/**
 * 1. 処理名: エラーコードの読み替え
 * 2. 処理概要: 例外の種類とコードから MCP のエラーコードを決める。
 * 3. 実装理由: サービスごとに異なるコード体系を、MCP で公開するコード表へそろえるため。
 *    レシピ保存の検証エラーは INVALID_ARGUMENT、リプレイ開始時の検証エラーは INVALID_RECIPE とする。
 * @param error 例外
 * @returns MCP のエラーコード
 */
function codeOf(error: unknown): McpErrorCode {
  if (error instanceof McpToolError) return error.code;
  if (error instanceof PlanError && error.code === 'INVALID_RECIPE') return 'INVALID_ARGUMENT';
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code !== 'string') return 'INTERNAL_ERROR';
  if (PASSTHROUGH.has(code)) return code as McpErrorCode;
  return TRANSLATED[code] ?? 'INTERNAL_ERROR';
}

/**
 * 1. 処理名: エラー応答の組み立て
 * 2. 処理概要: 例外を { code, message, details? } にする。読み替えたコードは元のコードを details.cause に残す。
 * 3. 実装理由: クライアントが原因を判別できるようにしつつ、公開するコードを仕様の一覧に限るため。
 * @param error 例外
 * @returns エラー応答
 */
export function toErrorBody(error: unknown): McpErrorBody {
  const code = codeOf(error);
  const message = error instanceof Error ? error.message : String(error);
  const source = error as { code?: unknown; details?: unknown; errors?: unknown; detail?: unknown } | null;
  const details = source?.details ?? source?.errors ?? source?.detail;
  const original = typeof source?.code === 'string' && source.code !== code ? source.code : undefined;
  const merged =
    original === undefined ? details : { cause: original, ...(details === undefined ? {} : { info: details }) };
  return merged === undefined ? { code, message } : { code, message, details: merged };
}
