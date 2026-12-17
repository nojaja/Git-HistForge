import type { SessionState } from '@shared/types';
import { describe, expect, it } from 'vitest';
import {
  assertTransition,
  checkTransition,
  InvalidStateTransitionError,
  isBusyState,
  isRecipeEditable,
  isVerificationEditable,
  recoverStateOnOpen,
  SESSION_STATES,
  type TransitionCheck,
  type TransitionContext,
} from '../../../../src/main/domain/session-state';

const OK: TransitionCheck = { ok: true };

/** 拒否結果を生成する。 */
function rejected(reason: Extract<TransitionCheck, { ok: false }>['reason']): TransitionCheck {
  return { ok: false, reason };
}

describe('セッション状態マシン（docs/domain.md 第4節）', () => {
  // 遷移表（READY_TO_FINALIZE を経由し、自動では最終化しない）と、FAILED からの条件付き遷移
  it.each<[SessionState, SessionState, TransitionContext, TransitionCheck]>([
    ['INITIALIZING', 'PLANNING', {}, OK],
    ['INITIALIZING', 'FAILED', {}, OK],
    ['PLANNING', 'REPLAYING', {}, OK],
    ['REPLAYING', 'VERIFYING', {}, OK],
    ['REPLAYING', 'REPLAYING', {}, OK],
    ['REPLAYING', 'PAUSED_CONFLICT', {}, OK],
    ['REPLAYING', 'PAUSED_USER', {}, OK],
    ['REPLAYING', 'READY_TO_FINALIZE', {}, OK],
    ['VERIFYING', 'REPLAYING', {}, OK],
    ['VERIFYING', 'PAUSED_VERIFY_FAILED', {}, OK],
    ['VERIFYING', 'PAUSED_USER', {}, OK],
    ['PAUSED_CONFLICT', 'REPLAYING', {}, OK],
    ['PAUSED_VERIFY_FAILED', 'VERIFYING', {}, OK],
    ['PAUSED_VERIFY_FAILED', 'REPLAYING', {}, OK],
    ['PAUSED_USER', 'REPLAYING', {}, OK],
    ['PAUSED_CONFLICT', 'ABORTED', {}, OK],
    ['PAUSED_VERIFY_FAILED', 'ABORTED', {}, OK],
    ['PAUSED_USER', 'ABORTED', {}, OK],
    ['READY_TO_FINALIZE', 'FINALIZING', {}, OK],
    ['READY_TO_FINALIZE', 'ABORTED', {}, OK],
    ['FINALIZING', 'COMPLETED', {}, OK],
    ['FINALIZING', 'FAILED', {}, OK],
    ['ABORTED', 'PLANNING', {}, OK],
    ['PLANNING', 'FINALIZING', {}, rejected('NOT_ALLOWED')],
    ['REPLAYING', 'FINALIZING', {}, rejected('NOT_ALLOWED')],
    ['REPLAYING', 'COMPLETED', {}, rejected('NOT_ALLOWED')],
    ['REPLAYING', 'ABORTED', {}, rejected('NOT_ALLOWED')],
    ['VERIFYING', 'ABORTED', {}, rejected('NOT_ALLOWED')],
    ['READY_TO_FINALIZE', 'REPLAYING', {}, rejected('NOT_ALLOWED')],
    ['COMPLETED', 'PLANNING', {}, rejected('NOT_ALLOWED')],
    ['PLANNING', 'PLANNING', {}, rejected('NOT_ALLOWED')],
    ['INITIALIZING', 'REPLAYING', {}, rejected('NOT_ALLOWED')],
    ['FAILED', 'FINALIZING', { failureStage: 'finalizing' }, OK],
    ['FAILED', 'FINALIZING', { failureStage: 'initializing' }, rejected('FINALIZE_RETRY_REQUIRES_FINALIZING_FAILURE')],
    ['FAILED', 'FINALIZING', {}, rejected('FINALIZE_RETRY_REQUIRES_FINALIZING_FAILURE')],
    ['FAILED', 'PLANNING', { mirrorReady: true }, OK],
    ['FAILED', 'PLANNING', { mirrorReady: false }, rejected('RESET_REQUIRES_MIRROR')],
    ['FAILED', 'PLANNING', {}, rejected('RESET_REQUIRES_MIRROR')],
  ])('%s → %s（%o）の判定は %o', (from, to, context, expected) => {
    expect(checkTransition(from, to, context)).toEqual(expected);
  });

  it('assertTransition は許可されない遷移で InvalidStateTransitionError を投げる', () => {
    expect(() => assertTransition('PLANNING', 'COMPLETED')).toThrow(InvalidStateTransitionError);
    expect(() => assertTransition('PLANNING', 'REPLAYING')).not.toThrow();
    try {
      assertTransition('FAILED', 'FINALIZING', { failureStage: 'initializing' });
    } catch (error) {
      expect(error).toMatchObject({
        from: 'FAILED',
        to: 'FINALIZING',
        reason: 'FINALIZE_RETRY_REQUIRES_FINALIZING_FAILURE',
      });
    }
  });

  it('レシピを変更できるのは PLANNING のみ（REPLAYING 以降は固定）', () => {
    const editable = SESSION_STATES.filter((state) => isRecipeEditable(state));
    expect(editable).toEqual(['PLANNING']);
  });

  it('検証設定を変更できるのは PLANNING と一時停止中のみ', () => {
    const editable = SESSION_STATES.filter((state) => isVerificationEditable(state));
    expect(editable).toEqual(['PLANNING', 'PAUSED_CONFLICT', 'PAUSED_VERIFY_FAILED', 'PAUSED_USER']);
  });

  it('長時間処理中の状態は BUSY 扱いになる', () => {
    const busy = SESSION_STATES.filter((state) => isBusyState(state));
    expect(busy).toEqual(['INITIALIZING', 'REPLAYING', 'VERIFYING', 'FINALIZING']);
  });

  it.each<[SessionState, ReturnType<typeof recoverStateOnOpen>]>([
    ['INITIALIZING', { kind: 'failed', stage: 'initializing' }],
    ['REPLAYING', { kind: 'paused_user' }],
    ['VERIFYING', { kind: 'paused_user' }],
    ['FINALIZING', { kind: 'failed', stage: 'finalizing' }],
    ['PLANNING', { kind: 'unchanged' }],
    ['PAUSED_CONFLICT', { kind: 'unchanged' }],
    ['READY_TO_FINALIZE', { kind: 'unchanged' }],
    ['COMPLETED', { kind: 'unchanged' }],
    ['FAILED', { kind: 'unchanged' }],
  ])('強制終了時に %s だったセッションを開くと %o へ復旧する', (state, expected) => {
    expect(recoverStateOnOpen(state)).toEqual(expected);
  });
});
