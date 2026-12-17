import { JsonFileError, readJsonFile, writeJsonAtomic } from './json-file';

/**
 * 1. 処理名: アプリ単位の設定ファイル
 * 2. 処理概要: userData 配下の JSON 設定を読み書きする。ファイルがなければ既定値を返し、
 *    読み込んだ値は正規化関数で既定値と突き合わせる。壊れたファイルは初期化せずエラーとする。
 * 3. 実装理由: 外部ツール・表示設定を同じ規則（docs/architecture.md 3.2）で保存するため。
 */
export class SettingsFile<T> {
  private queue: Promise<unknown> = Promise.resolve();

  /**
   * 1. 処理名: 設定ファイルの生成
   * 2. 処理概要: 保存先・既定値・正規化関数を保持する。
   * 3. 実装理由: 設定の種類ごとに既定値と正規化を差し替えるため。
   * @param path 保存先ファイル
   * @param normalize 読み込んだ値（またはファイルがない場合 undefined）を設定値へ正規化する関数
   */
  constructor(
    private readonly path: string,
    private readonly normalize: (value: unknown) => T,
  ) {}

  /**
   * 1. 処理名: 設定の読み込み
   * 2. 処理概要: ファイルを読んで正規化する。ファイルがなければ既定値を返す。
   * 3. 実装理由: 初回起動時も同じ手順で設定を扱うため。
   * @returns 設定値
   */
  async read(): Promise<T> {
    try {
      return this.normalize(await readJsonFile(this.path));
    } catch (error) {
      if (error instanceof JsonFileError && error.code === 'NOT_FOUND') return this.normalize(undefined);
      throw error;
    }
  }

  /**
   * 1. 処理名: 設定の保存
   * 2. 処理概要: 正規化した値をアトミックに書き込む。書き込みは呼び出し順に直列化する。
   * 3. 実装理由: 並行した保存で設定が壊れないようにするため。
   * @param value 設定値
   * @returns 保存した設定値
   */
  write(value: T): Promise<T> {
    const run = this.queue.then(async () => {
      const normalized = this.normalize(value);
      await writeJsonAtomic(this.path, normalized);
      return normalized;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }
}
