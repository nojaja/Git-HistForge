import type { Sha } from '@shared/types';

/**
 * 1. 処理名: グラフ入力行
 * 2. 処理概要: 履歴グラフの1行分のコミット（SHA・親・参照の有無）。
 * 3. 実装理由: 表示順に並べたコミット列だけからレイアウトを計算できるようにするため。
 */
export interface GraphInputRow {
  sha: Sha;
  parents: readonly Sha[];
  hasRefs?: boolean;
}

/** 行の上半分（上端 → 中央）または下半分（中央 → 下端）を通る線分。from / to はレーン番号。 */
export interface GraphSegment {
  half: 'top' | 'bottom';
  from: number;
  to: number;
  color: number;
}

/**
 * 1. 処理名: グラフレイアウト行
 * 2. 処理概要: 1行分の描画データ（コミット点のレーン・色・種別と、行内で完結する線分）。
 * 3. 実装理由: 仮想スクロールで表示範囲の行だけを描画できるよう、行単位で完結させるため（docs/domain.md 6.2）。
 */
export interface GraphLayoutRow {
  /** コミット点のレーン（空欄行は null）。 */
  lane: number | null;
  color: number | null;
  isMerge: boolean;
  hasRefs: boolean;
  segments: GraphSegment[];
}

/**
 * 1. 処理名: グラフレイアウト結果
 * 2. 処理概要: 全行の描画データ、使用したレーン数、最下段で途切れずに続くレーン（外部親への線）。
 * 3. 実装理由: グラフの幅の決定と、外部親を省略記号で示す描画に使うため。
 */
export interface GraphLayout {
  rows: GraphLayoutRow[];
  laneCount: number;
  openLanesAtBottom: number[];
}

/** レイアウト計算のオプション。 */
export interface GraphLayoutOptions {
  /** 色パレットの数（既定 8）。 */
  paletteSize?: number;
}

/** アクティブレーン（次に到達すべきコミットを待つ線）。 */
interface ActiveLane {
  waitingFor: Sha;
  color: number;
}

/**
 * 1. 処理名: レーン割り当て状態
 * 2. 処理概要: 上段から走査する間のアクティブレーンと色の巡回状態を保持し、1行ずつ更新する。
 * 3. 実装理由: docs/domain.md 6.2 の貪欲法を、行ごとの小さな手順に分けて実装するため。
 */
class LaneState {
  readonly lanes: Array<ActiveLane | null> = [];
  laneCount = 0;
  private cycle = 0;

  /**
   * 1. 処理名: レーン割り当て状態生成
   * 2. 処理概要: パレットの色数を受け取って状態を初期化する。
   * 3. 実装理由: 色の割り当て規則をパレット数に応じて変えられるようにするため。
   * @param paletteSize パレットの色数
   */
  constructor(private readonly paletteSize: number) {}

  /**
   * 1. 処理名: 待機レーン検索
   * 2. 処理概要: 指定コミットを待っているレーン番号を昇順で返す。
   * 3. 実装理由: 合流先（最も左のレーン）と合流元を決めるため。
   * @param sha コミット SHA
   * @returns レーン番号一覧
   */
  waitingLanes(sha: Sha): number[] {
    return this.lanes.flatMap((lane, index) => (lane?.waitingFor === sha ? [index] : []));
  }

  /**
   * 1. 処理名: レーン確保
   * 2. 処理概要: 最も左の空きレーンに新しい色で待機レーンを作る。
   * 3. 実装理由: ブランチ先端や新しい第2親のレーンを、位置を詰めずに再利用しながら確保するため。
   * @param waitingFor 待つコミット
   * @returns 確保したレーン番号
   */
  allocate(waitingFor: Sha): number {
    const free = this.lanes.indexOf(null);
    const index = free === -1 ? this.lanes.length : free;
    this.lanes[index] = { waitingFor, color: this.pickColor() };
    this.laneCount = Math.max(this.laneCount, this.lanes.length);
    return index;
  }

  /**
   * 1. 処理名: 色の選択
   * 2. 処理概要: アクティブレーンが使っていない最小の色番号を返す。すべて使用中なら巡回する。
   * 3. 実装理由: 隣接する系統の色が重ならないようにしつつ、色数を抑えるため（docs/domain.md 6.2 規則6）。
   * @returns 色番号
   */
  private pickColor(): number {
    const used = new Set(this.lanes.flatMap((lane) => (lane ? [lane.color] : [])));
    for (let color = 0; color < this.paletteSize; color++) {
      if (!used.has(color)) return color;
    }
    return this.cycle++ % this.paletteSize;
  }

  /**
   * 1. 処理名: 通過線の生成
   * 2. 処理概要: 指定レーン以外のアクティブレーンについて、同じレーンを通る垂直線分を作る。
   * 3. 実装理由: その行のコミットに関係しない系統の線を途切れさせないため。
   * @param half 行の上半分か下半分か
   * @param skip 通過線を作らないレーン番号
   * @returns 線分一覧
   */
  passThrough(half: GraphSegment['half'], skip: ReadonlySet<number>): GraphSegment[] {
    return this.lanes.flatMap((lane, index) =>
      lane && !skip.has(index) ? [{ half, from: index, to: index, color: lane.color }] : [],
    );
  }
}

/**
 * 1. 処理名: 空欄行のレイアウト
 * 2. 処理概要: コミットのない行（行揃えの空欄）に、アクティブレーンの通過線だけを作る。
 * 3. 実装理由: 行揃え表示で空欄行をまたいでも線をつなげるため（docs/domain.md 6.3）。
 * @param state レーン割り当て状態
 * @returns 空欄行のレイアウト
 */
function layoutSpacer(state: LaneState): GraphLayoutRow {
  const none = new Set<number>();
  const segments = [...state.passThrough('top', none), ...state.passThrough('bottom', none)];
  return { lane: null, color: null, isMerge: false, hasRefs: false, segments };
}

/**
 * 1. 処理名: コミット行の上半分
 * 2. 処理概要: コミットのレーンを決め（待機レーンの最も左、なければ新規確保）、上半分の線分を作る。
 * 3. 実装理由: docs/domain.md 6.2 規則1・2（合流と先端の扱い）を適用するため。
 * @param state レーン割り当て状態
 * @param sha コミット SHA
 * @returns コミットのレーン・色・上半分の線分
 */
function layoutTop(state: LaneState, sha: Sha): { lane: number; color: number; segments: GraphSegment[] } {
  const waiting = state.waitingLanes(sha);
  const merging = new Set(waiting);
  const segments = state.lanes.flatMap((lane, index) => {
    if (!lane) return [];
    return [
      { half: 'top' as const, from: index, to: merging.has(index) ? (waiting[0] as number) : index, color: lane.color },
    ];
  });
  const lane = waiting[0] ?? state.allocate(sha);
  const color = (state.lanes[lane] as ActiveLane).color;
  for (const index of waiting.slice(1)) state.lanes[index] = null;
  return { lane, color, segments };
}

/**
 * 1. 処理名: コミット行の下半分
 * 2. 処理概要: コミットのレーンを第1親の待機に引き継ぎ、第2親以降へのレーンを確保または合流させて下半分の線分を作る。
 * 3. 実装理由: docs/domain.md 6.2 規則3・4（第1親の継続とマージ線）を適用するため。
 * @param state レーン割り当て状態
 * @param lane コミットのレーン
 * @param color コミットの色
 * @param parents 親 SHA 一覧
 * @returns 下半分の線分
 */
function layoutBottom(state: LaneState, lane: number, color: number, parents: readonly Sha[]): GraphSegment[] {
  const [first, ...others] = parents;
  state.lanes[lane] = first === undefined ? null : { waitingFor: first, color };
  const edges: GraphSegment[] = [];
  const created = new Set<number>();
  for (const parent of others) {
    const existing = state.waitingLanes(parent).find((index) => index !== lane);
    const target = existing ?? state.allocate(parent);
    if (existing === undefined) created.add(target);
    edges.push({ half: 'bottom', from: lane, to: target, color: (state.lanes[target] as ActiveLane).color });
  }
  return [...state.passThrough('bottom', created), ...edges];
}

/**
 * 1. 処理名: 履歴グラフのレイアウト計算
 * 2. 処理概要: 表示順（新しいものが上）の行から、各行のレーン・色・線分を docs/domain.md 6.2 の規則で計算する。
 * 3. 実装理由: Main プロセスで全行分を一度に計算し、Renderer は行単位の描画だけを行えるようにするため（ADR 0004）。
 * @param rows 表示順の入力行（null は空欄行）
 * @param options レイアウトのオプション
 * @returns レイアウト結果
 */
export function layoutGraph(rows: ReadonlyArray<GraphInputRow | null>, options: GraphLayoutOptions = {}): GraphLayout {
  const state = new LaneState(options.paletteSize ?? 8);
  const result = rows.map((row): GraphLayoutRow => {
    if (!row) return layoutSpacer(state);
    const top = layoutTop(state, row.sha);
    const bottom = layoutBottom(state, top.lane, top.color, row.parents);
    return {
      lane: top.lane,
      color: top.color,
      isMerge: row.parents.length > 1,
      hasRefs: row.hasRefs ?? false,
      segments: [...top.segments, ...bottom],
    };
  });
  const openLanesAtBottom = state.lanes.flatMap((lane, index) => (lane ? [index] : []));
  return { rows: result, laneCount: state.laneCount, openLanesAtBottom };
}
