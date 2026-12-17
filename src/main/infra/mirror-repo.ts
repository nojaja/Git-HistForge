import type { Sha, TagSnapshot } from '@shared/types';
import type { DagCommit } from '../domain/dag';
import type { GitCli } from './git-cli';

/** 参照のスナップショット。 */
export interface RefsSnapshot {
  /** ブランチ名（`refs/heads/` を除いた名前）→ 先端コミット。 */
  heads: Record<string, Sha>;
  tags: TagSnapshot[];
  /** `refs/heads/*`・`refs/tags/*` 以外の参照（出力リポジトリへ作成しない、docs/domain.md 2.4）。 */
  otherRefs: string[];
}

const HEADS_PREFIX = 'refs/heads/';
const TAGS_PREFIX = 'refs/tags/';

/**
 * 1. 処理名: 改行区切りの行分割
 * 2. 処理概要: 標準出力を行に分け、空行を除く。
 * 3. 実装理由: git の出力の解析で共通に使うため。
 * @param text 標準出力
 * @returns 行一覧
 */
function lines(text: string): string[] {
  return text.split('\n').filter((line) => line !== '');
}

/**
 * 1. 処理名: タグの最終ターゲットの取得
 * 2. 処理概要: `cat-file --batch-check` へ `<タグ>^{}` を渡し、タグの連鎖を剥がした最終オブジェクトと種別を求める。
 * 3. 実装理由: タグを指すタグも含めて付け替え対象を判定するため（docs/domain.md 2.4）。1回のプロセス起動で全タグを処理する。
 * @param git GitCli
 * @param dir リポジトリ
 * @param refs タグの参照名一覧
 * @returns 参照名 → 最終オブジェクトの SHA と種別
 */
async function peelTags(git: GitCli, dir: string, refs: readonly string[]): Promise<Map<string, [Sha, string]>> {
  if (refs.length === 0) return new Map();
  const input = refs.map((ref) => `${ref}^{}\n`).join('');
  const output = await git.runText(['cat-file', '--batch-check=%(objectname) %(objecttype)'], { cwd: dir, input });
  const peeled = lines(output).map((line) => line.split(' ') as [Sha, string]);
  return new Map(refs.map((ref, index) => [ref, peeled[index] as [Sha, string]]));
}

/**
 * 1. 処理名: 参照スナップショットの取得
 * 2. 処理概要: `for-each-ref` で全参照を読み、ブランチ・タグ（軽量／注釈付き、最終ターゲット）・その他の参照に分ける。
 * 3. 実装理由: 取り込み時点の参照を session.json へ記録し、付け替え・Dry-Run の警告に使うため。
 * @param git GitCli
 * @param dir リポジトリ（ミラー）
 * @returns 参照スナップショット
 */
export async function readRefsSnapshot(git: GitCli, dir: string): Promise<RefsSnapshot> {
  const output = await git.runText(['for-each-ref', '--format=%(objectname) %(objecttype) %(refname)'], { cwd: dir });
  const refs = lines(output).map((line) => {
    const [sha, type, ...name] = line.split(' ');
    return { sha: sha as Sha, type: type as string, name: name.join(' ') };
  });
  const tagRefs = refs.filter((ref) => ref.name.startsWith(TAGS_PREFIX));
  const peeled = await peelTags(
    git,
    dir,
    tagRefs.map((ref) => ref.name),
  );
  return {
    heads: Object.fromEntries(
      refs
        .filter((ref) => ref.name.startsWith(HEADS_PREFIX))
        .map((ref) => [ref.name.slice(HEADS_PREFIX.length), ref.sha]),
    ),
    tags: tagRefs.map((ref) => {
      const [targetSha, targetType] = peeled.get(ref.name) as [Sha, string];
      const annotated = ref.type === 'tag';
      return {
        name: ref.name.slice(TAGS_PREFIX.length),
        kind: annotated ? 'annotated' : 'lightweight',
        tagObjectSha: annotated ? ref.sha : null,
        targetSha,
        targetType: targetType as TagSnapshot['targetType'],
      };
    }),
    otherRefs: refs
      .filter((ref) => !ref.name.startsWith(HEADS_PREFIX) && !ref.name.startsWith(TAGS_PREFIX))
      .map((ref) => ref.name),
  };
}

/**
 * 1. 処理名: DAG の取得
 * 2. 処理概要: `rev-list --branches --parents --timestamp` で全ブランチから到達可能なコミットの親と Committer 日時を読む。
 * 3. 実装理由: トポロジカルソート・Squash 検証・履歴グラフの入力に使うため。1回のプロセス起動で全コミットを読む。
 * @param git GitCli
 * @param dir リポジトリ（ミラー）
 * @returns SHA → DAG のコミット
 */
export async function readDag(git: GitCli, dir: string): Promise<Map<Sha, DagCommit>> {
  const output = await git.runText(['rev-list', '--branches', '--parents', '--timestamp'], { cwd: dir });
  return new Map(
    lines(output).map((line) => {
      const [time, sha, ...parents] = line.split(' ');
      return [sha as Sha, { sha: sha as Sha, parents, committerTime: Number(time) }];
    }),
  );
}

/**
 * 1. 処理名: 既定ブランチの取得
 * 2. 処理概要: HEAD が指すブランチ名を返す。HEAD がブランチを指さない（detached）場合は null。
 * 3. 実装理由: Plan 画面の既定選択と完了時の HEAD 設定に使うため。
 * @param git GitCli
 * @param dir リポジトリ
 * @returns ブランチ名（なければ null）
 */
export async function readDefaultBranch(git: GitCli, dir: string): Promise<string | null> {
  const result = await git.run(['symbolic-ref', '-q', '--short', 'HEAD'], { cwd: dir, okExitCodes: [0, 1] });
  return result.exitCode === 0 ? result.stdout.toString('utf8').trim() : null;
}

/**
 * 1. 処理名: オブジェクト形式の取得
 * 2. 処理概要: `rev-parse --show-object-format` でリポジトリのハッシュ形式を返す。
 * 3. 実装理由: SHA-256 リポジトリを初版非対応として取り込み時に止めるため（docs/specs/workspace-and-session.md 3.2）。
 * @param git GitCli
 * @param dir リポジトリ
 * @returns オブジェクト形式
 */
export async function readObjectFormat(git: GitCli, dir: string): Promise<'sha1' | 'sha256'> {
  const format = (await git.runText(['rev-parse', '--show-object-format'], { cwd: dir })).trim();
  if (format !== 'sha1' && format !== 'sha256') throw new Error(`未知のオブジェクト形式です: ${format}`);
  return format;
}

/**
 * 1. 処理名: shallow 判定
 * 2. 処理概要: `rev-parse --is-shallow-repository` で履歴が欠けたリポジトリかを判定する。
 * 3. 実装理由: 履歴の一部しかないリポジトリを書き換えると親のない偽のルートができるため、取り込みを止める。
 * @param git GitCli
 * @param dir リポジトリ
 * @returns shallow なら true
 */
export async function isShallowRepository(git: GitCli, dir: string): Promise<boolean> {
  return (await git.runText(['rev-parse', '--is-shallow-repository'], { cwd: dir })).trim() === 'true';
}

/** ローカルリポジトリの作業ツリーの状態。 */
export type WorkingTreeStatus = 'clean' | 'dirty' | 'no_working_tree';

/**
 * 1. 処理名: 作業ツリーの変更有無の取得
 * 2. 処理概要: 作業ツリーを持つリポジトリなら `status --porcelain` で未コミットの変更有無を返す。
 *    index を更新しないよう GIT_OPTIONAL_LOCKS=0（共通の環境変数）で実行する。
 * 3. 実装理由: ローカル取り込み時に「コミット済み履歴のみを取り込む」旨を通知するため（docs/specs/workspace-and-session.md 3.2）。
 * @param git GitCli
 * @param dir 入力リポジトリ
 * @returns 作業ツリーの状態
 */
export async function readWorkingTreeStatus(git: GitCli, dir: string): Promise<WorkingTreeStatus> {
  const inside = await git.run(['rev-parse', '--is-inside-work-tree'], { cwd: dir, okExitCodes: [0, 128] });
  if (inside.stdout.toString('utf8').trim() !== 'true') return 'no_working_tree';
  const status = await git.runText(['status', '--porcelain'], { cwd: dir });
  return status.trim() === '' ? 'clean' : 'dirty';
}
