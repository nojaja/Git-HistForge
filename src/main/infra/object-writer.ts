import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Sha } from '@shared/types';
import type { GitObjectKind, ObjectSink } from '../domain/git-object';
import { type GitCli, GitCommandError } from './git-cli';
import { PersistentProcess } from './persistent-process';

type PathObjectKind = Exclude<GitObjectKind, 'tag'>;

const PATH_ESCAPES: Readonly<Record<string, string>> = { '\\': '\\\\', '"': '\\"', '\r': '\\r', '\n': '\\n' };

/**
 * 1. 処理名: 常駐ハッシュプロセス
 * 2. 処理概要: `git hash-object -w --stdin-paths` を常駐させ、ファイルパスを1行ずつ送って書き込んだ ID を受け取る。
 * 3. 実装理由: blob・tree・commit を種別ごとの1プロセスで順に書き込むため。
 */
class PathHasher extends PersistentProcess<Sha> {
  private buffer = '';
  private stderr = '';

  /**
   * 1. 処理名: 常駐ハッシュプロセスの生成
   * 2. 処理概要: 標準出力の行と標準エラー出力を待ち受ける。
   * 3. 実装理由: 書き込んだ ID を要求順に返し、異常終了時は標準エラー出力を理由に含めるため。
   * @param child 起動した git プロセス
   */
  constructor(child: ChildProcessWithoutNullStreams) {
    super(child, 'git hash-object');
    child.stdout.setEncoding('latin1');
    child.stdout.on('data', (chunk: string) => this.onData(chunk));
    child.stderr.on('data', (chunk: Buffer) => {
      this.stderr += chunk.toString('utf8');
    });
  }

  /**
   * 1. 処理名: ファイルの書き込み
   * 2. 処理概要: ファイルパスを送り、書き込んだオブジェクトの ID を返す。
   * 3. 実装理由: 改行や引用符を含むパスも Git が受け付ける C 形式の引用で1行として送るため。
   * @param path 一時ファイルの絶対パス
   * @returns オブジェクト ID
   */
  hash(path: string): Promise<Sha> {
    const quoted = path.replace(/[\\"\r\n]/g, (character) => PATH_ESCAPES[character] ?? character);
    return this.request(`"${quoted}"\n`);
  }

  /**
   * 1. 処理名: 終了理由の補足
   * 2. 処理概要: 標準エラー出力を終了時のメッセージへ付け加える。
   * 3. 実装理由: 書き込みに失敗した原因を利用者へ示すため。
   * @returns 補足
   */
  protected override exitDetail(): string {
    return `: ${this.stderr.trim()}`;
  }

  /**
   * 1. 処理名: 出力行の受信
   * 2. 処理概要: 改行までを1件の ID として待機中の要求へ順に返す。
   * 3. 実装理由: 出力が分割されて届いても要求と結果の対応を保つため。
   * @param chunk 標準出力の断片
   */
  private onData(chunk: string): void {
    this.buffer += chunk;
    let newline = this.buffer.indexOf('\n');
    while (newline !== -1) {
      this.respond(this.buffer.slice(0, newline).trim());
      this.buffer = this.buffer.slice(newline + 1);
      newline = this.buffer.indexOf('\n');
    }
  }
}

/**
 * 1. 処理名: オブジェクト書き込み器
 * 2. 処理概要: ドメインロジックが作った blob・tree・commit・tag を受け取って溜め、flush で出力リポジトリへ書き込む。
 *    blob・tree・commit は常駐プロセスへ一時ファイル経由で渡す。commit の常駐プロセスで失敗した場合と
 *    tag は単発の形式検査付き書き込みを使う。書き込んだ ID が計算した ID と異なれば例外とする。
 * 3. 実装理由: 生のオブジェクトをバイト単位で保ったまま git CLI で書き込むため（docs/domain.md 2.3）。
 */
export class ObjectWriter implements ObjectSink {
  private readonly pending = new Map<Sha, { type: GitObjectKind; content: Buffer }>();
  private readonly written = new Set<Sha>();
  private readonly hashers = new Map<PathObjectKind, PathHasher>();
  private tempCount = 0;

  /**
   * 1. 処理名: 書き込み器の生成
   * 2. 処理概要: 書き込み先のリポジトリと一時ファイルの置き場を受け取る。
   * 3. 実装理由: 一時ファイルを出力リポジトリと同じボリュームに置き、作業の後で消せるようにするため。
   * @param git git CLI
   * @param repoDir 出力リポジトリ
   * @param tempDir 一時ファイルの置き場
   */
  constructor(
    private readonly git: GitCli,
    private readonly repoDir: string,
    private readonly tempDir: string,
  ) {}

  /**
   * 1. 処理名: オブジェクトの受け取り
   * 2. 処理概要: 書き込み済みでないオブジェクトを書き込み待ちに加える。
   * 3. 実装理由: ドメインロジックの計算中は書き込まず、まとめて書き込むため。
   * @param type オブジェクト種別
   * @param sha 計算したオブジェクト ID
   * @param content オブジェクト内容
   */
  add(type: GitObjectKind, sha: Sha, content: Buffer): void {
    if (!this.written.has(sha)) this.pending.set(sha, { type, content });
  }

  /**
   * 1. 処理名: 書き込み待ちの書き込み
   * 2. 処理概要: 受け取った順に書き込み、ID を照合する。
   * 3. 実装理由: コミットの書き込み・3-way 合成・チェックアウトの前に、参照するオブジェクトを揃えるため。
   */
  async flush(): Promise<void> {
    if (this.pending.size === 0) return;
    await mkdir(this.tempDir, { recursive: true });
    const path = join(this.tempDir, `object-${this.tempCount++}`);
    try {
      for (const [sha, object] of [...this.pending]) {
        const actual = await this.write(object.type, object.content, path);
        if (actual !== sha) throw new Error(`書き込んだ ${object.type} の ID が一致しません: ${sha} / ${actual}`);
        this.pending.delete(sha);
        this.written.add(sha);
      }
    } finally {
      await rm(path, { force: true });
    }
  }

  /**
   * 1. 処理名: 単発のオブジェクト書き込み
   * 2. 処理概要: オブジェクトをすぐに書き込み、ID を返す。
   * 3. 実装理由: 最終化で再作成するタグなど、受け取りと書き込みを分ける必要のないオブジェクトを書くため。
   * @param type オブジェクト種別
   * @param content オブジェクト内容
   * @returns オブジェクト ID
   */
  async writeNow(type: GitObjectKind, content: Buffer): Promise<Sha> {
    await mkdir(this.tempDir, { recursive: true });
    const path = join(this.tempDir, `object-${this.tempCount++}`);
    try {
      const sha = await this.write(type, content, path);
      this.written.add(sha);
      return sha;
    } finally {
      await rm(path, { force: true });
    }
  }

  /**
   * 1. 処理名: 書き込み器の終了
   * 2. 処理概要: 常駐プロセスを終了し、一時ファイルの置き場を消す。
   * 3. 実装理由: リプレイの停止・完了時にプロセスと一時ファイルを残さないため。
   */
  async close(): Promise<void> {
    for (const hasher of this.hashers.values()) await hasher.close();
    this.hashers.clear();
    await rm(this.tempDir, { recursive: true, force: true });
  }

  /**
   * 1. 処理名: 種別ごとの書き込み
   * 2. 処理概要: 一時ファイルを上書きし、常駐 Git が読み取りを終えて ID を返すまで待つ。tag は単発で書き込む。
   * 3. 実装理由: 同じ flush 内でオブジェクトごとの一時ファイルの作成・削除を減らすため。
   * @param type オブジェクト種別
   * @param content オブジェクト内容
   * @param path 書き込み元として使う一時パス
   * @returns 書き込んだ ID
   */
  private async write(type: GitObjectKind, content: Buffer, path: string): Promise<Sha> {
    if (type === 'tag') return this.writeChecked(type, content);
    await writeFile(path, content);
    return this.hashPath(type, path, content);
  }

  /**
   * 1. 処理名: 常駐プロセスでの書き込み
   * 2. 処理概要: commit の要求が失敗したらプロセスを破棄し、その内容を単発コマンドで再試行する。
   * 3. 実装理由: Git の形式検査で常駐プロセスが終了しても、従来の再試行を行い、次のコミットから常駐書き込みに戻るため。
   * @param type オブジェクト種別
   * @param path 一時ファイルのパス
   * @param content 単発の再試行に渡す元のバイト列
   * @returns 書き込んだ ID
   */
  private async hashPath(type: PathObjectKind, path: string, content: Buffer): Promise<Sha> {
    const hasher = this.hasher(type);
    try {
      return await hasher.hash(path);
    } catch (error) {
      if (type !== 'commit') throw error;
      if (this.hashers.get(type) === hasher) this.hashers.delete(type);
      await hasher.close();
      return this.writeChecked(type, content);
    }
  }

  /**
   * 1. 処理名: 常駐プロセスの取得
   * 2. 処理概要: 種別ごとの常駐プロセスを必要になった時点で起動する。tree は組み立て済みの内容を
   *    そのまま保つため `--literally` で書き込む。
   * 3. 実装理由: 元の tree に含まれる古い形式のエントリ（ゼロ埋めのモード等）を形式検査で拒否させないため。
   * @param type blob・tree・commit のいずれか
   * @returns 常駐プロセス
   */
  private hasher(type: PathObjectKind): PathHasher {
    let hasher = this.hashers.get(type);
    if (!hasher) {
      const literally = type === 'tree' ? ['--literally'] : [];
      const args = ['hash-object', '-w', '--no-filters', '-t', type, ...literally, '--stdin-paths'];
      hasher = new PathHasher(this.git.spawnPersistent(args, this.repoDir));
      this.hashers.set(type, hasher);
    }
    return hasher;
  }

  /**
   * 1. 処理名: 形式検査付きの書き込み
   * 2. 処理概要: `hash-object --stdin` で書き込み、形式検査で拒否された場合だけ `--literally` で書き直す。
   * 3. 実装理由: 非標準なタイムゾーン表記など、過去のコミットの形式をそのまま保つため（docs/domain.md 2.3）。
   * @param type commit または tag
   * @param content オブジェクト内容
   * @returns 書き込んだ ID
   */
  private async writeChecked(type: 'commit' | 'tag', content: Buffer): Promise<Sha> {
    const args = ['hash-object', '-t', type, '-w', '--stdin'];
    try {
      return (await this.git.runText(args, { cwd: this.repoDir, input: content })).trim();
    } catch (error) {
      if (!(error instanceof GitCommandError)) throw error;
      return (await this.git.runText([...args, '--literally'], { cwd: this.repoDir, input: content })).trim();
    }
  }
}
