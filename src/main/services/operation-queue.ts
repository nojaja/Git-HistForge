/** キューで実行した操作の、開始と完了の通知。 */
export interface QueuedOperation<T> {
  /** 操作が完了した、または開始の合図があった時点で解決する（開始前の失敗は拒否される）。 */
  started: Promise<void>;
  /** 操作の完了。 */
  done: Promise<T>;
}

/**
 * 1. 処理名: 変更操作のキュー
 * 2. 処理概要: 変更系の操作を1つずつ順に実行する。時間のかかる操作は、開始の合図（状態の遷移など）があった時点で
 *    次の操作へ順番を譲る。
 * 3. 実装理由: GUI（IPC）と MCP の変更操作が、状態確認と状態遷移の間に割り込まないようにするため
 *    （docs/specs/mcp-interface.md 5.1）。リプレイなどの長時間処理が終わるまで一時停止・中止を待たせないよう、
 *    長時間処理は開始した時点で順番を譲る。
 */
export class OperationQueue {
  private tail: Promise<void> = Promise.resolve();

  /**
   * 1. 処理名: 短い操作の実行
   * 2. 処理概要: 前の操作が順番を譲るのを待ってから実行し、完了するまで順番を保持する。
   * 3. 実装理由: レシピ保存などの短い変更操作を直列化するため。
   * @param operation 操作
   * @returns 操作の結果
   */
  run<T>(operation: () => Promise<T>): Promise<T> {
    return this.launch(operation, null).done;
  }

  /**
   * 1. 処理名: 長時間処理の実行
   * 2. 処理概要: 前の操作が順番を譲るのを待ってから実行し、合図（startedSignal が返す Promise の解決）または完了の
   *    早い方で順番を譲る。合図は操作の実行を始めた直後に作る。
   * 3. 実装理由: リプレイ・最終化・取り込みを、開始前の確認が終わった時点で後続の操作（一時停止・参照）へ開放するため。
   * @param operation 操作
   * @param startedSignal 開始の合図を作る関数（null なら完了まで保持）
   * @returns 開始と完了の通知
   */
  launch<T>(operation: () => Promise<T>, startedSignal: (() => Promise<void>) | null): QueuedOperation<T> {
    let release: () => void = () => undefined;
    const turn = new Promise<void>((resolve) => {
      release = resolve;
    });
    const previous = this.tail;
    this.tail = previous.then(() => turn);
    let done: Promise<T> = Promise.resolve() as Promise<T>;
    const started = new Promise<void>((resolveStarted, rejectStarted) => {
      done = previous.then(() => {
        // 合図は操作より先に購読し、同期的な例外も拒否として扱う
        const signal = startedSignal?.();
        const running = Promise.resolve().then(operation);
        running.then(
          () => {
            resolveStarted();
            release();
          },
          (error: unknown) => {
            // 合図の後の失敗では started は解決済みのため、done だけで伝わる
            rejectStarted(error);
            release();
          },
        );
        void signal?.then(() => {
          resolveStarted();
          release();
        });
        return running;
      });
    });
    // 呼び出し側が一方だけを待つ場合に、もう一方の拒否が未処理にならないようにする
    started.catch(() => undefined);
    return { started, done };
  }
}
