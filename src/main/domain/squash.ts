import type { Sha, SquashDirective } from '@shared/types';
import { buildChildrenIndex, type DagCommit } from './dag';

/** Squash 指定の検証エラー種別。 */
export type SquashErrorCode =
  'COMMIT_NOT_IN_DAG' | 'MERGE_COMMIT' | 'NOT_DIRECT_PARENT' | 'PARENT_HAS_OTHER_CHILDREN' | 'DUPLICATE_SQUASH';

/** Squash 指定の検証エラー。`commit` は統合される側 B。 */
export interface SquashError {
  commit: Sha;
  code: SquashErrorCode;
  message: string;
}

/** 参照（ブランチ先端・タグ）が統合後コミットへ移動する警告。 */
export interface SquashRefWarning {
  /** 参照が付いている統合元コミット。 */
  commit: Sha;
  code: 'REFS_WILL_MOVE';
  refs: string[];
  /** 参照の移動先（統合グループの最終コミット）。 */
  movesTo: Sha;
}

/** 1コミットに統合されるコミット群（親 → 子の順）。最終コミットのツリーと統合後メタデータで1コミットを作る。 */
export interface SquashGroup {
  members: Sha[];
  final: Sha;
}

/**
 * 1. 処理名: Squash 検証結果
 * 2. 処理概要: Squash 指定の検証エラー・参照移動警告・統合グループの一覧。
 * 3. 実装理由: Plan 画面のブロック表示・警告表示と、リプレイ時のグループ処理に同じ結果を使うため。
 */
export interface SquashValidation {
  errors: SquashError[];
  warnings: SquashRefWarning[];
  groups: SquashGroup[];
}

/**
 * 1. 処理名: Squash 検証の対象 DAG
 * 2. 処理概要: 検証に使うコミット表と、対象ブランチから到達可能なコミットの集合。
 * 3. 実装理由: 分岐判定を選択ブランチの DAG 内で行うため（docs/domain.md 3.2 条件2）。
 */
export interface SquashDagContext {
  commits: ReadonlyMap<Sha, DagCommit>;
  included: ReadonlySet<Sha>;
}

const ERROR_MESSAGES: Readonly<Record<SquashErrorCode, string>> = Object.freeze({
  COMMIT_NOT_IN_DAG: '対象ブランチに含まれないコミットは統合できません',
  MERGE_COMMIT: 'マージコミットは統合できません',
  NOT_DIRECT_PARENT: '統合先は統合するコミットの唯一の親である必要があります',
  PARENT_HAS_OTHER_CHILDREN: '統合先から別のブランチが分岐しているため統合できません',
  DUPLICATE_SQUASH: '同じコミットが重複して指定されています',
});

/**
 * 1. 処理名: 単一 Squash 指定の制約判定
 * 2. 処理概要: 統合される B と統合先 A について、docs/domain.md 3.2 の条件1・2を判定する。
 * 3. 実装理由: 指定ごとのエラー種別を、分岐の少ない手順で判定するため。
 * @param directive Squash 指定
 * @param dag 対象 DAG
 * @param children 子コミット索引
 * @returns エラー種別（問題なければ null）
 */
function checkDirective(
  directive: SquashDirective,
  dag: SquashDagContext,
  children: ReadonlyMap<Sha, Sha[]>,
): SquashErrorCode | null {
  const commit = dag.included.has(directive.commit) ? dag.commits.get(directive.commit) : undefined;
  if (!commit || !dag.included.has(directive.into)) return 'COMMIT_NOT_IN_DAG';
  if (commit.parents.length > 1) return 'MERGE_COMMIT';
  if (commit.parents[0] !== directive.into) return 'NOT_DIRECT_PARENT';
  const siblings = children.get(directive.into) ?? [];
  return siblings.length === 1 ? null : 'PARENT_HAS_OTHER_CHILDREN';
}

/**
 * 1. 処理名: 統合グループの構築
 * 2. 処理概要: 有効な「B → A」の対応から、連鎖（A ← B ← C）を1グループとしてまとめる。
 * 3. 実装理由: 連鎖統合を、最終コミットで1コミットとして生成する単位に変換するため（docs/domain.md 3.2 条件3）。
 * @param intoByCommit 統合される B → 統合先 A
 * @returns 統合グループ一覧（起点の SHA 昇順）
 */
function buildGroups(intoByCommit: ReadonlyMap<Sha, Sha>): SquashGroup[] {
  const nextByInto = new Map<Sha, Sha>();
  for (const [commit, into] of intoByCommit) nextByInto.set(into, commit);
  const starts = [...nextByInto.keys()].filter((sha) => !intoByCommit.has(sha)).sort();
  return starts.map((start) => {
    const members = [start];
    for (let next = nextByInto.get(start); next !== undefined; next = nextByInto.get(next)) {
      members.push(next);
    }
    return { members, final: members.at(-1) as Sha };
  });
}

/**
 * 1. 処理名: 参照移動警告の生成
 * 2. 処理概要: 統合グループの最終以外のコミットに付いた参照について、最終コミットへ移動する警告を作る。
 * 3. 実装理由: ブランチ先端・タグが統合後コミットへ移動することを事前に明示するため（docs/domain.md 3.2 条件4）。
 * @param groups 統合グループ一覧
 * @param refsByCommit コミット → 付いている参照名
 * @returns 警告一覧
 */
function buildRefWarnings(
  groups: readonly SquashGroup[],
  refsByCommit: ReadonlyMap<Sha, readonly string[]>,
): SquashRefWarning[] {
  return groups.flatMap((group) =>
    group.members
      .slice(0, -1)
      .filter((sha) => (refsByCommit.get(sha)?.length ?? 0) > 0)
      .map((sha) => ({
        commit: sha,
        code: 'REFS_WILL_MOVE' as const,
        refs: [...(refsByCommit.get(sha) ?? [])],
        movesTo: group.final,
      })),
  );
}

/**
 * 1. 処理名: Squash 指定の検証
 * 2. 処理概要: 各 Squash 指定を docs/domain.md 3.2 の条件で検証し、有効な指定から統合グループと参照移動警告を作る。
 * 3. 実装理由: Plan 画面でのブロック・警告と、リプレイ時の統合処理の前提を同じ規則で決めるため。
 * @param squashes Squash 指定一覧
 * @param dag 対象 DAG
 * @param refsByCommit コミット → 付いている参照名（ブランチ・タグ）
 * @returns 検証結果
 */
export function validateSquashes(
  squashes: readonly SquashDirective[],
  dag: SquashDagContext,
  refsByCommit: ReadonlyMap<Sha, readonly string[]>,
): SquashValidation {
  const children = buildChildrenIndex(dag.commits, dag.included);
  const errors: SquashError[] = [];
  const intoByCommit = new Map<Sha, Sha>();
  for (const directive of squashes) {
    const code = intoByCommit.has(directive.commit) ? 'DUPLICATE_SQUASH' : checkDirective(directive, dag, children);
    if (code) {
      errors.push({ commit: directive.commit, code, message: ERROR_MESSAGES[code] });
    } else {
      intoByCommit.set(directive.commit, directive.into);
    }
  }
  const groups = buildGroups(intoByCommit);
  return { errors, warnings: buildRefWarnings(groups, refsByCommit), groups };
}
