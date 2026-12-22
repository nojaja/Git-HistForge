import type {
  CommitMetadataOverride,
  CommitVerificationResult,
  CurrentCommitContext,
  ManualCommitOverride,
  PauseInfo,
  RefMapEntry,
  ReplayProgress,
  SessionFile,
  SessionState,
  Sha,
} from '@shared/types';
import { isVerificationTarget, type StepOverride, type StepResult } from '../domain/replay-planner';
import { collisionCandidatePath, hasConflictMarkers, isCollisionCandidate } from '../domain/verification-run';
import type { GitCli } from '../infra/git-cli';
import { OutputRepo, type WorktreeChange } from '../infra/output-repo';
import type { ProcessTreeKiller } from '../infra/process-tree-killer';
import { finalizeOutput } from './finalizer';
import type { HistoryIntegrationService } from './history-integration-service';
import { PlanError, PlanService } from './plan-service';
import { resetReplayOutput } from './replay-reset';
import { producesCommit, ReplayRuntime } from './replay-runtime';
import { findMissingScripts, type VerificationOutcome, VerificationRunner } from './verification-runner';
import type { OpenedWorkspace } from './workspace-service';

/** ReplayService のエラー種別。 */
export type ReplayErrorCode =
  | 'INVALID_STATE'
  | 'BUSY'
  | 'INVALID_RECIPE'
  | 'PLAN_BLOCKED'
  | 'SCRIPT_NOT_FOUND'
  | 'REMOTE_NOT_EMPTY'
  | 'HEAD_MISMATCH'
  | 'CONFLICT_UNRESOLVED';

/**
 * 1. 処理名: リプレイ操作エラー
 * 2. 処理概要: リプレイ・手動介入・最終化の操作を受け付けられない理由をコードと詳細（ファイル一覧等）で表す。
 * 3. 実装理由: GUI・MCP の双方で同じエラーコードを利用者へ返すため。
 */
export class ReplayError extends Error {
  /**
   * 1. 処理名: エラーの生成
   * 2. 処理概要: コード・メッセージ・詳細を保持する。
   * 3. 実装理由: 未解消ファイルや不足スクリプトの一覧を呼び出し元へ渡すため。
   * @param code エラー種別
   * @param message メッセージ
   * @param details 詳細（ファイルパス等）
   */
  constructor(
    readonly code: ReplayErrorCode,
    message: string,
    readonly details: string[] = [],
  ) {
    super(message);
    this.name = 'ReplayError';
  }
}

/** ReplayService の依存。 */
export interface ReplayServiceDeps {
  git: GitCli;
  workspace: OpenedWorkspace;
  killer: ProcessTreeKiller;
  platform: NodeJS.Platform;
  now: () => Date;
  newId: () => string;
  integration?: HistoryIntegrationService;
}

/** 「変更を取り込んでやり直す」操作の指定。 */
export interface RetryOptions {
  /** ステージするファイル（Git 内部パス）。省略・null はすべての変更。 */
  files?: string[] | null;
  /** 同時に行うメタデータ編集。 */
  edit?: CommitMetadataOverride | null;
}

/** 「解消済みとしてコミット＆続行」操作の指定。 */
export interface ResolveOptions {
  /** コンフリクトマーカーが残っていても確定する（確認ダイアログ済み）。 */
  force?: boolean;
}

/** 1コミット分の計画結果（計画済み）。 */
type Planned = Extract<StepResult, { kind: 'planned' }>;

/** 停止の計画結果。 */
type PauseResult = Extract<StepResult, { kind: 'conflict' | 'collision' }>;

/** 停止中の状態。 */
const PAUSED_STATES: readonly SessionState[] = Object.freeze([
  'PAUSED_CONFLICT',
  'PAUSED_VERIFY_FAILED',
  'PAUSED_USER',
]);

/**
 * 1. 処理名: 手動確定の内容から計画の指定へ
 * 2. 処理概要: 保存されている手動確定の内容を、計画器の指定に変える。
 * 3. 実装理由: 中断・再起動後も手動確定したツリーとメタデータ編集で計画し直すため。
 * @param manual 手動確定の内容
 * @returns 計画の指定（なしは undefined）
 */
function toOverride(manual: ManualCommitOverride | null | undefined): StepOverride | undefined {
  if (!manual) return undefined;
  return { tree: manual.tree, edit: manual.edit ?? undefined };
}

/**
 * 1. 処理名: 進行状態の部分更新
 * 2. 処理概要: セッションのリプレイ進行状態の一部を置き換えた新しいセッションを返す。
 * 3. 実装理由: 状態遷移・確定記録の更新で同じ書き方を繰り返さないため。
 * @param session セッション
 * @param patch 置き換える項目
 * @returns 新しいセッション
 */
function withReplay(session: SessionFile, patch: Partial<ReplayProgress>): SessionFile {
  return { ...session, replay: { ...(session.replay as ReplayProgress), ...patch } };
}

/**
 * 1. 処理名: 計画結果の確認
 * 2. 処理概要: 手動確定ツリーでの計画結果が計画済みであることを確かめる。
 * 3. 実装理由: 手動確定ツリーを指定した計画は停止しない前提を型で扱うため。
 * @param result 計画結果
 * @returns 計画済みの結果
 */
function expectPlanned(result: StepResult): Planned {
  if (result.kind !== 'planned') throw new Error(`コミットを計画できません（${result.kind}）`);
  return result;
}

/**
 * 1. 処理名: 介入対象
 * 2. 処理概要: 介入操作で使う実行環境と処理中コミット。
 * 3. 実装理由: 介入準備の結果をまとめて返すため。
 */
interface InterventionTarget {
  runtime: ReplayRuntime;
  current: CurrentCommitContext;
}

/**
 * 1. 処理名: リプレイサービス
 * 2. 処理概要: リプレイの開始・一時停止・再開、検証失敗・コンフリクト時の手動介入、中止・再計画、最終化を行う。
 * 3. 実装理由: DAG 逐次リプレイ（docs/specs/replay-and-intervention.md）の状態遷移と git 操作を1か所で制御するため。
 */
export class ReplayService {
  private runtime: ReplayRuntime | null = null;
  private busy = false;
  private pauseRequested = false;
  private abortController: AbortController | null = null;
  private readonly verifier: VerificationRunner;

  /**
   * 1. 処理名: サービスの生成
   * 2. 処理概要: 依存を受け取り、検証タスクの実行器を準備する。
   * 3. 実装理由: テストで git・プロセス終了処理・時刻を差し替えられるようにするため。
   * @param deps 依存
   */
  constructor(private readonly deps: ReplayServiceDeps) {
    const { layout, logger } = deps.workspace;
    this.verifier = new VerificationRunner({
      layout,
      logger,
      killer: deps.killer,
      platform: deps.platform,
      newId: deps.newId,
    });
  }

  /**
   * 1. 処理名: セッションの参照
   * 2. 処理概要: 現在のセッションを返す。
   * 3. 実装理由: 各操作でワークスペースのストアをたどる記述を短くするため。
   * @returns セッション
   */
  private get session(): SessionFile {
    return this.deps.workspace.store.current;
  }

  /**
   * 1. 処理名: 処理中コミットの参照
   * 2. 処理概要: 停止中・検証中のコミットの文脈を返す。なければ INVALID_STATE とする。
   * 3. 実装理由: 手動介入の操作が対象コミットを必ず持つことを保証するため。
   * @returns 処理中コミット
   */
  private get current(): CurrentCommitContext {
    const current = this.session.replay?.current;
    if (!current) throw new ReplayError('INVALID_STATE', '処理中のコミットがありません');
    return current;
  }

  /**
   * 1. 処理名: リプレイの開始
   * 2. 処理概要: レシピ・Dry-Run・外部スクリプト・リモートを確認し、元のオブジェクトを取り込んでリプレイを始める。
   *    一時停止・全コミット確定まで処理して戻る。
   * 3. 実装理由: 開始前の検証（docs/specs/rewrite-rules-and-plan.md 第4節、verification-tasks.md 3.1）を満たした
   *    場合だけ、レシピ版数を固定して REPLAYING へ進むため。
   */
  async start(): Promise<void> {
    await this.exclusive(async () => {
      this.expectState('PLANNING');
      const dryRun = await this.checkedDryRun();
      const { layout, store } = this.deps.workspace;
      const missing = await findMissingScripts(this.session.verification.tasks, layout.scriptDir);
      if (missing.length > 0) throw new ReplayError('SCRIPT_NOT_FOUND', '外部スクリプトが見つかりません', missing);
      const repo = new OutputRepo(this.deps.git, layout.outputRepo);
      if ((await repo.remotes()).length > 0) {
        throw new ReplayError('REMOTE_NOT_EMPTY', '出力リポジトリにリモートが設定されています');
      }
      await repo.importSourceObjects(layout.sourceMirror);
      const startedAt = this.deps.now().toISOString();
      await store.transition('REPLAYING', {
        patch: (session) => ({
          ...session,
          lastError: null,
          replay: {
            recipeRevision: session.recipe.revision,
            totalCommits: dryRun,
            confirmedCount: 0,
            startedAt,
            finishedAt: null,
            current: null,
            pause: null,
          },
        }),
      });
      await this.runLoop();
    });
  }

  /**
   * 1. 処理名: ユーザー一時停止の再開
   * 2. 処理概要: 作業ツリーを清掃し、未確定のコミットから処理を続ける。
   * 3. 実装理由: ユーザー一時停止・強制終了からの復旧後に、確定済み地点から安全に再開するため。
   */
  async resume(): Promise<void> {
    await this.exclusive(async () => {
      this.expectState('PAUSED_USER');
      const runtime = await this.ensureRuntime();
      await runtime.repo.clean(this.session.verification.cleanMode);
      await this.runLoop();
    });
  }

  /**
   * 1. 処理名: 一時停止の要求
   * 2. 処理概要: 実行中なら次のコミットの前で止まるよう要求し、実行中の検証タスクを終了させる。
   * 3. 実装理由: 実行中の中止はまずタスクを終了して PAUSED_USER へ遷移する規則（docs/domain.md 4.1）のため。
   */
  requestPause(): void {
    if (!this.busy) return;
    this.pauseRequested = true;
    this.abortController?.abort();
  }

  /**
   * 1. 処理名: 変更を取り込んでやり直す
   * 2. 処理概要: 作業ツリーの変更（指定ファイルのみも可）をステージし、元のメタデータ（またはその編集）で
   *    当該コミットを作り直して再検証する。作り直したコミットは手動修正済みとなり、後続へ波及する。
   * 3. 実装理由: 検証失敗時の Amend & Retry とメタデータ編集付きやり直し（docs/specs/replay-and-intervention.md 3.1）のため。
   * @param options ステージするファイルとメタデータ編集
   */
  async retryWithChanges(options: RetryOptions = {}): Promise<void> {
    await this.exclusive(async () => {
      const { runtime, current } = await this.prepareIntervention();
      const tree = await runtime.repo.stageAndWriteTree(options.files ?? null);
      const manual: ManualCommitOverride = {
        tree,
        edit: options.edit ?? null,
        conflictResolved: current.manual?.conflictResolved ?? false,
      };
      const result = expectPlanned(await runtime.planner.step(current.origSha, toOverride(manual)));
      const paused = await this.handlePlanned(
        runtime,
        current.replayIndex - 1,
        result,
        manual,
        current.verifyAttempt + 1,
      );
      if (!paused) await this.runLoop();
    });
  }

  /**
   * 1. 処理名: 検証のみ再実行
   * 2. 処理概要: コミットを作り直さずに、作業ツリーを当該コミットの断面へ戻して検証を再実行する。
   * 3. 実装理由: 一時的な環境要因や外部スクリプト側の修正後に検証だけをやり直すため。
   */
  async rerunVerification(): Promise<void> {
    await this.exclusive(async () => {
      const { runtime, current } = await this.prepareIntervention();
      const result = expectPlanned(await runtime.planner.step(current.origSha, toOverride(current.manual)));
      const paused = await this.enterVerification(
        runtime,
        current.replayIndex - 1,
        result,
        current.manual,
        current.verifyAttempt + 1,
      );
      if (!paused) await this.runLoop();
    });
  }

  /**
   * 1. 処理名: 検証をスキップして続行
   * 2. 処理概要: 作業ツリーを清掃し、当該コミットを検証スキップとして確定して次へ進む。
   * 3. 実装理由: 確認ダイアログを経た明示操作でのみ検証を飛ばすため（docs/specs/replay-and-intervention.md 3.1）。
   */
  async skipVerification(): Promise<void> {
    await this.exclusive(async () => {
      this.expectState('PAUSED_VERIFY_FAILED');
      const runtime = await this.ensureRuntime();
      const current = this.current;
      const result = expectPlanned(await runtime.planner.step(current.origSha, toOverride(current.manual)));
      await runtime.writer.flush();
      if (current.newSha !== null) await runtime.repo.checkoutDetached(current.newSha);
      await runtime.repo.clean(this.session.verification.cleanMode);
      await this.confirm(runtime, result, current.manual, 'skipped_by_user', current.verifyAttempt);
      await this.runLoop();
    });
  }

  /**
   * 1. 処理名: 解消済みとしてコミット＆続行
   * 2. 処理概要: 衝突候補ファイルの残存とコンフリクトマーカーを確認し、作業ツリーの内容で当該コミットを確定して続ける。
   * 3. 実装理由: 未解消のまま確定することを防ぎつつ、外部エディタでの解消結果を取り込むため
   *    （docs/specs/replay-and-intervention.md 3.2・5章）。
   * @param options 強制確定の指定
   */
  async resolveConflict(options: ResolveOptions = {}): Promise<void> {
    await this.exclusive(async () => {
      this.expectState('PAUSED_CONFLICT');
      const runtime = await this.ensureRuntime();
      const current = this.current;
      await this.assertHead(runtime, current.expectedHead);
      await this.assertResolved(runtime, options.force === true);
      const tree = await runtime.repo.stageAndWriteTree(null);
      const manual: ManualCommitOverride = { tree, edit: null, conflictResolved: true };
      const result = expectPlanned(await runtime.planner.step(current.origSha, toOverride(manual)));
      await this.ensureReplaying();
      const paused = await this.handlePlanned(runtime, current.replayIndex - 1, result, manual, 1);
      if (!paused) await this.runLoop();
    });
  }

  /**
   * 1. 処理名: 当該コミット断面への復旧
   * 2. 処理概要: 検証失敗中は当該コミットを、コンフリクト中は衝突・コンフリクトの展開をやり直し、
   *    HEAD と作業ツリーを停止時の状態へ戻す。
   * 3. 実装理由: 手動介入中に誤って commit やブランチ切替をした場合の復旧操作（docs/specs/replay-and-intervention.md 5章）のため。
   */
  async recoverHead(): Promise<void> {
    await this.exclusive(async () => {
      this.expectState('PAUSED_VERIFY_FAILED', 'PAUSED_CONFLICT');
      const runtime = await this.ensureRuntime();
      const current = this.current;
      if (this.session.state === 'PAUSED_VERIFY_FAILED') {
        await runtime.repo.checkoutDetached(current.newSha as Sha);
        await runtime.repo.clean(this.session.verification.cleanMode);
        return;
      }
      const result = await runtime.planner.step(current.origSha);
      if (result.kind !== 'conflict' && result.kind !== 'collision') throw new Error('コンフリクトを再現できません');
      const expectedHead = await this.materializePause(runtime, result);
      await this.deps.workspace.store.update((session) =>
        withReplay(session, { current: { ...current, expectedHead } }),
      );
    });
  }

  /**
   * 1. 処理名: 作業ツリーの変更一覧
   * 2. 処理概要: 出力リポジトリの変更ファイル（未追跡を含む、.gitignore 対象を除く）を返す。
   * 3. 実装理由: 手動介入中にステージ対象ファイルのチェックリストを表示するため。
   * @returns 変更一覧
   */
  worktreeChanges(): Promise<WorktreeChange[]> {
    return new OutputRepo(this.deps.git, this.deps.workspace.layout.outputRepo).status();
  }

  /**
   * 1. 処理名: セッションの中止
   * 2. 処理概要: 停止中または最終化待ちのセッションを ABORTED にする。
   * 3. 実装理由: 結果に問題がある場合に中止して再計画できるようにするため（docs/domain.md 4.1）。
   */
  async abort(): Promise<void> {
    await this.exclusive(async () => {
      this.expectState(...PAUSED_STATES, 'READY_TO_FINALIZE');
      await this.closeRuntime();
      await this.deps.workspace.store.transition('ABORTED');
    });
  }

  /**
   * 1. 処理名: リセットして再計画
   * 2. 処理概要: 出力リポジトリと commit-map.jsonl を破棄・再初期化して PLANNING へ戻す（実行ログは保持する）。
   * 3. 実装理由: 中止・失敗・完了したセッションをレシピから作り直すため（docs/domain.md 4.1）。
   */
  async resetToPlanning(): Promise<void> {
    await this.exclusive(async () => {
      this.expectState('ABORTED', 'FAILED', 'COMPLETED');
      const { git, workspace } = this.deps;
      const { store } = workspace;
      await this.closeRuntime();
      if (this.session.lastError?.stage === 'initializing') {
        await store.transition('PLANNING', { context: { mirrorReady: false } });
        return;
      }
      await resetReplayOutput(git, workspace);
    });
  }

  /**
   * 1. 処理名: 最終化
   * 2. 処理概要: ブランチ・タグの付け替えと旧オブジェクトの除去を行い、完了サマリを記録して COMPLETED にする。
   *    失敗した場合は失敗段階 finalizing で FAILED にする（最終化の再実行が可能）。
   * 3. 実装理由: 全コミット確定後の明示操作でのみ最終化する規則（docs/domain.md 4.1）のため。
   */
  async finalize(): Promise<void> {
    await this.exclusive(async () => {
      this.expectState('READY_TO_FINALIZE', 'FAILED');
      if (this.session.state === 'FAILED' && this.session.lastError?.stage !== 'finalizing')
        throw new ReplayError('INVALID_STATE', '最終化で失敗したセッションだけを最終化し直せます');
      const { git, workspace } = this.deps;
      const { store, layout, logger } = workspace;
      await this.closeRuntime();
      await store.transition('FINALIZING', { patch: (session) => ({ ...session, lastError: null }) });
      try {
        const result = await finalizeOutput({
          git,
          layout,
          logger,
          recipe: this.session.recipe,
          defaultBranch: this.session.source.defaultBranch,
          cleanMode: this.session.verification.cleanMode,
          integrationRefs: this.session.replay?.integrationRefs ?? [],
        });
        await store.transition('COMPLETED', { patch: (session) => ({ ...session, result }) });
      } catch (error) {
        const message = (error as Error).message;
        await logger.append({ kind: 'app', level: 'error', message: `最終化に失敗しました: ${message}` });
        await store.transition('FAILED', {
          patch: (session) => ({
            ...session,
            lastError: { code: 'FINALIZE_FAILED', message, stage: 'finalizing', at: this.deps.now().toISOString() },
          }),
        });
        throw error;
      }
    });
  }

  /**
   * 1. 処理名: サービスの終了
   * 2. 処理概要: 常駐している git プロセスを終了する。
   * 3. 実装理由: ワークスペースを閉じるときにプロセス・ファイルロックを残さないため。
   */
  async dispose(): Promise<void> {
    await this.closeRuntime();
  }

  /**
   * 1. 処理名: 排他実行
   * 2. 処理概要: 他の操作が実行中なら BUSY とし、そうでなければ操作を実行する。
   * 3. 実装理由: 出力リポジトリとセッションを同時に変更する操作を防ぐため。
   * @param task 操作
   */
  private async exclusive(task: () => Promise<void>): Promise<void> {
    if (this.busy) throw new ReplayError('BUSY', '他の操作を実行中です');
    this.busy = true;
    try {
      await task();
    } finally {
      this.busy = false;
      this.pauseRequested = false;
    }
  }

  /**
   * 1. 処理名: 状態の確認
   * 2. 処理概要: 現在の状態が指定のいずれかでなければ INVALID_STATE とする。
   * 3. 実装理由: 操作できない状態での要求を、状態を変えずに拒否するため。
   * @param states 許可する状態
   */
  private expectState(...states: SessionState[]): void {
    if (!states.includes(this.session.state)) {
      throw new ReplayError('INVALID_STATE', `状態 ${this.session.state} ではこの操作を実行できません`);
    }
  }

  /**
   * 1. 処理名: 開始前の Dry-Run
   * 2. 処理概要: レシピの検証と Dry-Run を行い、エラー・ブロックがあれば開始を拒否する。対象コミット数を返す。
   * 3. 実装理由: 無効なレシピ・エラー重大度の警告があるままリプレイを始めないため。
   * @returns 対象コミット数
   */
  private async checkedDryRun(): Promise<number> {
    try {
      const { git, workspace, integration } = this.deps;
      const result = await new PlanService({
        git,
        workspace,
        ...(integration ? { predictIntegration: integration.addPrediction.bind(integration) } : {}),
      }).dryRun();
      if (result.blocked) {
        const codes = result.warnings.filter((warning) => warning.severity === 'error').map((warning) => warning.code);
        throw new ReplayError(
          'PLAN_BLOCKED',
          result.integrationError ?? 'Dry-Run にエラーがあるためリプレイを開始できません',
          codes,
        );
      }
      return result.totals.commits;
    } catch (error) {
      if (!(error instanceof PlanError)) throw error;
      throw new ReplayError(
        'INVALID_RECIPE',
        error.message,
        error.errors.map((item) => item.message),
      );
    }
  }

  /**
   * 1. 処理名: 実行環境の確保
   * 2. 処理概要: 実行環境がなければ準備する（確定記録から計画器を復元する）。
   * 3. 実装理由: アプリ再起動後の操作でも、確定済み地点から続きを処理できるようにするため。
   * @returns 実行環境
   */
  private async ensureRuntime(): Promise<ReplayRuntime> {
    this.runtime ??= await ReplayRuntime.open(this.deps.git, this.deps.workspace.layout, this.session.recipe);
    return this.runtime;
  }

  /**
   * 1. 処理名: 実行環境の終了
   * 2. 処理概要: 実行環境があれば終了して破棄する。
   * 3. 実装理由: 中止・再計画・最終化の前に常駐プロセスを止めるため。
   */
  private async closeRuntime(): Promise<void> {
    const runtime = this.runtime;
    this.runtime = null;
    await runtime?.close();
  }

  /**
   * 1. 処理名: 処理ループ
   * 2. 処理概要: 未確定のコミットをリプレイ順に処理し、一時停止・全コミット確定で戻る。想定外のエラーでは
   *    PAUSED_USER へ退避してエラーを記録する。
   * 3. 実装理由: 開始・再開・手動介入後の続行を同じ処理で行うため。
   */
  private async runLoop(): Promise<void> {
    const runtime = await this.ensureRuntime();
    try {
      await this.ensureReplaying();
      let from = 0;
      for (;;) {
        if (this.pauseRequested) {
          await this.pauseByUser();
          return;
        }
        const index = runtime.nextIndex(from);
        if (index === null) {
          await this.readyToFinalize(runtime);
          return;
        }
        from = index + 1;
        if (await this.processCommit(runtime, index)) return;
      }
    } catch (error) {
      await this.escape(error as Error);
      throw error;
    }
  }

  /**
   * 1. 処理名: REPLAYING への遷移
   * 2. 処理概要: 停止状態から続行するときに REPLAYING へ遷移する（停止情報は消す）。
   * 3. 実装理由: 手動介入後の続行・再開で状態遷移を1か所にまとめるため。
   */
  private async ensureReplaying(): Promise<void> {
    if (this.session.state === 'REPLAYING') return;
    await this.deps.workspace.store.transition('REPLAYING', {
      patch: (session) => withReplay(session, { pause: null }),
    });
  }

  /**
   * 1. 処理名: 想定外エラーからの退避
   * 2. 処理概要: エラーを実行ログへ記録し、処理中の状態なら PAUSED_USER へ退避する。
   * 3. 実装理由: git の失敗などで処理が止まっても、確定済み地点から再開できる状態に保つため。
   * @param error 発生したエラー
   */
  private async escape(error: Error): Promise<void> {
    const { store, logger } = this.deps.workspace;
    await logger.append({ kind: 'app', level: 'error', message: `リプレイを中断しました: ${error.message}` });
    if (store.current.state !== 'REPLAYING' && store.current.state !== 'VERIFYING') return;
    const at = this.deps.now().toISOString();
    await store.transition('PAUSED_USER', {
      patch: (session) => ({
        ...withReplay(session, { pause: { reason: 'user', recoveredFromCrash: false, at } }),
        lastError: { code: 'REPLAY_ERROR', message: error.message, at },
      }),
    });
  }

  /**
   * 1. 処理名: ユーザー一時停止
   * 2. 処理概要: PAUSED_USER へ遷移する（処理中のコミットの手動確定内容は保持する）。
   * 3. 実装理由: 一時停止の要求・検証タスクの中断で停止するため。
   */
  private async pauseByUser(): Promise<void> {
    const at = this.deps.now().toISOString();
    await this.deps.workspace.store.transition('PAUSED_USER', {
      patch: (session) => withReplay(session, { pause: { reason: 'user', recoveredFromCrash: false, at } }),
    });
  }

  /**
   * 1. 処理名: 最終化待ちへの遷移
   * 2. 処理概要: 全コミット確定後に READY_TO_FINALIZE へ遷移する。
   * 3. 実装理由: 自動では最終化せず、結果の確認を待つため（docs/domain.md 4.1）。
   * @param runtime 確定した A の履歴
   */
  private async readyToFinalize(runtime: ReplayRuntime): Promise<void> {
    this.abortController = new AbortController();
    let integrationRefs: RefMapEntry[];
    try {
      integrationRefs = (await this.deps.integration?.replay(runtime.records, this.abortController.signal)) ?? [];
    } catch (error) {
      if (!this.pauseRequested) throw error;
      await this.pauseByUser();
      return;
    } finally {
      this.abortController = null;
    }
    const finishedAt = this.deps.now().toISOString();
    await this.deps.workspace.store.transition('READY_TO_FINALIZE', {
      patch: (session) =>
        withReplay(session, {
          finishedAt,
          current: null,
          pause: null,
          ...(integrationRefs.length ? { integrationRefs } : {}),
        }),
    });
  }

  /**
   * 1. 処理名: 1コミットの処理
   * 2. 処理概要: コミットを計画し、結果に応じて保留・停止・確定（検証）する。処理中のコミットに手動確定内容があれば使う。
   * 3. 実装理由: リプレイ処理フロー（docs/specs/replay-and-intervention.md 第2節）を1コミット単位で行うため。
   * @param runtime 実行環境
   * @param index リプレイ順の位置
   * @returns 停止したら true
   */
  private async processCommit(runtime: ReplayRuntime, index: number): Promise<boolean> {
    const sha = runtime.order[index] as Sha;
    const current = this.session.replay?.current;
    const manual = current?.origSha === sha ? current.manual : null;
    const result = await runtime.planner.step(sha, toOverride(manual));
    if (result.kind === 'deferred') return false;
    if (result.kind === 'planned') return this.handlePlanned(runtime, index, result, manual, 1);
    await this.pauseConflict(runtime, index, result);
    return true;
  }

  /**
   * 1. 処理名: 計画済みコミットの処理
   * 2. 処理概要: 新しいオブジェクトを書き込み、検証対象なら検証へ進む。対象外なら確定し、手動確定したコミットは
   *    HEAD と作業ツリーをそのコミットへ合わせる。
   * 3. 実装理由: 検証対象でないコミットは作業ツリーへ展開せずに確定し、処理を速くするため（ADR 0002）。
   * @param runtime 実行環境
   * @param index リプレイ順の位置
   * @param result 計画結果
   * @param manual 手動確定の内容
   * @param attempt 検証試行回数
   * @returns 停止したら true
   */
  private async handlePlanned(
    runtime: ReplayRuntime,
    index: number,
    result: Planned,
    manual: ManualCommitOverride | null,
    attempt: number,
  ): Promise<boolean> {
    await runtime.writer.flush();
    const producing = result.commits.find(producesCommit);
    const config = this.session.verification;
    if (producing && isVerificationTarget(producing, config)) {
      return this.enterVerification(runtime, index, result, manual, attempt);
    }
    const verification = config.tasks.some((task) => task.enabled) ? 'not_target' : 'no_tasks';
    await this.confirm(runtime, result, manual, verification, 0);
    if (manual) {
      if (producing?.newSha) await runtime.repo.setHead(producing.newSha);
      await runtime.repo.clean(config.cleanMode);
    }
    return false;
  }

  /**
   * 1. 処理名: 検証の開始
   * 2. 処理概要: VERIFYING へ遷移し、新しいコミットを作業ツリーへ展開して検証する。
   * 3. 実装理由: 検証対象コミットの断面で検証タスクを実行するため。
   * @param runtime 実行環境
   * @param index リプレイ順の位置
   * @param result 計画結果
   * @param manual 手動確定の内容
   * @param attempt 検証試行回数
   * @returns 停止したら true
   */
  private async enterVerification(
    runtime: ReplayRuntime,
    index: number,
    result: Planned,
    manual: ManualCommitOverride | null,
    attempt: number,
  ): Promise<boolean> {
    const producing = result.commits.find(producesCommit) as Planned['commits'][number];
    const newSha = producing.newSha as Sha;
    const current: CurrentCommitContext = {
      origSha: runtime.order[index] as Sha,
      replayIndex: index + 1,
      phase: 'verifying',
      newSha,
      expectedHead: newSha,
      squashGroup: result.commits.length > 1 ? result.commits.map((commit) => commit.origSha) : null,
      verifyAttempt: attempt,
      manual,
    };
    await this.deps.workspace.store.transition('VERIFYING', {
      patch: (session) => withReplay(session, { current, pause: null }),
    });
    await runtime.repo.checkoutDetached(newSha);
    return this.verifyCurrent(runtime, result, current);
  }

  /**
   * 1. 処理名: 処理中コミットの検証
   * 2. 処理概要: 作業ツリーを清掃して検証タスクを実行する。成功なら清掃して確定し、失敗なら PAUSED_VERIFY_FAILED、
   *    ユーザー中断なら PAUSED_USER へ遷移する。
   * 3. 実装理由: 検証の成否による遷移と作業ツリー汚染防止（docs/specs/verification-tasks.md 第4節）を行うため。
   * @param runtime 実行環境
   * @param result 計画結果
   * @param current 処理中コミット
   * @returns 停止したら true
   */
  private async verifyCurrent(
    runtime: ReplayRuntime,
    result: Planned,
    current: CurrentCommitContext,
  ): Promise<boolean> {
    const { verification } = this.session;
    const { store, layout } = this.deps.workspace;
    await runtime.repo.clean(verification.cleanMode);
    const parsed = await runtime.readCommit(current.origSha);
    this.abortController = new AbortController();
    // ループの確認からここまでの間に届いた一時停止の要求も、タスクを起動せずに反映する
    if (this.pauseRequested) this.abortController.abort();
    const outcome = await this.verifier.run(
      verification,
      {
        workspaceDir: layout.root,
        workRepoDir: layout.outputRepo,
        scriptDir: layout.scriptDir,
        origSha: current.origSha,
        newSha: current.newSha,
        origCommitDate: parsed.committer.date,
        origAuthorName: parsed.author.name,
        origAuthorEmail: parsed.author.email,
        replayIndex: current.replayIndex,
        replayTotal: runtime.order.length,
      },
      current.verifyAttempt,
      this.abortController.signal,
    );
    this.abortController = null;
    if (outcome.kind === 'failed') {
      if (outcome.killedByUser) await this.pauseByUser();
      else await this.pauseVerifyFailed(outcome);
      return true;
    }
    await runtime.repo.clean(verification.cleanMode);
    await this.confirm(runtime, result, current.manual, 'passed', current.verifyAttempt);
    await store.transition('REPLAYING');
    return false;
  }

  /**
   * 1. 処理名: 検証失敗での停止
   * 2. 処理概要: 失敗したタスクと終了コードを停止情報として PAUSED_VERIFY_FAILED へ遷移する（作業ツリーは清掃しない）。
   * 3. 実装理由: 失敗した断面のまま手動修正を待つため（docs/specs/verification-tasks.md 第4節）。
   * @param failed 検証の失敗結果
   */
  private async pauseVerifyFailed(failed: Extract<VerificationOutcome, { kind: 'failed' }>): Promise<void> {
    const at = this.deps.now().toISOString();
    await this.deps.workspace.store.transition('PAUSED_VERIFY_FAILED', {
      patch: (session) =>
        withReplay(session, {
          pause: {
            reason: 'verify_failed',
            taskId: failed.taskId,
            taskName: failed.taskName,
            exitCode: failed.exitCode,
            timedOut: failed.timedOut,
            killedByUser: false,
            at,
          },
        }),
    });
  }

  /**
   * 1. 処理名: コミットの確定
   * 2. 処理概要: 確定記録を追記し、確定件数を更新して処理中コミットを消す。
   * 3. 実装理由: 1コミット確定ごとに commit-map.jsonl と session.json を永続化するため（ADR 0002）。
   * @param runtime 実行環境
   * @param result 計画結果
   * @param manual 手動確定の内容
   * @param verification 検証結果
   * @param attempts 検証試行回数
   */
  private async confirm(
    runtime: ReplayRuntime,
    result: Planned,
    manual: ManualCommitOverride | null,
    verification: CommitVerificationResult,
    attempts: number,
  ): Promise<void> {
    const replay = this.session.replay as ReplayProgress;
    await runtime.confirm(
      result.commits,
      {
        ruleTreeSha: result.ruleTree,
        manuallyModified: manual !== null,
        conflictResolved: manual?.conflictResolved ?? false,
        verification,
        verifyAttempts: attempts,
        recipeRevision: replay.recipeRevision,
      },
      this.deps.now().toISOString(),
    );
    await this.deps.workspace.store.recordReplayProgress(runtime.records.length);
  }

  /**
   * 1. 処理名: コンフリクト・パス衝突での停止
   * 2. 処理概要: コンフリクト（またはパス衝突の候補）を作業ツリーへ展開し、PAUSED_CONFLICT へ遷移する。
   * 3. 実装理由: 自動上書きせず、外部エディタでの解消を待つため（docs/specs/replay-and-intervention.md 第2節）。
   * @param runtime 実行環境
   * @param index リプレイ順の位置
   * @param result 停止の計画結果
   */
  private async pauseConflict(runtime: ReplayRuntime, index: number, result: PauseResult): Promise<void> {
    const expectedHead = await this.materializePause(runtime, result);
    const at = this.deps.now().toISOString();
    const current: CurrentCommitContext = {
      origSha: runtime.order[index] as Sha,
      replayIndex: index + 1,
      phase: 'building',
      newSha: null,
      expectedHead,
      squashGroup: null,
      verifyAttempt: 0,
      manual: null,
    };
    const pause: PauseInfo =
      result.kind === 'conflict'
        ? { reason: 'conflict', kind: 'merge_conflict', files: result.files, collisions: [], at }
        : {
            reason: 'conflict',
            kind: 'path_collision',
            files: result.collisions.map((collision) => collision.path),
            collisions: result.collisions,
            at,
          };
    await this.deps.workspace.store.transition('PAUSED_CONFLICT', {
      patch: (session) => withReplay(session, { current, pause }),
    });
  }

  /**
   * 1. 処理名: 停止内容の作業ツリーへの展開
   * 2. 処理概要: 第1親をチェックアウトして清掃し、コンフリクト入りのツリー（パス衝突では先頭候補のツリー）を
   *    展開する。パス衝突の残りの候補は `<衝突先>.histforge-conflict-<n>` として置く。
   * 3. 実装理由: 外部エディタで解消できる状態を作り、停止時の HEAD を記録するため。
   * @param runtime 実行環境
   * @param result 停止の計画結果
   * @returns 停止時の HEAD
   */
  private async materializePause(runtime: ReplayRuntime, result: PauseResult): Promise<Sha | null> {
    const { repo, writer } = runtime;
    await writer.flush();
    const [firstParent] = result.parents;
    if (firstParent !== undefined) await repo.checkoutDetached(firstParent);
    await repo.clean(this.session.verification.cleanMode);
    await repo.readTreeIntoWorktree(result.kind === 'conflict' ? result.tree : result.ruleTree);
    if (result.kind === 'collision') await this.writeCollisionCandidates(repo, result);
    return repo.headSha();
  }

  /**
   * 1. 処理名: 衝突候補の展開
   * 2. 処理概要: 各衝突先について、作業ツリーに置かれなかった候補（ディレクトリと衝突した場合は全候補）を
   *    元パス順に `<衝突先>.histforge-conflict-<n>` として書き出す。
   * 3. 実装理由: 自動上書きせず、すべての候補を外部エディタで見比べて整理できるようにするため。
   * @param repo 出力リポジトリ
   * @param result パス衝突の計画結果
   */
  private async writeCollisionCandidates(
    repo: OutputRepo,
    result: Extract<StepResult, { kind: 'collision' }>,
  ): Promise<void> {
    for (const collision of result.collisions) {
      const candidates = result.files
        .filter((file) => file.path === collision.path)
        .sort((a, b) => (a.origPath < b.origPath ? -1 : 1));
      const shadowedByDirectory = collision.sources.some(
        (source) => !candidates.some((file) => file.origPath === source),
      );
      const rest = shadowedByDirectory ? candidates : candidates.slice(1);
      for (const [n, file] of rest.entries()) {
        await repo.writeBlobToWorktree(collisionCandidatePath(collision.path, n + 1), file.sha);
      }
    }
  }

  /**
   * 1. 処理名: 検証失敗時の介入準備
   * 2. 処理概要: 検証失敗の一時停止中であることと HEAD の一致を確かめ、実行環境と処理中コミットを返す。
   * 3. 実装理由: やり直し・検証再実行に共通する前提確認を1か所にまとめるため。
   * @returns 実行環境と処理中コミット
   */
  private async prepareIntervention(): Promise<InterventionTarget> {
    this.expectState('PAUSED_VERIFY_FAILED');
    const runtime = await this.ensureRuntime();
    const current = this.current;
    await this.assertHead(runtime, current.expectedHead);
    return { runtime, current };
  }

  /**
   * 1. 処理名: HEAD 不整合の確認
   * 2. 処理概要: HEAD がブランチを指している、または停止時の HEAD と異なる場合は HEAD_MISMATCH とする。
   * 3. 実装理由: 手動介入中の誤った commit・ブランチ切替を検知し、誤った断面で確定しないため。
   * @param runtime 実行環境
   * @param expected 停止時の HEAD
   */
  private async assertHead(runtime: ReplayRuntime, expected: Sha | null): Promise<void> {
    const onBranch = expected !== null && (await runtime.repo.isHeadOnBranch());
    if (onBranch || (await runtime.repo.headSha()) !== expected) {
      throw new ReplayError(
        'HEAD_MISMATCH',
        '出力リポジトリの HEAD が停止時と異なります。当該コミット断面へ復旧してください',
      );
    }
  }

  /**
   * 1. 処理名: 解消済みの確認
   * 2. 処理概要: 衝突候補ファイルが残っていれば常に、コンフリクトマーカーが残っていれば強制指定がない限り
   *    CONFLICT_UNRESOLVED とする。
   * 3. 実装理由: 未解消のまま確定することをブロックするため（docs/specs/replay-and-intervention.md 5章）。
   * @param runtime 実行環境
   * @param force コンフリクトマーカーが残っていても確定する
   */
  private async assertResolved(runtime: ReplayRuntime, force: boolean): Promise<void> {
    const pause = this.session.replay?.pause;
    const leftovers = (await runtime.repo.status()).filter((change) => isCollisionCandidate(change.path));
    if (leftovers.length > 0) {
      throw new ReplayError(
        'CONFLICT_UNRESOLVED',
        '衝突候補ファイルが残っています',
        leftovers.map((change) => change.path),
      );
    }
    if (force || pause?.reason !== 'conflict') return;
    const marked: string[] = [];
    for (const file of pause.files) {
      const content = await runtime.repo.readWorktreeFile(file);
      if (content !== null && hasConflictMarkers(content)) marked.push(file);
    }
    if (marked.length > 0) throw new ReplayError('CONFLICT_UNRESOLVED', 'コンフリクトマーカーが残っています', marked);
  }
}
