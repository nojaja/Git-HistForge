import type { FailureStage, SessionState } from '@shared/types';

/** すべてのセッション状態（docs/domain.md 第4節の定義順）。 */
export const SESSION_STATES: readonly SessionState[] = Object.freeze([
  'INITIALIZING',
  'PLANNING',
  'REPLAYING',
  'VERIFYING',
  'PAUSED_CONFLICT',
  'PAUSED_VERIFY_FAILED',
  'PAUSED_USER',
  'READY_TO_FINALIZE',
  'FINALIZING',
  'COMPLETED',
  'ABORTED',
  'FAILED',
]);

/** 状態遷移表（遷移元 → 許可される遷移先）。 */
const TRANSITIONS: Readonly<Record<SessionState, readonly SessionState[]>> = Object.freeze({
  INITIALIZING: ['PLANNING', 'FAILED'],
  PLANNING: ['REPLAYING'],
  REPLAYING: ['VERIFYING', 'REPLAYING', 'PAUSED_CONFLICT', 'PAUSED_USER', 'READY_TO_FINALIZE'],
  VERIFYING: ['REPLAYING', 'PAUSED_VERIFY_FAILED', 'PAUSED_USER'],
  PAUSED_CONFLICT: ['REPLAYING', 'ABORTED'],
  PAUSED_VERIFY_FAILED: ['VERIFYING', 'REPLAYING', 'ABORTED'],
  PAUSED_USER: ['REPLAYING', 'ABORTED'],
  READY_TO_FINALIZE: ['FINALIZING', 'ABORTED'],
  FINALIZING: ['COMPLETED', 'FAILED'],
  COMPLETED: ['PLANNING'],
  ABORTED: ['PLANNING'],
  FAILED: ['PLANNING', 'FINALIZING'],
});

/**
 * 1. 処理名: 状態遷移の判定材料
 * 2. 処理概要: 遷移表だけでは決まらない遷移（FAILED からの再実行・再計画）の可否判定に使う情報。
 * 3. 実装理由: 失敗段階やミラー作成状況はセッション内容に依存するため、純粋関数へ明示的に渡すため。
 */
export interface TransitionContext {
  /** `lastError.stage`。 */
  failureStage?: FailureStage | undefined;
  /** ソースミラーが作成済みか。 */
  mirrorReady?: boolean | undefined;
}

/** 遷移を拒否した理由。 */
export type TransitionRejection =
  'NOT_ALLOWED' | 'FINALIZE_RETRY_REQUIRES_FINALIZING_FAILURE' | 'RESET_REQUIRES_MIRROR';

/** 遷移可否の判定結果。 */
export type TransitionCheck = { ok: true } | { ok: false; reason: TransitionRejection };

/**
 * 1. 処理名: 不正な状態遷移エラー
 * 2. 処理概要: 許可されない状態遷移を要求されたことを表す例外。遷移元・遷移先・理由を保持する。
 * 3. 実装理由: GUI・MCP の双方で `INVALID_STATE` として現在状態と理由を利用者へ返すため。
 */
export class InvalidStateTransitionError extends Error {
  /**
   * 1. 処理名: 不正な状態遷移エラー生成
   * 2. 処理概要: 遷移元・遷移先・拒否理由からエラーを生成する。
   * 3. 実装理由: 呼び出し側でエラー内容を構造的に参照できるようにするため。
   * @param from 遷移元の状態
   * @param to 遷移先の状態
   * @param reason 拒否理由
   */
  constructor(
    readonly from: SessionState,
    readonly to: SessionState,
    readonly reason: TransitionRejection,
  ) {
    super(`状態 ${from} から ${to} へは遷移できません（${reason}）`);
    this.name = 'InvalidStateTransitionError';
  }
}

/**
 * 1. 処理名: 状態遷移可否判定
 * 2. 処理概要: 遷移表と判定材料から、指定の状態遷移が許可されるかを判定する。
 * 3. 実装理由: すべての状態変更（GUI・MCP・リプレイエンジン）で同一の規則を適用するため。
 * @param from 遷移元の状態
 * @param to 遷移先の状態
 * @param context 遷移表以外の判定材料
 * @returns 判定結果（拒否時は理由付き）
 */
export function checkTransition(
  from: SessionState,
  to: SessionState,
  context: TransitionContext = {},
): TransitionCheck {
  if (!TRANSITIONS[from].includes(to)) {
    return { ok: false, reason: 'NOT_ALLOWED' };
  }
  if (from === 'FAILED' && to === 'FINALIZING' && context.failureStage !== 'finalizing') {
    return { ok: false, reason: 'FINALIZE_RETRY_REQUIRES_FINALIZING_FAILURE' };
  }
  if (from === 'FAILED' && to === 'PLANNING' && context.mirrorReady !== true) {
    return { ok: false, reason: 'RESET_REQUIRES_MIRROR' };
  }
  return { ok: true };
}

/**
 * 1. 処理名: 状態遷移の検証
 * 2. 処理概要: 遷移が許可されなければ InvalidStateTransitionError を投げる。
 * 3. 実装理由: 状態を書き換える直前のガードとして、判定と例外化を1か所にまとめるため。
 * @param from 遷移元の状態
 * @param to 遷移先の状態
 * @param context 遷移表以外の判定材料
 */
export function assertTransition(from: SessionState, to: SessionState, context: TransitionContext = {}): void {
  const result = checkTransition(from, to, context);
  if (!result.ok) {
    throw new InvalidStateTransitionError(from, to, result.reason);
  }
}

/**
 * 1. 処理名: レシピ変更可否判定
 * 2. 処理概要: 編集レシピを変更できる状態（PLANNING のみ）かを返す。
 * 3. 実装理由: REPLAYING 以降はレシピ版数を固定する規則（docs/domain.md 4.1）を守るため。
 * @param state 現在の状態
 * @returns 変更できる場合 true
 */
export function isRecipeEditable(state: SessionState): boolean {
  return state === 'PLANNING';
}

/**
 * 1. 処理名: 検証設定変更可否判定
 * 2. 処理概要: 検証設定を変更できる状態（PLANNING または一時停止中）かを返す。
 * 3. 実装理由: 一時停止中は検証設定のみ変更を許可する規則（docs/domain.md 4.1）を守るため。
 * @param state 現在の状態
 * @returns 変更できる場合 true
 */
export function isVerificationEditable(state: SessionState): boolean {
  return state === 'PLANNING' || state.startsWith('PAUSED_');
}

/**
 * 1. 処理名: 長時間処理中判定
 * 2. 処理概要: 取り込み・リプレイ・検証・最終化の実行中（BUSY）かを返す。
 * 3. 実装理由: 実行中のワークスペース切り替え等を `BUSY` として拒否するため（docs/specs/mcp-interface.md 5.1）。
 * @param state 現在の状態
 * @returns 実行中の場合 true
 */
export function isBusyState(state: SessionState): boolean {
  return state === 'INITIALIZING' || state === 'REPLAYING' || state === 'VERIFYING' || state === 'FINALIZING';
}

/** ワークスペースを開いたときの復旧方法。 */
export type RecoveryAction = { kind: 'unchanged' } | { kind: 'paused_user' } | { kind: 'failed'; stage: FailureStage };

/**
 * 1. 処理名: 強制終了からの復旧判定
 * 2. 処理概要: 保存されていた状態から、ワークスペースを開いたときの復旧方法を決める。
 * 3. 実装理由: 実行中のまま終了したセッションを安全な状態で再開させるため（docs/domain.md 4.1）。
 * @param state session.json に保存されていた状態
 * @returns 復旧方法
 */
export function recoverStateOnOpen(state: SessionState): RecoveryAction {
  switch (state) {
    case 'INITIALIZING':
      return { kind: 'failed', stage: 'initializing' };
    case 'FINALIZING':
      return { kind: 'failed', stage: 'finalizing' };
    case 'REPLAYING':
    case 'VERIFYING':
      return { kind: 'paused_user' };
    default:
      return { kind: 'unchanged' };
  }
}
