import type { CommitMetadataOverride } from '@shared/types';
import type { ReplayService } from './replay-service';

/** リプレイ・手動介入・最終化の操作。 */
export type ReplayCommand =
  | { kind: 'start' }
  | { kind: 'resume' }
  | { kind: 'retry'; files: string[] | null; edit: CommitMetadataOverride | null }
  | { kind: 'rerun' }
  | { kind: 'skip' }
  | { kind: 'resolve'; force: boolean }
  | { kind: 'recoverHead' }
  | { kind: 'abort' }
  | { kind: 'reset' }
  | { kind: 'finalize' };

/**
 * 1. 処理名: リプレイ操作の実行
 * 2. 処理概要: 操作の種類に応じて ReplayService の操作を呼ぶ。
 * 3. 実装理由: GUI（IPC）と MCP が同じ操作を同じ経路（変更操作のキュー）で実行するため。
 * @param replay リプレイサービス
 * @param command 操作
 * @returns 操作の完了
 */
export function executeReplayCommand(replay: ReplayService, command: ReplayCommand): Promise<void> {
  switch (command.kind) {
    case 'start':
      return replay.start();
    case 'resume':
      return replay.resume();
    case 'retry':
      return replay.retryWithChanges({ files: command.files, edit: command.edit });
    case 'rerun':
      return replay.rerunVerification();
    case 'skip':
      return replay.skipVerification();
    case 'resolve':
      return replay.resolveConflict({ force: command.force });
    case 'recoverHead':
      return replay.recoverHead();
    case 'abort':
      return replay.abort();
    case 'reset':
      return replay.resetToPlanning();
    case 'finalize':
      return replay.finalize();
  }
}
