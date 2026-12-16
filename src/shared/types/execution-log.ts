import type { IsoDateTime, Sha } from './common';
import type { SessionState } from './session';
import type { ShellKind } from './verification';

export const EXECUTION_LOG_RECORD_VERSION = 1 as const;

interface ExecutionLogBase {
  v: typeof EXECUTION_LOG_RECORD_VERSION;
  seq: number;
  at: IsoDateTime;
  origSha?: Sha;
}

export type ExecutionLogEvent =
  | { kind: 'state'; from: SessionState; to: SessionState; note?: string }
  | { kind: 'git_start'; runId: string; args: string[]; cwd: string }
  | {
      kind: 'task_start';
      runId: string;
      taskId: string;
      taskName: string;
      attempt: number;
      command: string;
      cwd: string;
      shell: ShellKind;
      /** 環境変数はキー名のみ記録する（値は秘密情報を含み得るため）。 */
      envKeys: string[];
    }
  | { kind: 'output'; runId: string; stream: 'stdout' | 'stderr'; text: string }
  | {
      kind: 'run_end';
      runId: string;
      exitCode: number | null;
      signal: string | null;
      timedOut: boolean;
      killedByUser: boolean;
      durationMs: number;
    }
  | { kind: 'app'; level: 'info' | 'warn' | 'error'; message: string; data?: unknown };

/** <workspace>/execution-log.jsonl の1行（docs/architecture.md 3.1）。 */
export type ExecutionLogRecord = ExecutionLogBase & ExecutionLogEvent;
