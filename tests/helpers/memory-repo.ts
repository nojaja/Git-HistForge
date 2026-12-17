import {
  buildTreeFromFiles,
  type GitObjectKind,
  type GitObjectReader,
  hashGitObject,
} from '../../src/main/domain/git-object';

/** tree に置くファイル（文字列・バイト列は通常ファイル、オブジェクトはモード指定）。 */
export type MemoryFile = string | Buffer | { mode: string; content?: string | Buffer; sha?: string };

/** コミットの指定。 */
export interface MemoryCommitSpec {
  files: Record<string, MemoryFile>;
  parents?: string[];
  message?: string;
  author?: string;
  committer?: string;
  signed?: boolean;
  time?: number;
}

/**
 * メモリ上で git オブジェクトを作る簡易リポジトリ（テスト用）。
 * read の呼び出し回数を数え、キャッシュの効果を検証できる。
 */
export class MemoryRepo implements GitObjectReader {
  readonly objects = new Map<string, { type: GitObjectKind; content: Buffer }>();
  readonly readCount = new Map<string, number>();
  private clock = 1_700_000_000;

  /** オブジェクトを保存して ID を返す。 */
  put(type: GitObjectKind, content: Buffer): string {
    const sha = hashGitObject(type, content);
    this.objects.set(sha, { type, content });
    return sha;
  }

  /** blob を保存する。 */
  blob(content: string | Buffer): string {
    return this.put('blob', Buffer.isBuffer(content) ? content : Buffer.from(content));
  }

  /** パス → 内容 の一覧から tree を作る。 */
  tree(files: Record<string, MemoryFile>): string {
    const entries = Object.entries(files).map(([path, file]) => {
      if (typeof file === 'string' || Buffer.isBuffer(file)) return { path, mode: '100644', sha: this.blob(file) };
      return { path, mode: file.mode, sha: file.sha ?? this.blob(file.content ?? '') };
    });
    return buildTreeFromFiles(entries, (sha, content) => this.objects.set(sha, { type: 'tree', content }));
  }

  /** コミットを作る。 */
  commit(spec: MemoryCommitSpec): string {
    const time = spec.time ?? this.clock++;
    const lines = [`tree ${this.tree(spec.files)}`, ...(spec.parents ?? []).map((parent) => `parent ${parent}`)];
    lines.push(`author ${spec.author ?? 'Author <author@example.com>'} ${time} +0900`);
    lines.push(`committer ${spec.committer ?? 'Committer <committer@example.com>'} ${time} +0900`);
    if (spec.signed) lines.push('gpgsig -----BEGIN PGP SIGNATURE-----', ' sig', ' -----END PGP SIGNATURE-----');
    return this.put('commit', Buffer.from(`${lines.join('\n')}\n\n${spec.message ?? 'message'}\n`));
  }

  async read(sha: string): Promise<{ type: GitObjectKind; content: Buffer } | null> {
    this.readCount.set(sha, (this.readCount.get(sha) ?? 0) + 1);
    return this.objects.get(sha) ?? null;
  }
}
