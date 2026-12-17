import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { CatFileBatchParser, type CatFileEntry, type GitObjectType } from './cat-file-parser';
import type { GitCli } from './git-cli';

/**
 * 1. 処理名: git オブジェクト
 * 2. 処理概要: 読み出したオブジェクトの SHA・種別・サイズ・内容。
 * 3. 実装理由: blob / tree / commit / tag をバイト列のまま扱うため。
 */
export interface GitObject {
  sha: string;
  type: GitObjectType;
  size: number;
  content: Buffer;
}

/** 応答待ちの要求。 */
interface PendingRead {
  resolve: (object: GitObject | null) => void;
  reject: (error: Error) => void;
}

/**
 * 1. 処理名: 常駐 cat-file --batch
 * 2. 処理概要: 1つの `git cat-file --batch` プロセスへ要求を順に書き込み、応答を要求順に対応付けて返す。
 * 3. 実装理由: 大量のオブジェクト読み出しでプロセス起動回数を抑えるため（docs/architecture.md 第4節）。
 */
export class CatFileBatch {
  private readonly parser = new CatFileBatchParser();
  private readonly pending: PendingRead[] = [];
  private failure: Error | null = null;

  /**
   * 1. 処理名: 常駐 cat-file 生成
   * 2. 処理概要: 起動済みの子プロセスの出力・終了を監視する。
   * 3. 実装理由: 生成は start 経由に限定し、テストでは子プロセスを差し替えられるようにするため。
   * @param child `git cat-file --batch` の子プロセス
   */
  private constructor(private readonly child: ChildProcessWithoutNullStreams) {
    child.stdout.on('data', (chunk: Buffer) => this.onData(chunk));
    child.on('error', (error) => this.fail(error));
    child.on('close', () => this.fail(new Error('git cat-file --batch が終了しました')));
    child.stdin.on('error', (error) => this.fail(error));
  }

  /**
   * 1. 処理名: 常駐 cat-file 起動
   * 2. 処理概要: 指定リポジトリで `git cat-file --batch` を起動する。
   * 3. 実装理由: リポジトリごとに読み出し用プロセスを1つ持つため。
   * @param git GitCli
   * @param repoDir リポジトリのディレクトリ
   * @returns 起動した CatFileBatch
   */
  static start(git: GitCli, repoDir: string): CatFileBatch {
    return new CatFileBatch(git.spawnPersistent(['cat-file', '--batch'], repoDir));
  }

  /**
   * 1. 処理名: オブジェクト読み出し
   * 2. 処理概要: オブジェクト（SHA または rev 表記）を読み出す。存在しなければ null。
   * 3. 実装理由: 要求を書き込んだ順に応答が返る性質を使い、並行要求も正しく対応付けるため。
   * @param object 読み出すオブジェクト名
   * @returns オブジェクトまたは null
   */
  read(object: string): Promise<GitObject | null> {
    if (this.failure) return Promise.reject(this.failure);
    if (/[\r\n]/.test(object)) return Promise.reject(new Error('オブジェクト名に改行は使用できません'));
    return new Promise((resolve, reject) => {
      this.pending.push({ resolve, reject });
      this.child.stdin.write(`${object}\n`);
    });
  }

  /**
   * 1. 処理名: 常駐 cat-file 終了
   * 2. 処理概要: 標準入力を閉じてプロセスの終了を待つ。
   * 3. 実装理由: リポジトリを閉じる際にプロセスを残さないため。
   */
  async close(): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    const closed = once(this.child, 'close');
    this.child.stdin.end();
    await closed;
  }

  /**
   * 1. 処理名: 受信データ処理
   * 2. 処理概要: 解析できた応答を、待っている要求へ先頭から順に渡す。
   * 3. 実装理由: 応答と要求を到着順で対応付けるため。
   * @param chunk 受信したバイト列
   */
  private onData(chunk: Buffer): void {
    let entries: CatFileEntry[];
    try {
      entries = this.parser.push(chunk);
    } catch (error) {
      this.fail(error as Error);
      return;
    }
    for (const entry of entries) {
      const request = this.pending.shift();
      request?.resolve(
        entry.kind === 'found' ? { sha: entry.sha, type: entry.type, size: entry.size, content: entry.content } : null,
      );
    }
  }

  /**
   * 1. 処理名: 失敗処理
   * 2. 処理概要: プロセスの異常・終了時に、待っている要求をすべてエラーにする。
   * 3. 実装理由: 応答が返らない要求を待ち続けないようにするため。
   * @param error 失敗の原因
   */
  private fail(error: Error): void {
    this.failure ??= error;
    for (const request of this.pending.splice(0)) request.reject(this.failure);
  }
}
