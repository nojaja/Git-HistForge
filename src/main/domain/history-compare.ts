import type { ChangeBadge, CommitMapRecord, PlannedCommit, RefMapEntry, RowPlaceholder, Sha } from '@shared/types';
import type { IntegratedCommit, IntegrationHistory } from '@shared/types/integration';
import { topologicalSort } from './dag';
import { type GraphLayout, layoutGraph } from './graph-layout';

/**
 * 1. 処理名: 編集後の内容
 * 2. 処理概要: 元コミット1件に対する編集後の結果。新コミット（レイアウト用の ID・表示 SHA・親）か、空欄（統合・ドロップ・未処理）。
 * 3. 実装理由: 予測（Dry-Run）とリプレイ結果（commit-map）を同じ規則で行揃えするため（docs/domain.md 6.3）。
 */
export type EditedCell =
  | {
      kind: 'commit';
      id: string;
      sha: Sha;
      parents: readonly string[];
      badges: ChangeBadge[];
      replacementRuleNumbers?: number[];
    }
  | { kind: 'squashed' | 'dropped'; target: string | null; badges?: ChangeBadge[]; replacementRuleNumbers?: number[] }
  | { kind: 'pending' };

/** 元コミット（トポロジカル順、親が先）。 */
export interface OriginalCommit {
  sha: Sha;
  parents: readonly Sha[];
}

/** 比較表示の入力。 */
export interface CompareInput {
  original: readonly OriginalCommit[];
  /** 元コミット → 編集後の内容（ないものは未処理）。 */
  cells: ReadonlyMap<Sha, EditedCell>;
  /** 元コミット → 参照名。 */
  refsByCommit: ReadonlyMap<Sha, readonly string[]>;
}

/** 片側の1行。 */
export interface CompareRow {
  integrated?: IntegratedCommit;
  /** 表示するコミット（空欄行は null）。 */
  sha: Sha | null;
  /** 行揃えの基準となる元コミット。 */
  origSha: Sha;
  placeholder: RowPlaceholder | null;
  badges: ChangeBadge[];
  replacementRuleNumbers?: number[];
  refs: string[];
  counterpart: number | null;
}

/**
 * 1. 処理名: 通常予測に統合履歴を反映
 * 2. 処理概要: 統合後の出力参照を組み立て、指定した先端からたどれる履歴を並べる。
 * 3. 実装理由: 統合前の到達不能な履歴を予測に残さないため。
 * @param pair 通常の独立表示
 * @param cells A の予測コミット
 * @param integration 統合の予測コミットと出力参照
 * @param refMap 通常の予測の出力参照
 * @param allOutput すべての出力ブランチとタグを表示するか
 * @param plannedOf 統合で追加する行の編集レシピの計画
 * @returns 統合込みの左右
 */
export function withIntegration(
  pair: ComparePair,
  cells: ReadonlyMap<Sha, EditedCell>,
  integration: IntegrationHistory,
  refMap: readonly RefMapEntry[],
  allOutput: boolean,
  plannedOf: (commit: IntegratedCommit) => PlannedCommit | undefined = () => undefined,
): ComparePair {
  const targets = new Map(refMap.map(({ ref, to }) => [ref, to]));
  for (const [name, sha] of Object.entries(integration.branches)) targets.set(`refs/heads/${name}`, sha);
  const refs = new Map<string, string[]>();
  for (const [ref, sha] of targets) {
    if (sha) refs.set(sha, [...(refs.get(sha) ?? []), ref]);
  }
  const displayed = new Set(pair.right.rows.map(({ sha }) => sha));
  const additions = [...integration.commits]
    .reverse()
    .concat(integration.retained ?? [])
    .filter(({ to }) => !displayed.has(to));
  const output = [
    ...additions.map(
      (commit): CompareRow => ({
        sha: commit.to,
        origSha: commit.from,
        placeholder: null,
        ...integratedBadges(plannedOf(commit)),
        refs: refs.get(commit.to) ?? [],
        counterpart: null,
        integrated: commit,
      }),
    ),
    ...pair.right.rows.map((row) => ({ ...row, refs: refs.get(row.sha ?? '') ?? [] })),
  ];
  if (integration.base && !displayed.has(integration.base) && !additions.some(({ to }) => to === integration.base)) {
    const base = integration.base;
    output.push({
      sha: base,
      origSha: base,
      placeholder: null,
      badges: [],
      refs: [],
      counterpart: null,
      integrated: { from: base, to: base, parents: [], subject: 'B の接続位置' },
    });
  }
  const graph = new Map(
    output.map((row, index) => {
      const cell = cells.get(row.origSha);
      const parents =
        row.integrated?.parents ??
        (cell?.kind === 'commit'
          ? cell.parents.map((parent) => {
              const item = cells.get(parent);
              return item?.kind === 'commit' ? item.sha : parent;
            })
          : []);
      const sha = row.sha ?? row.origSha;
      return [sha, { sha, parents, committerTime: -index, row }] as const;
    }),
  );
  const tips = allOutput ? [...refs.keys()] : Object.values(integration.branches);
  const ordered = topologicalSort(
    graph,
    [...new Set(tips)].filter((tip) => graph.has(tip)),
  ).reverse();
  const nodes = ordered.map((sha) => graph.get(sha)).filter((node) => node !== undefined);
  const indices = new Map(nodes.map(({ sha }, index) => [sha, index]));
  const layout = layoutGraph(nodes.map(({ sha, parents, row }) => ({ sha, parents, hasRefs: row.refs.length > 0 })));
  return {
    left: {
      ...pair.left,
      rows: pair.left.rows.map((row) => {
        const original = row.counterpart === null ? null : pair.right.rows[row.counterpart]?.sha;
        return { ...row, counterpart: original ? (indices.get(original) ?? null) : null };
      }),
    },
    right: { rows: nodes.map(({ row }) => row), layout },
  };
}

/**
 * 1. 処理名: 統合で追加する行のバッジ
 * 2. 処理概要: 親の付け替えに加え、編集レシピの計画にある置換・削除などの変更をバッジにする。
 * 3. 実装理由: 統合で取り込む履歴にも適用した文字列置換・ファイル削除を、通常の予測と同じ表示で確認するため。
 * @param planned 編集レシピの計画（なければ親の付け替えだけ）
 * @returns バッジと置換ルール番号
 */
function integratedBadges(planned: PlannedCommit | undefined): Pick<CompareRow, 'badges' | 'replacementRuleNumbers'> {
  if (!planned) return { badges: ['parents'] };
  const badges = badgesOf(
    { ...planned.changes, parents: true },
    { squash: planned.outcome === 'squash_result', nonMerge: planned.becameNonMerge, manual: false },
  );
  const numbers = planned.replacementRuleNumbers;
  if (!numbers?.length) return { badges };
  return { badges: ['replacement', ...badges], replacementRuleNumbers: numbers };
}

/** 片側の表示データ。 */
export interface CompareSide {
  rows: CompareRow[];
  layout: GraphLayout;
}

/** 表示モード1つ分の左右。 */
export interface ComparePair {
  left: CompareSide;
  right: CompareSide;
}

/** 行揃え・独立表示の両方の表示データ。 */
export interface CompareModel {
  aligned: ComparePair;
  independent: ComparePair;
}

/** 新コミットを作る確定種別。 */
const PRODUCING: ReadonlySet<CommitMapRecord['outcome']> = new Set(['reused', 'rewritten', 'squash_result']);

/** 空欄の種別ごとの表示。 */
const PLACEHOLDER: Readonly<Record<Exclude<EditedCell['kind'], 'commit'>, RowPlaceholder>> = {
  squashed: 'squashed',
  dropped: 'dropped',
  pending: 'pending',
};

/** 変更フラグ以外のバッジの条件。 */
interface BadgeExtras {
  squash: boolean;
  nonMerge: boolean;
  manual: boolean;
}

/** 変更フラグとバッジの対応。 */
const CHANGE_BADGES: ReadonlyArray<[keyof CommitMapRecord['changes'], ChangeBadge]> = [
  ['deletions', 'deletions'],
  ['paths', 'paths'],
  ['content', 'content'],
  ['metadata', 'metadata'],
  ['parents', 'parents'],
];

/**
 * 1. 処理名: 差分バッジの組み立て
 * 2. 処理概要: 変更フラグ・統合・非マージ化・手動修正からバッジを並べる。
 * 3. 実装理由: 予測とリプレイ結果で同じ順序・同じ種類のバッジを表示するため。
 * @param changes 変更フラグ
 * @param extra 統合・非マージ化・手動修正
 * @returns バッジ
 */
function badgesOf(changes: CommitMapRecord['changes'], extra: BadgeExtras): ChangeBadge[] {
  const badges = CHANGE_BADGES.filter(([key]) => changes[key]).map(([, badge]) => badge);
  if (extra.squash) badges.push('squash');
  if (extra.nonMerge) badges.push('non_merge');
  if (extra.manual) badges.push('manual');
  return badges;
}

/**
 * 1. 処理名: 予測からの編集後の内容
 * 2. 処理概要: Dry-Run の計画済みコミットを、元コミット SHA をレイアウト ID とする編集後の内容へ変換する。
 * 3. 実装理由: 予測の新しい親は対応先の元コミットで表されるため、元コミット SHA を ID にそろえて行揃えするため。
 * @param commits 計画済みコミット
 * @param edited 個別編集を指定した元コミットの SHA
 * @returns 元コミット → 編集後の内容
 */
export function cellsFromPlan(commits: readonly PlannedCommit[], edited: readonly Sha[] = []): Map<Sha, EditedCell> {
  const cells = new Map(commits.map((commit) => [commit.origSha, planCell(commit)]));
  for (const sha of edited) markEdited(cells, sha);
  return cells;
}

/**
 * 計画済みコミットから、予測側のコミットまたは空欄行を作る。
 * @param commit 計画済みコミット
 * @returns 予測側の行に表示する内容
 */
function planCell(commit: PlannedCommit): EditedCell {
  const { replacementRuleNumbers } = commit;
  const replacements = replacementRuleNumbers?.length ? { replacementRuleNumbers } : {};
  if (commit.outcome === 'squashed_into_next') return { kind: 'squashed', target: commit.mapsTo };
  if (commit.outcome === 'dropped_empty') {
    return {
      kind: 'dropped',
      target: commit.mapsTo,
      badges: [
        ...(replacementRuleNumbers?.length ? ['replacement' as const] : []),
        ...(commit.changes.deletions ? ['deletions' as const] : []),
        'dropped',
      ],
      ...replacements,
    };
  }
  const badges = badgesOf(commit.changes, {
    squash: commit.outcome === 'squash_result',
    nonMerge: commit.becameNonMerge,
    manual: false,
  });
  if (replacementRuleNumbers?.length) badges.unshift('replacement');
  return {
    kind: 'commit',
    id: commit.origSha,
    sha: commit.newSha ?? commit.origSha,
    parents: commit.newParents,
    badges,
    ...replacements,
  };
}

/**
 * 個別編集のバッジを予測コミットに追加する。統合元の編集は統合後の行に付ける。
 * @param cells 元コミットから編集後の行への対応
 * @param sha 個別編集した元コミット
 */
function markEdited(cells: ReadonlyMap<Sha, EditedCell>, sha: Sha): void {
  const cell = cells.get(sha);
  const result = cell?.kind === 'squashed' && cell.target ? cells.get(cell.target) : cell;
  if (result?.kind === 'commit' && !result.badges.includes('edited')) result.badges.push('edited');
}

/**
 * 1. 処理名: 確定記録の新コミット
 * 2. 処理概要: 新コミットを作った確定記録を、元コミット SHA をレイアウト ID とする編集後の内容にする。
 * 3. 実装理由: 統合・非マージ化・手動修正のバッジを確定記録から求めるため。
 * @param record 確定記録
 * @param newSha 新コミット
 * @param originalParents 元コミット → 元の親
 * @returns 編集後の内容
 */
function recordCommitCell(
  record: CommitMapRecord,
  newSha: Sha,
  originalParents: ReadonlyMap<Sha, readonly Sha[]>,
): EditedCell {
  const wasMerge = (originalParents.get(record.origSha)?.length ?? 0) > 1;
  return {
    kind: 'commit',
    id: record.origSha,
    sha: newSha,
    parents: record.newParents,
    badges: badgesOf(record.changes, {
      squash: record.outcome === 'squash_result',
      nonMerge: wasMerge && record.newParents.length <= 1,
      manual: record.manuallyModified,
    }),
  };
}

/**
 * コミットを生成しなかった確定記録の対応先と削除バッジを求める。
 * @param record 確定記録
 * @param producerOf 出力コミットから、それを生成した元コミットへの対応
 * @returns 編集後グラフのプレースホルダー
 */
function recordPlaceholder(record: CommitMapRecord, producerOf: ReadonlyMap<Sha, Sha>): EditedCell {
  const target = producerOf.get(record.newSha ?? '') ?? null;
  if (record.outcome === 'squashed_into_next') return { kind: 'squashed', target };
  if (record.outcome === 'dropped_empty' && record.changes.deletions) {
    return { kind: 'dropped', target, badges: ['deletions', 'dropped'] };
  }
  return { kind: 'dropped', target };
}

/**
 * 1. 処理名: リプレイ結果からの編集後の内容
 * 2. 処理概要: commit-map の確定記録を、元コミット SHA をレイアウト ID とする編集後の内容へ変換する（表示 SHA は新コミット）。
 *    統合・ドロップの対応先は、記録の新 SHA を作った元コミットとする。
 * 3. 実装理由: commit-map の newParents は対応先の元コミット SHA で記録されるため、予測と同じ ID 空間で行揃えするため。
 * @param records commit-map の記録
 * @param originalParents 元コミット → 元の親（非マージ化の判定に使う）
 * @returns 元コミット → 編集後の内容
 */
export function cellsFromRecords(
  records: readonly CommitMapRecord[],
  originalParents: ReadonlyMap<Sha, readonly Sha[]>,
): Map<Sha, EditedCell> {
  const producerOf = new Map<Sha, Sha>();
  for (const record of records) {
    if (PRODUCING.has(record.outcome) && record.newSha !== null) producerOf.set(record.newSha, record.origSha);
  }
  const cells = new Map<Sha, EditedCell>();
  for (const record of records) {
    if (!PRODUCING.has(record.outcome) || record.newSha === null) {
      cells.set(record.origSha, recordPlaceholder(record, producerOf));
      continue;
    }
    cells.set(record.origSha, recordCommitCell(record, record.newSha, originalParents));
  }
  return cells;
}

/**
 * 1. 処理名: 行揃えの編集後側
 * 2. 処理概要: 元コミットの各行に、対応する新コミット（なければ空欄）を置き、ID → 行番号の表を作る。
 * 3. 実装理由: 編集後のコミットを対応する元コミットと同じ行に置くため（docs/domain.md 6.3）。
 * @param leftShas 左側の行（新しい順）の元コミット
 * @param cells 元コミット → 編集後の内容
 * @returns 各行の編集後の内容と、レイアウト ID → 行番号
 */
function alignCells(
  leftShas: readonly Sha[],
  cells: ReadonlyMap<Sha, EditedCell>,
): { rowCells: EditedCell[]; rowOfId: Map<string, number> } {
  const rowCells = leftShas.map((sha): EditedCell => cells.get(sha) ?? { kind: 'pending' });
  const rowOfId = new Map<string, number>();
  rowCells.forEach((cell, index) => {
    if (cell.kind === 'commit') rowOfId.set(cell.id, index);
  });
  return { rowCells, rowOfId };
}

/**
 * 1. 処理名: 対応行の算出
 * 2. 処理概要: 左側の行に対応する編集後側の行（行揃えの行番号）を返す。統合・ドロップは対応先のコミットの行、未処理は null。
 * 3. 実装理由: 片側で選択したコミットの対応先を反対側で強調するため（docs/specs/gui-views.md 2.5.2）。
 * @param cell 編集後の内容
 * @param index 行番号
 * @param rowOfId レイアウト ID → 行番号
 * @returns 対応する行番号または null
 */
function counterpartOf(cell: EditedCell, index: number, rowOfId: ReadonlyMap<string, number>): number | null {
  if (cell.kind === 'commit') return index;
  if (cell.kind === 'pending' || cell.target === null) return null;
  return rowOfId.get(cell.target) ?? null;
}

/**
 * 1. 処理名: 編集後側の参照ラベル
 * 2. 処理概要: 元コミットに付いた参照を、その対応先の行へ移して付ける。
 * 3. 実装理由: 参照の付け替え（統合・ドロップによる移動を含む）を編集後グラフで確認できるようにするため。
 * @param leftShas 左側の行の元コミット
 * @param counterparts 左側の行 → 対応する行揃えの行番号
 * @param refsByCommit 元コミット → 参照名
 * @returns 行揃えの行番号 → 参照名
 */
function mapRefs(
  leftShas: readonly Sha[],
  counterparts: ReadonlyArray<number | null>,
  refsByCommit: ReadonlyMap<Sha, readonly string[]>,
): Map<number, string[]> {
  const refs = new Map<number, string[]>();
  leftShas.forEach((sha, index) => {
    const target = counterparts[index];
    const names = refsByCommit.get(sha);
    if (target === null || target === undefined || !names) return;
    refs.set(target, [...(refs.get(target) ?? []), ...names]);
  });
  return refs;
}

/**
 * 1. 処理名: 履歴比較の表示データの構築
 * 2. 処理概要: 元コミット（左）と編集後（右）を、行揃え・独立表示の両方について行・対応関係・参照ラベル・レーンまで計算する。
 * 3. 実装理由: 比較表示の規則（docs/domain.md 6.3）を Electron に依存しない純粋関数としてテストできるようにするため。
 * @param input 比較表示の入力
 * @returns 表示データ
 */
export function buildCompareModel(input: CompareInput): CompareModel {
  const leftCommits = [...input.original].reverse();
  const leftShas = leftCommits.map((commit) => commit.sha);
  const { rowCells, rowOfId } = alignCells(leftShas, input.cells);
  const counterparts = rowCells.map((cell, index) => counterpartOf(cell, index, rowOfId));
  const rightRefs = mapRefs(leftShas, counterparts, input.refsByCommit);
  const refsOf = (sha: Sha): string[] => [...(input.refsByCommit.get(sha) ?? [])];
  const leftLayout = layoutGraph(
    leftCommits.map((commit) => ({ sha: commit.sha, parents: commit.parents, hasRefs: refsOf(commit.sha).length > 0 })),
  );
  const alignedRight: CompareRow[] = rowCells.map((cell, index) => ({
    sha: cell.kind === 'commit' ? cell.sha : null,
    origSha: leftShas[index] as Sha,
    placeholder: cell.kind === 'commit' ? null : PLACEHOLDER[cell.kind],
    badges: cell.kind === 'pending' ? [] : (cell.badges ?? (cell.kind === 'dropped' ? ['dropped'] : [])),
    ...(cell.kind !== 'pending' && cell.replacementRuleNumbers
      ? { replacementRuleNumbers: cell.replacementRuleNumbers }
      : {}),
    refs: rightRefs.get(index) ?? [],
    counterpart: cell.kind === 'commit' ? index : null,
  }));
  const alignedLayout = layoutGraph(
    rowCells.map((cell, index) =>
      cell.kind === 'commit' ? { sha: cell.id, parents: cell.parents, hasRefs: rightRefs.has(index) } : null,
    ),
  );
  const leftRows = (map: (aligned: number | null) => number | null): CompareRow[] =>
    leftShas.map((sha, index) => ({
      sha,
      origSha: sha,
      placeholder: null,
      badges: [],
      refs: refsOf(sha),
      counterpart: map(counterparts[index] ?? null),
    }));

  const independentIndex = new Map<number, number>();
  const independentRight = alignedRight.filter((row, index) => {
    if (row.sha === null) return false;
    independentIndex.set(index, independentIndex.size);
    return true;
  });
  const independentLayout = layoutGraph(
    rowCells.flatMap((cell, index) =>
      cell.kind === 'commit' ? [{ sha: cell.id, parents: cell.parents, hasRefs: rightRefs.has(index) }] : [],
    ),
  );
  return {
    aligned: {
      left: { rows: leftRows((row) => row), layout: leftLayout },
      right: { rows: alignedRight, layout: alignedLayout },
    },
    independent: {
      left: {
        rows: leftRows((row) => (row === null ? null : (independentIndex.get(row) ?? null))),
        layout: leftLayout,
      },
      right: { rows: independentRight, layout: independentLayout },
    },
  };
}
