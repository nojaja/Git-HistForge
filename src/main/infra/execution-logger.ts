import { EXECUTION_LOG_RECORD_VERSION, type ExecutionLogEvent, type ExecutionLogRecord, type Sha } from '@shared/types';
import { appendJsonl, readJsonl, repairJsonlTail } from './jsonl-file';

/** 実行ログの追記を受け取るリスナー。 */
export type LogListener = (record: ExecutionLogRecord) => void;

/**
 * 1. 処理名: 実行ログ記録器
 * 2. 処理概要: `execution-log.jsonl` へ連番・時刻付きのレコードを追記する。追記は呼び出し順に直列化する。
 * 3. 実装理由: git 操作・状態遷移・検証タスクの出力を1つのログへ順序どおりに残し、再開時に連番を継続するため。
 */
export class ExecutionLogger {
  private queue: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<LogListener>();

  /**
   * 1. 処理名: 実行ログ記録器の生成
   * 2. 処理概要: 追記先・次の連番・時刻の取得方法を保持する。
   * 3. 実装理由: 生成は open 経由に限定し、既存ログの連番を引き継ぐため。
   * @param path 追記先
   * @param nextSeq 次の連番
   * @param now 現在時刻の取得
   */
  private constructor(
    private readonly path: string,
    private nextSeq: number,
    private readonly now: () => Date,
  ) {}

  /**
   * 1. 処理名: 実行ログを開く
   * 2. 処理概要: 末尾の不完全な行を切り詰めてから既存ログを読み、最後の連番の次から記録する記録器を返す。
   * 3. 実装理由: 強制終了で途中まで書かれた行があっても安全に追記を再開するため（docs/architecture.md 第3節）。
   * @param path 実行ログのパス
   * @param now 現在時刻の取得
   * @returns 実行ログ記録器
   */
  static async open(path: string, now: () => Date): Promise<ExecutionLogger> {
    const { records, truncatedBytes } = await readJsonl<ExecutionLogRecord>(path);
    if (truncatedBytes > 0) await repairJsonlTail(path);
    const last = records.at(-1);
    return new ExecutionLogger(path, last ? last.seq + 1 : 1, now);
  }

  /**
   * 1. 処理名: ログの追記
   * 2. 処理概要: 連番・時刻・対象コミットを付けてイベントを追記する。
   * 3. 実装理由: すべてのイベントに共通のヘッダを付け、並行した呼び出しでも連番と行の順序を一致させるため。
   * @param event ログイベント
   * @param origSha 対象の元コミット（任意）
   * @returns 追記完了
   */
  append(event: ExecutionLogEvent, origSha?: Sha): Promise<void> {
    const record = {
      v: EXECUTION_LOG_RECORD_VERSION,
      seq: this.nextSeq++,
      at: this.now().toISOString(),
      ...(origSha === undefined ? {} : { origSha }),
      ...event,
    } as ExecutionLogRecord;
    for (const listener of this.listeners) listener(record);
    const write = this.queue.then(() => appendJsonl(this.path, record));
    this.queue = write.catch(() => undefined);
    return write;
  }

  /**
   * 1. 処理名: 追記の購読
   * 2. 処理概要: 記録を追記するたびに呼ばれるリスナーを登録する。
   * 3. 実装理由: git 操作・検証タスクの出力を画面のログビューアへ即時に流すため。
   * @param listener 追記した記録を受け取るリスナー
   * @returns 購読を解除する関数
   */
  subscribe(listener: LogListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
