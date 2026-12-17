import type { IsoDateTime, SessionState } from '@shared/types';
import { JsonFileError, readJsonFile, writeJsonAtomic } from './json-file';

/** 最近のワークスペース一覧の上限件数（docs/architecture.md 3.2）。 */
export const RECENT_WORKSPACES_LIMIT = 20;

/** 最近のワークスペース（認証情報・編集レシピは保持しない）。 */
export interface RecentWorkspace {
  /** ワークスペースの絶対パス。 */
  path: string;
  state: SessionState;
  progress: { confirmed: number; total: number } | null;
  openedAt: IsoDateTime;
}

/**
 * 1. 処理名: 最近のワークスペース一覧
 * 2. 処理概要: `recent-workspaces.json` を読み書きし、最後に開いた順で最大20件を保持する。
 * 3. 実装理由: スタート画面から前回のワークスペースを再開できるようにするため（docs/specs/workspace-and-session.md 3.4）。
 */
export class RecentWorkspaces {
  private queue: Promise<unknown> = Promise.resolve();

  /**
   * 1. 処理名: 最近のワークスペース一覧の生成
   * 2. 処理概要: 保存先ファイルのパスを保持する。
   * 3. 実装理由: 保存先（userData）を呼び出し側で決められるようにするため。
   * @param path 保存先ファイル
   */
  constructor(private readonly path: string) {}

  /**
   * 1. 処理名: 一覧の取得
   * 2. 処理概要: 保存済みの一覧を返す。ファイルがなければ空とする。
   * 3. 実装理由: 初回起動時も同じ手順で一覧を表示するため。
   * @returns 最近のワークスペース（新しい順）
   */
  async list(): Promise<RecentWorkspace[]> {
    try {
      return (await readJsonFile(this.path)) as RecentWorkspace[];
    } catch (error) {
      if (error instanceof JsonFileError && error.code === 'NOT_FOUND') return [];
      throw error;
    }
  }

  /**
   * 1. 処理名: 一覧の更新
   * 2. 処理概要: 指定したワークスペースを先頭へ置き（既存は置き換え）、上限件数で切り詰めて保存する。
   * 3. 実装理由: 開く・状態が変わるたびに最新の状態を記録するため。
   * @param entry ワークスペース
   * @returns 保存完了
   */
  touch(entry: RecentWorkspace): Promise<void> {
    return this.update((list) => [entry, ...list.filter((item) => item.path !== entry.path)]);
  }

  /**
   * 1. 処理名: 一覧からの削除
   * 2. 処理概要: 指定したパスのワークスペースを一覧から除いて保存する。
   * 3. 実装理由: 破棄したワークスペースや存在しないワークスペースを一覧から消すため。
   * @param path ワークスペースの絶対パス
   * @returns 保存完了
   */
  remove(path: string): Promise<void> {
    return this.update((list) => list.filter((item) => item.path !== path));
  }

  /**
   * 1. 処理名: 一覧の読み書き
   * 2. 処理概要: 一覧を読み、変換して上限件数で切り詰めて保存する。読み書きは呼び出し順に直列化する。
   * 3. 実装理由: 並行した更新で変更が失われないようにするため。
   * @param change 一覧の変換
   * @returns 保存完了
   */
  private update(change: (list: RecentWorkspace[]) => RecentWorkspace[]): Promise<void> {
    const run = this.queue.then(async () => {
      const next = change(await this.list()).slice(0, RECENT_WORKSPACES_LIMIT);
      await writeJsonAtomic(this.path, next);
    });
    this.queue = run.catch(() => undefined);
    return run;
  }
}
