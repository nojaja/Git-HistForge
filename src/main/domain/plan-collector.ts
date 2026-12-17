import type { DeletedPathSummary, PlanWarning, RuleHitSummary, Sha } from '@shared/types';
import type { UnresolvedHash } from './commit-rewrite';
import type { TreeTransformResult } from './tree-transformer';

/** 警告対象のコミット（結果の種別を含む）。 */
export interface WarningCommitView {
  origSha: Sha;
  outcome: string;
  becameNonMerge: boolean;
  signatureDropped: boolean;
}

/**
 * 1. 処理名: 一覧を持つ警告の作成
 * 2. 処理概要: 一覧が空でなければ警告を1件作り、空なら作らない。
 * 3. 実装理由: 種別ごとの集約警告を同じ手順で作るため。
 * @param code 警告種別
 * @param severity 重大度
 * @param field 一覧を入れる項目
 * @param items 一覧
 * @returns 警告（0件または1件）
 */
function listWarning(
  code: PlanWarning['code'],
  severity: PlanWarning['severity'],
  field: 'commits' | 'paths',
  items: readonly string[],
): PlanWarning[] {
  return items.length === 0 ? [] : [{ code, severity, [field]: [...items] }];
}

/**
 * 1. 処理名: Dry-Run 集計器
 * 2. 処理概要: コミットごとのツリー変換結果・ヒット・解決できない旧ハッシュを集計し、削除パス一覧・ルール別ヒット・警告一覧を作る。
 * 3. 実装理由: 計画の組み立て（親の写像・空判定）と表示用の集計を分け、それぞれを単純に保つため。
 */
export class PlanCollector {
  private readonly deleted = new Map<string, { ruleIds: Set<string>; commits: number }>();
  private readonly hits = new Map<string, RuleHitSummary>();
  private readonly collisions = new Map<string, PlanWarning>();
  private readonly unresolved: PlanWarning[] = [];
  private readonly submodules = new Set<string>();
  private readonly nonUtf8Regex = new Set<string>();
  private readonly invalidRenames = new Set<string>();
  private readonly nonUtf8Names = new Set<string>();
  private readonly windows = new Map<string, string>();
  private readonly caseCollisions = new Map<string, string[]>();
  private lfs = false;

  /**
   * 1. 処理名: ツリー変換結果の集計
   * 2. 処理概要: 削除パス・衝突（初出のみ）・注意事項を集計する。
   * 3. 実装理由: 全コミットのツリーで見つかった事項を重複なく警告にするため。
   * @param commit 元コミット
   * @param tree ツリー変換結果
   */
  addTree(commit: Sha, tree: TreeTransformResult): void {
    for (const file of tree.deleted) {
      const summary = this.deleted.get(file.path) ?? { ruleIds: new Set<string>(), commits: 0 };
      summary.ruleIds.add(file.ruleId);
      summary.commits += 1;
      this.deleted.set(file.path, summary);
    }
    for (const collision of tree.collisions) {
      const key = `${collision.path}\0${collision.sources.join('\0')}`;
      if (!this.collisions.has(key)) {
        this.collisions.set(key, { code: 'PATH_COLLISION', severity: 'warning', commit, ...collision });
      }
    }
    this.addFindings(tree);
  }

  /**
   * 1. 処理名: 注意事項の集計
   * 2. 処理概要: Submodule・LFS・非UTF-8・不正なパス・Windows 非互換・大文字小文字の衝突を集計する。
   * 3. 実装理由: addTree の処理を短く保つため。
   * @param tree ツリー変換結果
   */
  private addFindings(tree: TreeTransformResult): void {
    const { findings } = tree;
    for (const path of findings.submodules) this.submodules.add(path);
    for (const path of findings.nonUtf8Regex) this.nonUtf8Regex.add(path);
    for (const path of findings.invalidRenames) this.invalidRenames.add(path);
    for (const path of findings.nonUtf8Names) this.nonUtf8Names.add(path);
    this.lfs ||= findings.lfs;
    for (const { path, problem } of tree.windowsProblems) this.windows.set(path, problem);
    for (const group of tree.caseCollisions) this.caseCollisions.set(group.join('\0'), group);
  }

  /**
   * 1. 処理名: ルール別ヒットの集計
   * 2. 処理概要: 1コミット分のヒット件数を加え、ヒットしたルールのコミット数を1増やす。
   * 3. 実装理由: 「置換がヒットするコミット一覧」とルール別件数を表示するため。
   * @param hits 1コミット分のルール別ヒット件数
   */
  addCommitHits(hits: Readonly<Record<string, number>>): void {
    for (const [id, count] of Object.entries(hits)) {
      const summary = this.hits.get(id) ?? { commits: 0, occurrences: 0 };
      summary.commits += 1;
      summary.occurrences += count;
      this.hits.set(id, summary);
    }
  }

  /**
   * 1. 処理名: 解決できない旧ハッシュの記録
   * 2. 処理概要: 1コミット分の解決できない旧ハッシュを警告として記録する。
   * 3. 実装理由: メッセージ中の参照が書き換わらないことを事前に知らせるため（docs/domain.md 2.2.2）。
   * @param commit 元コミット
   * @param list 解決できなかった旧ハッシュ
   */
  addUnresolved(commit: Sha, list: readonly UnresolvedHash[]): void {
    for (const { token, reason } of list) {
      this.unresolved.push({ code: 'UNRESOLVED_HASH', severity: 'warning', commit, token, reason });
    }
  }

  /**
   * 1. 処理名: 削除パス一覧
   * 2. 処理概要: 削除対象パスを昇順で、適用ルールとコミット数（延べ）付きで返す。
   * 3. 実装理由: Dry-Run の「削除対象となるファイルパス一覧と延べヒットコミット数」を表示するため。
   * @returns 削除パス一覧
   */
  deletedPaths(): DeletedPathSummary[] {
    return [...this.deleted]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([path, summary]) => ({ path, ruleIds: [...summary.ruleIds].sort(), commits: summary.commits }));
  }

  /**
   * 1. 処理名: ルール別ヒット一覧
   * 2. 処理概要: ルール ID → ヒットしたコミット数・件数を返す。
   * 3. 実装理由: Dry-Run でルールごとの効果を表示するため。
   * @returns ルール別ヒット
   */
  ruleHits(): Record<string, RuleHitSummary> {
    return Object.fromEntries(this.hits);
  }

  /**
   * 1. 処理名: 警告一覧
   * 2. 処理概要: コミットの結果に基づく警告と、集計した注意事項を警告一覧にする。
   * 3. 実装理由: Plan 画面と MCP へ1つの一覧で警告・エラーを返すため。
   * @param commits 計画済みコミット（トポロジカル順）
   * @returns 警告一覧
   */
  warnings(commits: readonly WarningCommitView[]): PlanWarning[] {
    const shasWhere = (predicate: (commit: WarningCommitView) => boolean): Sha[] =>
      commits.filter(predicate).map((commit) => commit.origSha);
    return [
      ...listWarning('NON_UTF8_PATH', 'error', 'paths', [...this.nonUtf8Names]),
      ...listWarning('INVALID_RENAMED_PATH', 'error', 'paths', [...this.invalidRenames]),
      ...listWarning(
        'DROPPED_COMMITS',
        'warning',
        'commits',
        shasWhere((c) => c.outcome === 'dropped_empty'),
      ),
      ...listWarning(
        'MERGE_BECOMES_NON_MERGE',
        'warning',
        'commits',
        shasWhere((c) => c.becameNonMerge && c.outcome !== 'dropped_empty'),
      ),
      ...listWarning(
        'SIGNATURE_DROPPED',
        'warning',
        'commits',
        shasWhere((c) => c.signatureDropped),
      ),
      ...this.collisions.values(),
      ...this.unresolved,
      ...listWarning('SUBMODULE_DETECTED', 'warning', 'paths', [...this.submodules]),
      ...(this.lfs ? [{ code: 'LFS_DETECTED' as const, severity: 'warning' as const }] : []),
      ...listWarning('NON_UTF8_REGEX', 'warning', 'paths', [...this.nonUtf8Regex]),
      ...[...this.windows].map(([path, problem]) => ({
        code: 'WINDOWS_INCOMPATIBLE_PATH' as const,
        severity: 'warning' as const,
        path,
        problem,
      })),
      ...[...this.caseCollisions.values()].map((paths) => ({
        code: 'CASE_COLLISION' as const,
        severity: 'warning' as const,
        paths,
      })),
    ];
  }
}
