import type { CompareMode, HistoryRow, HistorySide, HistorySource, HistoryViewInfo, SessionState } from '@shared/types';
import type { AppController } from '../services/app-controller';
import { requireView } from './session-summary';

/** MCP で返す履歴の行（レーンの描画データを除く）。 */
export type McpHistoryRow = Omit<HistoryRow, 'layout'>;

/** 範囲取得の結果。 */
export interface HistoryRange {
  total: number;
  rows: McpHistoryRow[];
}

/**
 * 1. 処理名: 状態に応じた比較の表示元
 * 2. 処理概要: 計画中は予測、リプレイ中・最終化前はリプレイの確定結果、完了後は出力リポジトリを表示元とする。
 * 3. 実装理由: history_compare_get で GUI の各画面と同じ比較を返すため（docs/specs/gui-views.md 2.2〜2.4）。
 * @param state セッションの状態
 * @returns 表示元
 */
export function compareSourceFor(state: SessionState): HistorySource {
  if (state === 'PLANNING' || state === 'INITIALIZING') return 'plan';
  return state === 'COMPLETED' ? 'output' : 'replay';
}

/**
 * 1. 処理名: 行から描画データを除く
 * 2. 処理概要: 履歴の行からレーンの描画データを取り除く。
 * 3. 実装理由: MCP ではグラフを描画しないため、応答を小さく保つ（docs/specs/mcp-interface.md 4.6）。
 * @param row 行
 * @returns 描画データを除いた行
 */
function withoutLayout(row: HistoryRow): McpHistoryRow {
  const { layout: _layout, ...rest } = row;
  return rest;
}

/**
 * 1. 処理名: MCP の履歴ビュー
 * 2. 処理概要: 表示元・表示モードごとに履歴ビューを開いて使い回し、セッションが変わったら開き直す。
 * 3. 実装理由: 範囲取得のたびに全行のレイアウトを計算し直さないため。GUI と共有するビューの上限で閉じられた場合も開き直す。
 */
export class HistoryViews {
  private readonly opened = new Map<string, { version: number; info: HistoryViewInfo }>();

  /**
   * 1. 処理名: 履歴ビューの生成
   * 2. 処理概要: アプリ操作の入口を保持する。
   * 3. 実装理由: 開いているワークスペースの HistoryService を使うため。
   * @param controller アプリ操作の入口
   */
  constructor(private readonly controller: AppController) {}

  /**
   * 1. 処理名: 範囲の行の取得
   * 2. 処理概要: 指定した表示元・モード・側の行を範囲で返す。
   * 3. 実装理由: history_graph_get・history_compare_get から呼ぶため。
   * @param source 表示元
   * @param mode 表示モード
   * @param sides 返す側
   * @param offset 開始行
   * @param limit 最大行数
   * @returns 側ごとの行と総行数
   */
  async range(
    source: HistorySource,
    mode: CompareMode,
    sides: readonly HistorySide[],
    offset: number,
    limit: number,
  ): Promise<Record<HistorySide, HistoryRange | null>> {
    try {
      return await this.read(source, mode, sides, offset, limit);
    } catch (error) {
      if ((error as { code?: unknown }).code !== 'NOT_FOUND') throw error;
      this.opened.delete(`${source}:${mode}`);
      return this.read(source, mode, sides, offset, limit);
    }
  }

  /**
   * 1. 処理名: 範囲の読み出し
   * 2. 処理概要: ビューを用意して、指定した側の行を読み出す。
   * 3. 実装理由: 閉じられたビューを開き直して再試行できるよう、読み出しを1か所にまとめるため。
   * @param source 表示元
   * @param mode 表示モード
   * @param sides 返す側
   * @param offset 開始行
   * @param limit 最大行数
   * @returns 側ごとの行と総行数
   */
  private async read(
    source: HistorySource,
    mode: CompareMode,
    sides: readonly HistorySide[],
    offset: number,
    limit: number,
  ): Promise<Record<HistorySide, HistoryRange | null>> {
    const history = this.controller.history();
    const info = await this.view(source, mode);
    const { viewId } = info;
    const result: Record<HistorySide, HistoryRange | null> = { left: null, right: null };
    for (const side of sides) {
      const rows = await history.rows({ viewId, side, start: offset, count: limit });
      result[side] = { total: info[side].rowCount, rows: rows.map(withoutLayout) };
    }
    return result;
  }

  /**
   * 1. 処理名: ビューの用意
   * 2. 処理概要: 同じセッションの内容で開いたビューがあれば使い、なければ開く。
   * 3. 実装理由: セッションの更新（レシピの保存・コミットの確定）を反映した行を返すため。
   * @param source 表示元
   * @param mode 表示モード
   * @returns ビューの情報
   */
  private async view(source: HistorySource, mode: CompareMode): Promise<HistoryViewInfo> {
    requireView(this.controller);
    const version = this.controller.sessionVersion();
    const key = `${source}:${mode}`;
    const cached = this.opened.get(key);
    if (cached?.version === version) return cached.info;
    const info = await this.controller.history().open({ source, mode });
    this.opened.set(key, { version, info });
    return info;
  }
}
