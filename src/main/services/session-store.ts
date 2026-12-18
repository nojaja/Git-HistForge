import type { SessionFile, SessionState } from '@shared/types';
import { assertTransition, type TransitionContext } from '../domain/session-state';
import type { ExecutionLogger } from '../infra/execution-logger';
import { writeJsonAtomic } from '../infra/json-file';

/** 状態遷移のオプション。 */
export interface TransitionOptions {
  /** 遷移と同時に反映する変更。 */
  patch?: (session: SessionFile) => SessionFile;
  /** 遷移条件の判定材料（ミラーの有無等。失敗段階は lastError から補う）。 */
  context?: TransitionContext;
  note?: string;
}

/** セッションの変更を受け取るリスナー。 */
export type SessionListener = (session: SessionFile) => void;

/**
 * 1. 処理名: セッション保存器
 * 2. 処理概要: セッションをメモリに保持し、永続化が必要な変更と状態遷移をアトミックに書き込む。
 *    状態遷移は遷移規則で検査し、実行ログへ state イベントを記録する。書き込みは呼び出し順に直列化する。
 * 3. 実装理由: 状態遷移規則（docs/domain.md 第4節）の検査と永続化を1か所にまとめ、不正な遷移や書き込みの競合を防ぐため。
 */
export class SessionStore {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<SessionListener>();

  /**
   * 1. 処理名: セッション保存器の生成
   * 2. 処理概要: 保存先・初期セッション・実行ログ・時刻の取得方法を保持する。
   * 3. 実装理由: 作成時と再開時で同じ保存器を使うため。
   * @param path session.json のパス
   * @param session 現在のセッション
   * @param logger 実行ログ
   * @param now 現在時刻の取得
   */
  constructor(
    private readonly path: string,
    private session: SessionFile,
    private readonly logger: ExecutionLogger,
    private readonly now: () => Date,
  ) {}

  /**
   * 1. 処理名: 現在のセッション
   * 2. 処理概要: メモリ上の最新のセッションを返す。
   * 3. 実装理由: 各サービスが最新の状態・レシピ・進捗を参照するため。
   * @returns 現在のセッション
   */
  get current(): SessionFile {
    return this.session;
  }

  /**
   * 1. 処理名: セッションの保存
   * 2. 処理概要: 現在のセッションをそのまま書き込む。
   * 3. 実装理由: 作成直後の初回保存に使うため。
   * @returns 保存完了
   */
  save(): Promise<void> {
    return this.enqueue(async () => {
      await writeJsonAtomic(this.path, this.session);
      this.notify();
    });
  }

  /**
   * 1. 処理名: セッションの変更
   * 2. 処理概要: 変更を反映し、更新時刻を付けて書き込む。
   * 3. 実装理由: レシピ保存など状態を変えない変更を永続化するため。
   * @param change 変更内容
   * @returns 変更後のセッション
   */
  update(change: (session: SessionFile) => SessionFile): Promise<SessionFile> {
    return this.enqueue(async () => {
      const next = { ...change(this.session), updatedAt: this.now().toISOString() };
      await writeJsonAtomic(this.path, next);
      this.session = next;
      this.notify();
      return next;
    });
  }

  /**
   * 1. 処理名: 確定済みのリプレイ進捗の反映
   * 2. 処理概要: commit-map.jsonl への追記が完了した時点の件数をメモリに反映して通知する。
   * 3. 実装理由: 確定件数はログから復元できるため、コミットごとの session.json の保存を省ける。
   * @param confirmedCount 確定ログのレコード数
   * @returns 通知完了
   */
  recordReplayProgress(confirmedCount: number): Promise<void> {
    return this.enqueue(() => {
      const { replay } = this.session;
      if (replay === null) throw new Error('リプレイの進行情報がありません');
      this.session = {
        ...this.session,
        replay: { ...replay, confirmedCount, current: null },
        updatedAt: this.now().toISOString(),
      };
      this.notify();
    });
  }

  /**
   * 1. 処理名: 状態遷移
   * 2. 処理概要: 遷移規則を検査してから状態と変更を反映して書き込み、実行ログへ state イベントを記録する。
   * 3. 実装理由: すべての状態変化を規則どおりに行い、ログから経緯を追えるようにするため。
   * @param to 遷移先
   * @param options 遷移のオプション
   * @returns 遷移後のセッション
   */
  transition(to: SessionState, options: TransitionOptions = {}): Promise<SessionFile> {
    return this.enqueue(async () => {
      const from = this.session.state;
      assertTransition(from, to, { failureStage: this.session.lastError?.stage, ...options.context });
      const at = this.now().toISOString();
      const patched = options.patch ? options.patch(this.session) : this.session;
      const next: SessionFile = { ...patched, state: to, stateChangedAt: at, updatedAt: at };
      await writeJsonAtomic(this.path, next);
      this.session = next;
      this.notify();
      await this.logger.append({ kind: 'state', from, to, ...(options.note ? { note: options.note } : {}) });
      return next;
    });
  }

  /**
   * 1. 処理名: 変更の購読
   * 2. 処理概要: セッションの保存または進捗の更新時に呼ばれるリスナーを登録する。
   * 3. 実装理由: 操作の入口（GUI・MCP）にかかわらず、状態の変化を画面へ通知するため。
   * @param listener 最新のセッションを受け取るリスナー
   * @returns 購読を解除する関数
   */
  subscribe(listener: SessionListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * 1. 処理名: 変更の通知
   * 2. 処理概要: 登録されたリスナーへ現在のセッションを渡す。リスナーの例外は無視する。
   * 3. 実装理由: 通知先の不具合で保存処理を失敗させないため。
   */
  private notify(): void {
    for (const listener of this.listeners) {
      try {
        listener(this.session);
      } catch {
        // 通知先の例外は保存結果に影響させない
      }
    }
  }

  /**
   * 1. 処理名: 処理の直列化
   * 2. 処理概要: 前の処理の完了後に処理を実行する。失敗しても後続は実行する。
   * 3. 実装理由: 並行した保存で古い内容が後から書き込まれることを防ぐため。
   * @param task 実行する処理
   * @returns 処理結果
   */
  private enqueue<T>(task: () => T | Promise<T>): Promise<T> {
    const run = this.queue.then(task);
    this.queue = run.catch(() => undefined);
    return run;
  }
}
