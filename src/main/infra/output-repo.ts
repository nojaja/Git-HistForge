import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Sha, WorktreeChange } from '@shared/types';
import { EMPTY_TREE_SHA } from '../domain/git-object';
import type { ManualMerge, MergeOutcome, TreeMerger } from '../domain/replay-planner';
import { EMPTY_HOOKS_RELATIVE, type WorkspaceLayout } from '../domain/workspace-layout';
import type { GitCli } from './git-cli';

/** 出力リポジトリへ書き込むローカル設定（docs/architecture.md 第7節）。 */
const OUTPUT_REPO_CONFIG: ReadonlyArray<readonly [string, string]> = Object.freeze([
  ['core.autocrlf', 'false'],
  ['core.safecrlf', 'false'],
  ['core.longpaths', 'true'],
  ['gc.auto', '0'],
  ['advice.detachedHead', 'false'],
  ['core.hooksPath', EMPTY_HOOKS_RELATIVE],
]);

/** 参照を更新する git サブコマンド。 */
const UPDATE_REF = 'update-ref';

/** 元リポジトリのオブジェクトを取り込む隠し参照の名前空間（docs/domain.md 3.5）。 */
export const HIDDEN_REF_PREFIX = 'refs/histforge/';

/** 3-way 合成用の一時コミットの作成者（決定論的な ID にするため固定）。 */
const SYNTHETIC_IDENTITY: Readonly<Record<string, string>> = Object.freeze({
  GIT_AUTHOR_NAME: 'Git-HistForge',
  GIT_AUTHOR_EMAIL: 'histforge@localhost',
  GIT_AUTHOR_DATE: '1700000000 +0000',
  GIT_COMMITTER_NAME: 'Git-HistForge',
  GIT_COMMITTER_EMAIL: 'histforge@localhost',
  GIT_COMMITTER_DATE: '1700000000 +0000',
});

export type { WorktreeChange };

/**
 * 1. 処理名: 出力リポジトリの初期化
 * 2. 処理概要: `git init` し、ローカル設定と空の hooks ディレクトリを作る。
 * 3. 実装理由: system / global 設定の改行変換・hook の影響を受けない出力リポジトリを作るため（docs/architecture.md 第7節）。
 * @param git git CLI
 * @param layout ワークスペースのパス
 * @param branch 初期ブランチ名
 */
export async function initOutputRepository(git: GitCli, layout: WorkspaceLayout, branch: string): Promise<void> {
  await git.run(['init', '-q', '--object-format=sha1', '-b', branch, '--', layout.outputRepo], { cwd: layout.root });
  for (const [key, value] of OUTPUT_REPO_CONFIG) {
    await git.run(['config', '--local', key, value], { cwd: layout.outputRepo });
  }
  await mkdir(layout.emptyHooksDir, { recursive: true });
}

/**
 * 1. 処理名: 出力リポジトリの操作
 * 2. 処理概要: リプレイ・手動介入・最終化で出力リポジトリへ行う git 操作をまとめる。
 * 3. 実装理由: サービス層から git の引数の詳細を隠し、操作ごとに結合テストできるようにするため。
 */
export class OutputRepo {
  /**
   * 1. 処理名: 操作対象の指定
   * 2. 処理概要: git CLI と出力リポジトリのパスを受け取る。
   * 3. 実装理由: すべての操作を同じリポジトリで行うため。
   * @param git git CLI
   * @param dir 出力リポジトリ（作業ツリーのルート）
   */
  constructor(
    private readonly git: GitCli,
    readonly dir: string,
  ) {}

  /**
   * 1. 処理名: git の実行（標準出力を文字列で返す）
   * 2. 処理概要: 出力リポジトリを作業ディレクトリとして git を実行する。
   * 3. 実装理由: 各操作で作業ディレクトリの指定を繰り返さないため。
   * @param args 引数
   * @param input 標準入力
   * @returns 標準出力
   */
  private run(args: readonly string[], input?: Buffer | string): Promise<string> {
    return this.git.runText(args, { cwd: this.dir, ...(input === undefined ? {} : { input }) });
  }

  /**
   * 1. 処理名: 元リポジトリのオブジェクトの取り込み
   * 2. 処理概要: ソースミラーの全参照を隠し参照名前空間へ fetch する（remote 設定・FETCH_HEAD は作らない）。
   * 3. 実装理由: 元のオブジェクトを出力リポジトリから読み書きできるようにし、最終化で一括除去するため（docs/domain.md 3.5）。
   * @param mirrorDir ソースミラーのパス
   */
  async importSourceObjects(mirrorDir: string): Promise<void> {
    await this.run([
      'fetch',
      '--quiet',
      '--no-tags',
      '--no-write-fetch-head',
      '--',
      mirrorDir,
      `+refs/*:${HIDDEN_REF_PREFIX}orig/*`,
    ]);
  }

  /**
   * 1. 処理名: HEAD の取得
   * 2. 処理概要: HEAD が指すコミットを返す（未作成のブランチなら null）。
   * 3. 実装理由: 手動介入中の HEAD 不整合を検知するため。
   * @returns コミット ID
   */
  async headSha(): Promise<Sha | null> {
    const result = await this.git.run(['rev-parse', '--verify', '-q', 'HEAD'], { cwd: this.dir, okExitCodes: [0, 1] });
    return result.exitCode === 0 ? result.stdout.toString('utf8').trim() : null;
  }

  /**
   * 1. 処理名: HEAD がブランチを指しているかの判定
   * 2. 処理概要: HEAD がシンボリック参照（ブランチ）なら true を返す。
   * 3. 実装理由: 手動介入中にユーザーがブランチを切り替えたことを検知するため。
   * @returns ブランチを指していれば true
   */
  async isHeadOnBranch(): Promise<boolean> {
    const result = await this.git.run(['symbolic-ref', '-q', 'HEAD'], { cwd: this.dir, okExitCodes: [0, 1] });
    return result.exitCode === 0;
  }

  /**
   * 1. 処理名: コミットの切り離しチェックアウト
   * 2. 処理概要: 作業ツリーを指定コミットの断面にし、HEAD をそのコミットへ切り離して向ける。
   * 3. 実装理由: 検証対象・停止コミットの断面を作業ツリーへ展開するため。
   * @param sha コミット ID
   */
  async checkoutDetached(sha: Sha): Promise<void> {
    await this.run(['checkout', '--quiet', '--force', '--detach', sha, '--']);
  }

  /**
   * 1. 処理名: ツリーの展開
   * 2. 処理概要: インデックスと作業ツリーを指定ツリーの内容にする（HEAD は動かさない）。
   * 3. 実装理由: コンフリクトマーカーを含む合成結果やパス衝突の先頭候補を作業ツリーへ展開するため。
   * @param tree ツリー ID
   */
  async readTreeIntoWorktree(tree: Sha): Promise<void> {
    await this.run(['read-tree', '--reset', '-u', tree]);
  }

  /**
   * 1. 処理名: blob のファイル展開
   * 2. 処理概要: blob の内容を作業ツリーの指定パスへ書き出す。
   * 3. 実装理由: パス衝突の2番目以降の候補を `<衝突先>.histforge-conflict-<n>` として置くため。
   * @param gitPath Git 内部パス
   * @param blob blob ID
   */
  async writeBlobToWorktree(gitPath: string, blob: Sha): Promise<void> {
    const content = (await this.git.run(['cat-file', 'blob', blob], { cwd: this.dir })).stdout;
    const target = join(this.dir, ...gitPath.split('/'));
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }

  /**
   * 1. 処理名: 作業ツリーのファイル読み出し
   * 2. 処理概要: 作業ツリーのファイル内容を返す（存在しなければ null）。
   * 3. 実装理由: コンフリクトマーカーの残存を確認するため。
   * @param gitPath Git 内部パス
   * @returns ファイル内容
   */
  async readWorktreeFile(gitPath: string): Promise<Buffer | null> {
    try {
      return await readFile(join(this.dir, ...gitPath.split('/')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  /**
   * 1. 処理名: 作業ツリーの変更一覧
   * 2. 処理概要: `git status --porcelain -z` で、未追跡を含む変更ファイルを返す（.gitignore 対象は含まない）。
   * 3. 実装理由: 手動介入中の変更ファイル一覧の表示と、検証前のクリーン確認に使うため。
   * @returns 変更一覧
   */
  async status(): Promise<WorktreeChange[]> {
    const output = await this.run(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames']);
    return output
      .split('\0')
      .filter((entry) => entry.length > 3)
      .map((entry) => ({ status: entry.slice(0, 2), path: entry.slice(3) }));
  }

  /**
   * 1. 処理名: 作業ツリーの清掃
   * 2. 処理概要: 追跡ファイルを HEAD（未作成なら空）へ戻し、未追跡ファイルを削除する。fdx は .gitignore 対象も削除する。
   * 3. 実装理由: 検証で生じた一時ファイルを次のコミットへ混入させないため（docs/specs/verification-tasks.md 第4節）。
   * @param mode `git clean` のモード
   */
  async clean(mode: 'fd' | 'fdx'): Promise<void> {
    if ((await this.headSha()) === null) await this.run(['read-tree', '--reset', '-u', EMPTY_TREE_SHA]);
    else await this.run(['reset', '--quiet', '--hard', 'HEAD']);
    await this.run(['clean', '--quiet', `-${mode}`]);
  }

  /**
   * 1. 処理名: 変更のステージとツリーの書き込み
   * 2. 処理概要: 指定ファイル（null はすべて）の変更をステージし、インデックスからツリーを書き込む。
   * 3. 実装理由: 外部エディタでの修正を当該コミットへ取り込むため。.gitignore 対象は git add の規則で除外される。
   * @param paths ステージする Git 内部パス（null はすべての変更）
   * @returns ツリー ID
   */
  async stageAndWriteTree(paths: readonly string[] | null): Promise<Sha> {
    if (paths === null) await this.run(['add', '--all']);
    else if (paths.length > 0) {
      await this.run(['add', '--all', '--pathspec-from-file=-', '--pathspec-file-nul'], `${paths.join('\0')}\0`);
    }
    return (await this.run(['write-tree'])).trim();
  }

  /**
   * 1. 処理名: HEAD の付け替え
   * 2. 処理概要: 作業ツリー・インデックスを変えずに、HEAD を指定コミットへ切り離して向ける。
   * 3. 実装理由: 取り込んだ変更で作り直したコミットへ、作業ツリーを保ったまま HEAD を移すため。
   * @param sha コミット ID
   */
  async setHead(sha: Sha): Promise<void> {
    await this.run([UPDATE_REF, '--no-deref', 'HEAD', sha]);
  }

  /**
   * 1. 処理名: 参照の一括更新
   * 2. 処理概要: ブランチ・タグの更新を1回の Git トランザクションで実行する。
   * 3. 実装理由: 参照ごとの起動を省き、更新できない参照があれば公開前に失敗させるため。
   * @param updates 参照名から更新先オブジェクト ID への対応
   */
  async updateRefs(updates: ReadonlyMap<string, Sha>): Promise<void> {
    if (updates.size === 0) return;
    const commands = Array.from(updates, ([ref, sha]) => {
      if (ref.includes('\0') || sha.includes('\0')) throw new Error('参照の一括更新に不正な入力があります');
      return `update ${ref}\0${sha}\0\0`;
    });
    await this.run([UPDATE_REF, '--stdin', '-z'], commands.join(''));
  }

  /**
   * 1. 処理名: 参照の一覧
   * 2. 処理概要: 指定した名前空間の参照名を返す。
   * 3. 実装理由: 隠し参照の削除と、最終化の冪等な再実行のため。
   * @param prefix 名前空間（例: refs/histforge/）
   * @returns 参照名
   */
  async listRefs(prefix: string): Promise<string[]> {
    const output = await this.run(['for-each-ref', '--format=%(refname)', prefix]);
    return output.split('\n').filter((line) => line !== '');
  }

  /**
   * 1. 処理名: 参照の一括削除
   * 2. 処理概要: 指定した名前空間の参照をすべて削除する。
   * 3. 実装理由: 最終化で隠し参照・古いタグを取り除くため。
   * @param prefix 名前空間
   */
  async deleteRefs(prefix: string): Promise<void> {
    const refs = await this.listRefs(prefix);
    if (refs.length === 0) return;
    await this.run([UPDATE_REF, '--stdin'], refs.map((ref) => `delete ${ref}\n`).join(''));
  }

  /**
   * 1. 処理名: ブランチのチェックアウト
   * 2. 処理概要: 指定ブランチを強制チェックアウトする。
   * 3. 実装理由: 最終化でデフォルトブランチを作業ツリーへ展開するため。
   * @param branch ブランチ名
   */
  async checkoutBranch(branch: string): Promise<void> {
    await this.run(['checkout', '--quiet', '--force', branch, '--']);
  }

  /**
   * 1. 処理名: 旧オブジェクトの除去
   * 2. 処理概要: FETCH_HEAD・ORIG_HEAD を削除し、reflog を失効させて gc --prune=now を実行する。
   * 3. 実装理由: 削除・置換前のオブジェクトを出力リポジトリから物理削除するため（docs/domain.md 3.5）。
   */
  async purgeUnreachable(): Promise<void> {
    for (const name of ['FETCH_HEAD', 'ORIG_HEAD']) await rm(join(this.dir, '.git', name), { force: true });
    await this.run(['reflog', 'expire', '--expire=now', '--all']);
    await this.run(['gc', '--quiet', '--prune=now']);
  }

  /**
   * 1. 処理名: オブジェクトの存在確認
   * 2. 処理概要: `git cat-file -e` でオブジェクトが存在するかを返す。
   * 3. 実装理由: 最初に変更されたコミットが除去されたことを検証するため（docs/domain.md 3.5）。
   * @param sha オブジェクト ID
   * @returns 存在すれば true
   */
  async objectExists(sha: Sha): Promise<boolean> {
    const result = await this.git.run(['cat-file', '-e', sha], { cwd: this.dir, okExitCodes: [0, 1, 128] });
    return result.exitCode === 0;
  }

  /**
   * 1. 処理名: リモートの一覧
   * 2. 処理概要: `git remote` の出力を返す。
   * 3. 実装理由: 出力リポジトリにリモートが一切設定されていないことを保証するため。
   * @returns リモート名
   */
  async remotes(): Promise<string[]> {
    return (await this.run(['remote'])).split('\n').filter((line) => line !== '');
  }

  /**
   * 1. 処理名: ローカル設定の削除
   * 2. 処理概要: 設定項目を削除する（未設定でもエラーにしない）。
   * 3. 実装理由: 最終化でリプレイ中だけの設定（gc.auto）を外すため。
   * @param key 設定名
   */
  async unsetConfig(key: string): Promise<void> {
    await this.git.run(['config', '--local', '--unset', key], { cwd: this.dir, okExitCodes: [0, 5] });
  }

  /**
   * 1. 処理名: 一時コミットの作成
   * 2. 処理概要: ツリーから、固定の作成者・日時でコミットを作る。
   * 3. 実装理由: git 2.38 の merge-tree はコミットの祖先から base を決めるため、ツリーを一時コミットで包むため。
   * @param tree ツリー ID
   * @param parent 親コミット（なしは null）
   * @returns コミット ID
   */
  async syntheticCommit(tree: Sha, parent: Sha | null): Promise<Sha> {
    const args = ['commit-tree', tree, ...(parent === null ? [] : ['-p', parent]), '-m', 'histforge merge'];
    return (await this.git.runText(args, { cwd: this.dir, env: { ...SYNTHETIC_IDENTITY } })).trim();
  }

  /**
   * 1. 処理名: 3-way 合成
   * 2. 処理概要: base・ours・theirs のツリーを一時コミットで包み、`git merge-tree --write-tree` で合成する。
   * 3. 実装理由: 手動差分を後続コミットへ波及させるため（docs/domain.md 3.4）。
   * @param base 共通祖先のツリー
   * @param ours 合成先のツリー
   * @param theirs 取り込むツリー
   * @returns 合成結果（コンフリクト時はマーカー入りのツリーとファイル一覧）
   */
  async mergeTrees(base: Sha, ours: Sha, theirs: Sha): Promise<MergeOutcome> {
    const baseCommit = await this.syntheticCommit(base, null);
    const oursCommit = await this.syntheticCommit(ours, baseCommit);
    const theirsCommit = await this.syntheticCommit(theirs, baseCommit);
    const args = ['merge-tree', '--write-tree', '--name-only', '-z', '--no-messages', oursCommit, theirsCommit];
    const result = await this.git.run(args, { cwd: this.dir, okExitCodes: [0, 1] });
    const [tree, ...files] = result.stdout.toString('utf8').split('\0');
    if (result.exitCode === 0) return { kind: 'merged', tree: tree as Sha };
    return { kind: 'conflict', tree: tree as Sha, files: [...new Set(files.filter((file) => file !== ''))] };
  }
}

/**
 * 1. 処理名: 出力リポジトリでの手動差分合成器
 * 2. 処理概要: 書き込み待ちのオブジェクトを書き込んでから、手動差分を第1親から順に合成する。
 *    途中でコンフリクトした場合はその時点の結果を返す。
 * 3. 実装理由: ドメインの計画器へ git を使った合成を差し込むため。
 */
export class OutputRepoMerger implements TreeMerger {
  /**
   * 1. 処理名: 合成器の生成
   * 2. 処理概要: 出力リポジトリと、合成前に書き込みを済ませる関数を受け取る。
   * 3. 実装理由: 合成の入力（ルール変換後のツリー）が書き込み済みであることを保証するため。
   * @param repo 出力リポジトリ
   * @param flush 書き込み待ちを書き込む関数
   */
  constructor(
    private readonly repo: OutputRepo,
    private readonly flush: () => Promise<void>,
  ) {}

  /**
   * 1. 処理名: 手動差分の合成
   * 2. 処理概要: ours へ各合成指定を順に適用する。
   * 3. 実装理由: 複数の新しい親がそれぞれ手動差分を持つ場合も、第1親から順に取り込むため。
   * @param ours ルール変換後のツリー
   * @param merges 合成指定
   * @returns 合成結果
   */
  async merge(ours: Sha, merges: readonly ManualMerge[]): Promise<MergeOutcome> {
    await this.flush();
    let tree = ours;
    for (const merge of merges) {
      const outcome = await this.repo.mergeTrees(merge.base, tree, merge.theirs);
      if (outcome.kind === 'conflict') return outcome;
      tree = outcome.tree;
    }
    return { kind: 'merged', tree };
  }
}
