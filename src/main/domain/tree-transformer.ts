import { createDeleteMatcher, validatePathPattern } from '@shared/git-glob';
import type { DeleteRule, Sha } from '@shared/types';
import { classifyContent } from './content-class';
import {
  buildTreeFromFiles,
  type GitObjectReader,
  hashGitObject,
  type ObjectSink,
  parseTree,
  TREE_MODE,
  type TreeEntry,
} from './git-object';
import { applyReplaceRules, type CompiledReplaceRule, rulesForTarget } from './replace';
import { findCaseCollisions, type WindowsPathProblem, windowsPathProblem } from './windows-path';

const MODE_SUBMODULE = '160000';
const GITATTRIBUTES = '.gitattributes';
const LFS_FILTER = /filter=lfs/;

/** ルールごとのヒット件数（0件のルールは含めない）。 */
export type HitCounts = Record<string, number>;

/** 変換後のファイル。 */
export interface TransformedFile {
  origPath: string;
  origSha: Sha;
  path: string;
  mode: string;
  sha: Sha;
  pathHits: HitCounts;
  contentHits: HitCounts;
}

/** 削除ルールで除いたファイル。 */
export interface DeletedFile {
  path: string;
  mode: string;
  sha: Sha;
  ruleId: string;
}

/** 同じパスへ写像された異なるエントリ（ファイル同士、またはファイルとディレクトリ）。 */
export interface PathCollision {
  path: string;
  /** 衝突元の元パス（昇順）。 */
  sources: string[];
}

/** ツリー走査で見つかった注意事項。 */
export interface TreeFindings {
  submodules: string[];
  lfs: boolean;
  /** UTF-8 として不正な本文へ正規表現を適用したファイル（変換後パス）。 */
  nonUtf8Regex: string[];
  /** パス置換の結果が不正なパスになったファイル（元パス。元のパスのまま残す）。 */
  invalidRenames: string[];
  /** UTF-8 として解釈できない名前を含むパス。 */
  nonUtf8Names: string[];
}

/** ツリー変換の結果。 */
export interface TreeTransformResult {
  origTreeSha: Sha;
  treeSha: Sha;
  changed: boolean;
  files: TransformedFile[];
  deleted: DeletedFile[];
  collisions: PathCollision[];
  findings: TreeFindings;
  windowsProblems: { path: string; problem: WindowsPathProblem }[];
  caseCollisions: string[][];
}

/** ツリー変換の設定。 */
export interface TreeTransformOptions {
  compiled: readonly CompiledReplaceRule[];
  deleteRules: readonly DeleteRule[];
  binaryExtensionDenylist: readonly string[];
  /** 新しく作った blob・tree の受け口（リプレイ時のみ。Dry-Run では省略）。 */
  sink?: ObjectSink | undefined;
}

/** サブツリー単位の変換結果（キャッシュ単位）。 */
interface SubtreeResult {
  changed: boolean;
  files: TransformedFile[];
  deleted: DeletedFile[];
  findings: TreeFindings;
}

/** blob 本文の変換結果（キャッシュ単位）。 */
interface BlobResult {
  sha: Sha;
  hits: HitCounts;
  nonUtf8Regex: boolean;
  lfs: boolean;
}

/**
 * 1. 処理名: 空の注意事項
 * 2. 処理概要: 何も見つかっていない状態の注意事項を作る。
 * 3. 実装理由: サブツリーごとの結果を合成する初期値として使うため。
 * @returns 空の注意事項
 */
function emptyFindings(): TreeFindings {
  return { submodules: [], lfs: false, nonUtf8Regex: [], invalidRenames: [], nonUtf8Names: [] };
}

/**
 * 1. 処理名: 注意事項の合成
 * 2. 処理概要: サブツリーの注意事項を親の注意事項へ加える。
 * 3. 実装理由: サブツリー単位でキャッシュした結果をルートツリーの結果へまとめるため。
 * @param target 加える先（更新される）
 * @param source 加える注意事項
 */
function mergeFindings(target: TreeFindings, source: TreeFindings): void {
  target.submodules.push(...source.submodules);
  target.lfs ||= source.lfs;
  target.nonUtf8Regex.push(...source.nonUtf8Regex);
  target.invalidRenames.push(...source.invalidRenames);
  target.nonUtf8Names.push(...source.nonUtf8Names);
}

/**
 * 1. 処理名: ヒット件数の絞り込み
 * 2. 処理概要: 0件のルールを除いたヒット件数を返す。
 * 3. 実装理由: 集計・表示で「ヒットしたルール」だけを扱えるようにするため。
 * @param hits ルールごとのヒット件数
 * @returns 1件以上のルールだけのヒット件数
 */
function nonZeroHits(hits: HitCounts): HitCounts {
  return Object.fromEntries(Object.entries(hits).filter(([, count]) => count > 0));
}

/**
 * 1. 処理名: ツリー変換器
 * 2. 処理概要: 1つのコミットのツリーへ削除・パス置換・本文置換（docs/domain.md 第3節の 1〜3）を適用し、
 *    変換後のツリー ID・ファイル一覧・衝突・注意事項を求める。
 * 3. 実装理由: Dry-Run とリプレイで同じ変換規則を使い、オブジェクトを書き込まずに結果を予測するため。
 *    サブツリーと blob の変換結果をキャッシュし、コミット間で共有される部分を再計算しない。
 */
export class TreeTransformer {
  private readonly matchDelete: (gitPath: string) => string | null;
  private readonly pathRules: CompiledReplaceRule[];
  private readonly subtreeCache = new Map<string, Promise<SubtreeResult>>();
  private readonly blobCache = new Map<string, Promise<BlobResult>>();
  /** 読み出した元の tree の ID（書き込み不要な tree の判定用）。 */
  private readonly originalTrees = new Set<Sha>();

  /**
   * 1. 処理名: ツリー変換器の生成
   * 2. 処理概要: 削除ルールの照合器とパス置換ルールを準備する。
   * 3. 実装理由: ルールの準備をコミットごとに繰り返さないため。
   * @param reader オブジェクト読み出し口
   * @param options 変換の設定
   */
  constructor(
    private readonly reader: GitObjectReader,
    private readonly options: TreeTransformOptions,
  ) {
    this.matchDelete = createDeleteMatcher(options.deleteRules);
    this.pathRules = rulesForTarget(options.compiled, 'filePath');
  }

  /**
   * 1. 処理名: ツリー変換
   * 2. 処理概要: ルートツリーを変換し、衝突・Windows 非互換パス・大文字小文字の衝突を判定して結果を返す。
   * 3. 実装理由: コミット単位の変換結果を Dry-Run の集計とリプレイの入力に使うため。
   * @param treeSha 元のルートツリー ID
   * @returns 変換結果
   */
  async transform(treeSha: Sha): Promise<TreeTransformResult> {
    const subtree = await this.walk(treeSha, '');
    const { files, collisions } = resolveCollisions(subtree.files);
    const paths = files.map((file) => file.path);
    return {
      origTreeSha: treeSha,
      treeSha: subtree.changed ? buildTreeFromFiles(files, (sha, content) => this.emitTree(sha, content)) : treeSha,
      changed: subtree.changed,
      files: subtree.files,
      deleted: subtree.deleted,
      collisions,
      findings: subtree.findings,
      windowsProblems: paths.flatMap((path) => {
        const problem = windowsPathProblem(path);
        return problem ? [{ path, problem }] : [];
      }),
      caseCollisions: findCaseCollisions(paths),
    };
  }

  /**
   * 1. 処理名: 新しい tree の通知
   * 2. 処理概要: 組み立てた tree のうち、元のリポジトリに無いものだけを受け口へ渡す。
   * 3. 実装理由: 変更のないサブツリーは元と同じ ID になり書き込み不要なため、書き込み量を変更分に抑えるため。
   * @param sha tree の ID
   * @param content tree の内容
   */
  private emitTree(sha: Sha, content: Buffer): void {
    if (!this.originalTrees.has(sha)) this.options.sink?.add('tree', sha, content);
  }

  /**
   * 1. 処理名: サブツリー走査（キャッシュ付き）
   * 2. 処理概要: ツリー ID と親パスの組ごとに変換結果をキャッシュする。
   * 3. 実装理由: パス置換はフルパスに依存するため親パスもキーに含め、同じ位置の同じサブツリーを再計算しないため。
   * @param treeSha サブツリー ID
   * @param prefix サブツリーの元パス（末尾 `/` 付き、ルートは空文字）
   * @returns サブツリーの変換結果
   */
  private walk(treeSha: Sha, prefix: string): Promise<SubtreeResult> {
    const key = `${treeSha}:${prefix}`;
    let result = this.subtreeCache.get(key);
    if (!result) {
      result = this.walkUncached(treeSha, prefix);
      this.subtreeCache.set(key, result);
    }
    return result;
  }

  /**
   * 1. 処理名: サブツリー走査
   * 2. 処理概要: tree を読み、各エントリをサブツリーなら再帰、ファイルなら変換して結果を合成する。
   * 3. 実装理由: tree の階層をたどってすべてのファイルへルールを適用するため。
   * @param treeSha サブツリー ID
   * @param prefix サブツリーの元パス
   * @returns サブツリーの変換結果
   */
  private async walkUncached(treeSha: Sha, prefix: string): Promise<SubtreeResult> {
    const object = await this.reader.read(treeSha);
    if (object?.type !== 'tree') throw new Error(`tree オブジェクトを読み出せません: ${treeSha}`);
    this.originalTrees.add(treeSha);
    const result: SubtreeResult = { changed: false, files: [], deleted: [], findings: emptyFindings() };
    for (const entry of parseTree(object.content)) {
      const path = `${prefix}${entry.name}`;
      if (entry.name.includes('�')) result.findings.nonUtf8Names.push(path);
      if (entry.mode === TREE_MODE) {
        const child = await this.walk(entry.sha, `${path}/`);
        result.changed ||= child.changed;
        result.files.push(...child.files);
        result.deleted.push(...child.deleted);
        mergeFindings(result.findings, child.findings);
      } else {
        await this.transformEntry(entry, path, result);
      }
    }
    return result;
  }

  /**
   * 1. 処理名: ファイルエントリの変換
   * 2. 処理概要: 削除判定 → パス置換 → 本文置換の順に適用し、結果をサブツリーの結果へ加える。
   * 3. 実装理由: docs/domain.md 第3節の適用順（削除したファイルには以降の置換を行わない）を守るため。
   * @param entry tree エントリ
   * @param origPath 元パス
   * @param result サブツリーの変換結果（更新される）
   */
  private async transformEntry(entry: TreeEntry, origPath: string, result: SubtreeResult): Promise<void> {
    const ruleId = this.matchDelete(origPath);
    if (ruleId !== null) {
      result.deleted.push({ path: origPath, mode: entry.mode, sha: entry.sha, ruleId });
      result.changed = true;
      return;
    }
    const path = this.renamePath(origPath, result.findings);
    if (entry.mode === MODE_SUBMODULE) result.findings.submodules.push(path.path);
    const blob = await this.transformBlob(entry, path.path);
    if (blob.nonUtf8Regex) result.findings.nonUtf8Regex.push(path.path);
    result.findings.lfs ||= blob.lfs;
    result.changed ||= path.path !== origPath || blob.sha !== entry.sha;
    result.files.push({
      origPath,
      origSha: entry.sha,
      path: path.path,
      mode: entry.mode,
      sha: blob.sha,
      pathHits: path.hits,
      contentHits: blob.hits,
    });
  }

  /**
   * 1. 処理名: パス置換
   * 2. 処理概要: パス置換ルールをフルパスへ適用する。結果が不正なパスなら元のパスのまま残し、注意事項へ記録する。
   * 3. 実装理由: ディレクトリ名の置換も含めてパス全体へ適用し、不正なツリーを作らないため。
   * @param origPath 元パス
   * @param findings 注意事項（更新される）
   * @returns 置換後のパスとヒット件数
   */
  private renamePath(origPath: string, findings: TreeFindings): { path: string; hits: HitCounts } {
    if (this.pathRules.length === 0) return { path: origPath, hits: {} };
    const replaced = applyReplaceRules(Buffer.from(origPath, 'utf8'), this.pathRules);
    if (!replaced.changed) return { path: origPath, hits: {} };
    const path = replaced.bytes.toString('utf8');
    if (validatePathPattern(path) !== null || path.split('/').includes('')) {
      findings.invalidRenames.push(origPath);
      return { path: origPath, hits: {} };
    }
    return { path, hits: nonZeroHits(replaced.hits) };
  }

  /**
   * 1. 処理名: blob 変換（キャッシュ付き）
   * 2. 処理概要: 本文置換ルールと `.gitattributes` の判定が不要な blob は読まずに元のまま返し、
   *    必要なものは blob ID と適用ルールの組ごとに結果をキャッシュする。
   * 3. 実装理由: 大きな履歴でも blob の読み出しを最小限にするため。
   * @param entry tree エントリ
   * @param path 置換後のパス
   * @returns blob の変換結果
   */
  private transformBlob(entry: TreeEntry, path: string): Promise<BlobResult> {
    const rules = rulesForTarget(this.options.compiled, 'fileContent', path);
    const isAttributes = path === GITATTRIBUTES || path.endsWith(`/${GITATTRIBUTES}`);
    if (entry.mode === MODE_SUBMODULE || (rules.length === 0 && !isAttributes)) {
      return Promise.resolve({ sha: entry.sha, hits: {}, nonUtf8Regex: false, lfs: false });
    }
    const key = `${entry.sha}:${entry.mode}:${path.slice(path.lastIndexOf('/') + 1)}:${rules.map((rule) => rule.id).join(',')}`;
    let result = this.blobCache.get(key);
    if (!result) {
      result = this.transformBlobUncached(entry, path, rules);
      this.blobCache.set(key, result);
    }
    return result;
  }

  /**
   * 1. 処理名: blob 変換
   * 2. 処理概要: blob を読み、分類（バイナリ・シンボリックリンク・LFS 等）に応じて本文置換を適用する。
   * 3. 実装理由: テキストと判定したファイルだけを置換し、LFS の利用を検出するため（docs/domain.md 3.1）。
   * @param entry tree エントリ
   * @param path 置換後のパス
   * @param rules 適用する本文置換ルール
   * @returns blob の変換結果
   */
  private async transformBlobUncached(
    entry: TreeEntry,
    path: string,
    rules: readonly CompiledReplaceRule[],
  ): Promise<BlobResult> {
    const object = await this.reader.read(entry.sha);
    if (object?.type !== 'blob') throw new Error(`blob オブジェクトを読み出せません: ${entry.sha}`);
    const kind = classifyContent({ mode: entry.mode, path }, object.content, this.options.binaryExtensionDenylist);
    const lfs =
      kind === 'lfs_pointer' || (path.endsWith(GITATTRIBUTES) && LFS_FILTER.test(object.content.toString('latin1')));
    if (kind !== 'text' || rules.length === 0) return { sha: entry.sha, hits: {}, nonUtf8Regex: false, lfs };
    const replaced = applyReplaceRules(object.content, rules);
    const sha = replaced.changed ? hashGitObject('blob', replaced.bytes) : entry.sha;
    if (replaced.changed) this.options.sink?.add('blob', sha, replaced.bytes);
    return {
      sha,
      hits: nonZeroHits(replaced.hits),
      nonUtf8Regex: replaced.nonUtf8Regex,
      lfs,
    };
  }
}

/**
 * 1. 処理名: パス衝突の解決
 * 2. 処理概要: 同じパスへ写像されたファイルを、同一 blob・同一モードなら1つに統合し、異なれば衝突とする。
 *    ファイルのパスが別のファイルのディレクトリ部分と一致する場合も衝突とする。衝突時は元パス順で先のものを残す。
 * 3. 実装理由: 自動上書きせずに衝突を報告し（docs/domain.md 第3節の 2）、予測用のツリーを組み立てられる一覧を作るため。
 * @param files 変換後のファイル一覧
 * @returns 重複を除いたファイル一覧と衝突一覧
 */
function resolveCollisions(files: readonly TransformedFile[]): {
  files: TransformedFile[];
  collisions: PathCollision[];
} {
  const byPath = groupByPath(files);
  const collisions: PathCollision[] = [];
  const kept: TransformedFile[] = [];
  for (const [path, group] of byPath) {
    const first = group[0] as TransformedFile;
    if (group.some((file) => file.sha !== first.sha || file.mode !== first.mode)) {
      collisions.push({ path, sources: group.map((file) => file.origPath) });
    }
    kept.push(first);
  }
  const directoryCollisions = findDirectoryCollisions(kept, byPath);
  collisions.push(...directoryCollisions.collisions);
  return {
    files: kept.filter((file) => !directoryCollisions.shadowed.has(file.path)),
    collisions: collisions.sort((a, b) => (a.path < b.path ? -1 : 1)),
  };
}

/**
 * 1. 処理名: パスごとのグループ化
 * 2. 処理概要: 変換後のパスごとにファイルを元パス順でまとめる。
 * 3. 実装理由: 同じパスへ写像されたファイルを見つけるため。
 * @param files 変換後のファイル一覧
 * @returns パス → ファイル一覧（元パス昇順）
 */
function groupByPath(files: readonly TransformedFile[]): Map<string, TransformedFile[]> {
  const byPath = new Map<string, TransformedFile[]>();
  for (const file of [...files].sort((a, b) => (a.origPath < b.origPath ? -1 : 1))) {
    const group = byPath.get(file.path) ?? [];
    group.push(file);
    byPath.set(file.path, group);
  }
  return byPath;
}

/**
 * 1. 処理名: ファイルとディレクトリの衝突検出
 * 2. 処理概要: あるファイルのパスが、別のファイルのパスの途中のディレクトリと一致するものを検出する。
 * 3. 実装理由: `a` というファイルと `a/b` というファイルは同じツリーに置けないため。
 * @param files 重複を除いたファイル一覧
 * @param byPath パス → 衝突元ファイル一覧
 * @returns 衝突一覧と、ツリーから除くファイルのパス
 */
function findDirectoryCollisions(
  files: readonly TransformedFile[],
  byPath: ReadonlyMap<string, TransformedFile[]>,
): { collisions: PathCollision[]; shadowed: Set<string> } {
  const directories = new Map<string, string[]>();
  for (const file of files) {
    const segments = file.path.split('/');
    for (let depth = 1; depth < segments.length; depth++) {
      const directory = segments.slice(0, depth).join('/');
      if (byPath.has(directory)) directories.set(directory, [...(directories.get(directory) ?? []), file.origPath]);
    }
  }
  const collisions = [...directories].map(([path, inside]) => ({
    path,
    sources: [...(byPath.get(path) ?? []).map((file) => file.origPath), ...inside].sort(),
  }));
  return { collisions, shadowed: new Set(directories.keys()) };
}
