import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { CatFileBatchParser, type CatFileEntry, type GitObjectType } from './cat-file-parser';
import type { GitCli } from './git-cli';
import { PersistentProcess } from './persistent-process';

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

/**
 * 1. 処理名: 常駐 cat-file --batch
 * 2. 処理概要: 1つの `git cat-file --batch` プロセスへ要求を順に書き込み、応答を要求順に対応付けて返す。
 * 3. 実装理由: 大量のオブジェクト読み出しでプロセス起動回数を抑えるため（docs/architecture.md 第4節）。
 */
export class CatFileBatch extends PersistentProcess<GitObject | null> {
  private readonly parser = new CatFileBatchParser();

  /**
   * 1. 処理名: 常駐 cat-file 生成
   * 2. 処理概要: 起動済みの子プロセスの出力を監視する。
   * 3. 実装理由: 生成は start 経由に限定し、テストでは子プロセスを差し替えられるようにするため。
   * @param child `git cat-file --batch` の子プロセス
   */
  private constructor(child: ChildProcessWithoutNullStreams) {
    super(child, 'git cat-file --batch');
    child.stdout.on('data', (chunk: Buffer) => this.onData(chunk));
  }

  /**
   * 1. 処理名: 常駐 cat-file 起動
   * 2. 処理概要: 指定リポジトリで `git cat-file --batch` を起動する。
   * 3. 実装理由: リポジトリごとに読み出し用プロセスを1つ持つため。
   * @param git GitCli
   * @param repoDir リポジトリのディレクトリ
   * @param signal 読み込みの停止要求
   * @returns 起動した CatFileBatch
   */
  static start(git: GitCli, repoDir: string, signal?: AbortSignal): CatFileBatch {
    return new CatFileBatch(git.spawnPersistent(['cat-file', '--batch'], repoDir, signal));
  }

  /**
   * 1. 処理名: オブジェクト読み出し
   * 2. 処理概要: オブジェクト（SHA または rev 表記）を読み出す。存在しなければ null。
   * 3. 実装理由: 改行を含む名前で要求と応答の対応が崩れないようにしたうえで要求を送るため。
   * @param object 読み出すオブジェクト名
   * @returns オブジェクトまたは null
   */
  read(object: string): Promise<GitObject | null> {
    if (/[\r\n]/.test(object)) return Promise.reject(new Error('オブジェクト名に改行は使用できません'));
    return this.request(`${object}\n`);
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
      this.respond(
        entry.kind === 'found' ? { sha: entry.sha, type: entry.type, size: entry.size, content: entry.content } : null,
      );
    }
  }
}
