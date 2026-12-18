import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';

/** 応答待ちの要求。 */
interface PendingRequest<T> {
  resolve: (value: T) => void;
  reject: (error: Error) => void;
}

/**
 * 1. 処理名: 常駐プロセスの要求・応答の対応付け
 * 2. 処理概要: 常駐させた git プロセスへ要求を1行ずつ書き込み、応答を要求順に返す。プロセスの異常終了時は
 *    待機中と以降の要求をすべて失敗させる。応答の解析はサブクラスが行う。
 * 3. 実装理由: `cat-file --batch` と `hash-object --stdin-paths` で同じ要求管理を共有するため。
 */
export abstract class PersistentProcess<T> {
  private readonly pending: PendingRequest<T>[] = [];
  private failure: Error | null = null;
  private closed = false;

  /**
   * 1. 処理名: 常駐プロセスの監視開始
   * 2. 処理概要: 子プロセスのエラー・終了・標準入力のエラーを監視する。
   * 3. 実装理由: どの経路で異常が起きても要求が待ち続けないようにするため。
   * @param child 起動済みの子プロセス
   * @param name 終了時のエラーメッセージに使う名前
   */
  protected constructor(
    protected readonly child: ChildProcessWithoutNullStreams,
    name: string,
  ) {
    child.on('error', (error) => this.fail(error));
    child.on('close', () => {
      this.closed = true;
      this.fail(new Error(`${name} が終了しました${this.exitDetail()}`));
    });
    child.stdin.on('error', (error) => this.fail(error));
  }

  /**
   * 1. 処理名: 常駐プロセスの終了
   * 2. 処理概要: 標準入力を閉じてプロセスの終了を待つ。
   * 3. 実装理由: 処理の終了時にプロセスとファイルロックを残さないため。
   */
  async close(): Promise<void> {
    if (this.closed || this.child.exitCode !== null || this.child.signalCode !== null) return;
    const closed = once(this.child, 'close');
    this.child.stdin.end();
    await closed;
  }

  /**
   * 1. 処理名: 要求の送信
   * 2. 処理概要: 要求行を書き込み、対応する応答を待つ。
   * 3. 実装理由: 要求を書き込んだ順に応答が返る性質を使い、並行要求も正しく対応付けるため。
   * @param line 要求行（末尾の改行を含む）
   * @returns 応答
   */
  protected request(line: string): Promise<T> {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      this.pending.push({ resolve, reject });
      this.child.stdin.write(line);
    });
  }

  /**
   * 1. 処理名: 応答の受け渡し
   * 2. 処理概要: 最も古い要求へ応答を渡す。
   * 3. 実装理由: サブクラスが解析した応答を要求順に返すため。
   * @param value 応答
   */
  protected respond(value: T): void {
    this.pending.shift()?.resolve(value);
  }

  /**
   * 1. 処理名: 失敗の通知
   * 2. 処理概要: 待機中の要求と以降の要求を失敗させる。
   * 3. 実装理由: プロセスが使えなくなった後の要求を確実にエラーとするため。
   * @param error 失敗の原因
   */
  protected fail(error: Error): void {
    this.failure ??= error;
    for (const request of this.pending.splice(0)) request.reject(this.failure);
  }

  /**
   * 1. 処理名: 終了理由の補足
   * 2. 処理概要: 終了時のエラーメッセージへ付け加える情報を返す（既定は空）。
   * 3. 実装理由: 標準エラー出力など、サブクラスが持つ終了理由をメッセージに含めるため。
   * @returns 補足（先頭に区切りを含む）
   */
  protected exitDetail(): string {
    return '';
  }
}
