import type { CompareMode, ExternalToolSettings, HistoryColumn, UiPreferences } from '@shared/types';

/** 列幅の下限・上限（px）。 */
const MIN_COLUMN_WIDTH = 40;
const MAX_COLUMN_WIDTH = 2000;

/** 列幅の既定値（px）。 */
export const DEFAULT_COLUMN_WIDTHS: Readonly<Record<HistoryColumn, number>> = Object.freeze({
  description: 480,
  date: 150,
  author: 160,
  commit: 90,
});

/**
 * 1. 処理名: オブジェクトとしての取り出し
 * 2. 処理概要: 値がオブジェクトならそのまま、そうでなければ空のオブジェクトを返す。
 * 3. 実装理由: 古い・欠けた設定ファイルでも項目単位で既定値を補えるようにするため。
 * @param value 値
 * @returns オブジェクト
 */
function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/**
 * 1. 処理名: 真偽値の取り出し
 * 2. 処理概要: 真偽値ならその値、そうでなければ既定値を返す。
 * 3. 実装理由: 設定項目ごとに既定値を補うため。
 * @param value 値
 * @param fallback 既定値
 * @returns 真偽値
 */
function asBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

/**
 * 1. 処理名: 外部ツール設定の正規化
 * 2. 処理概要: エディタコマンドを前後の空白を除いた文字列にし、空なら null（OS 既定で開く）とする。
 * 3. 実装理由: 設定ファイルの欠け・不正値を既定値で補うため（docs/specs/gui-views.md 2.7）。
 * @param value 読み込んだ値（ファイルがなければ undefined）
 * @returns 外部ツール設定
 */
export function normalizeExternalToolSettings(value: unknown): ExternalToolSettings {
  const command = asRecord(value)['editorCommand'];
  const trimmed = typeof command === 'string' ? command.trim() : '';
  return { editorCommand: trimmed === '' ? null : trimmed };
}

/**
 * 1. 処理名: 列幅の正規化
 * 2. 処理概要: 各列の幅を整数にし、下限・上限の範囲へ収める。数値でなければ既定値とする。
 * 3. 実装理由: 不正な列幅で表が崩れないようにするため。
 * @param value 読み込んだ値
 * @returns 列幅
 */
function normalizeWidths(value: unknown): Record<HistoryColumn, number> {
  const record = asRecord(value);
  const widths = { ...DEFAULT_COLUMN_WIDTHS };
  for (const column of Object.keys(widths) as HistoryColumn[]) {
    const width = record[column];
    if (typeof width === 'number' && Number.isFinite(width))
      widths[column] = Math.min(MAX_COLUMN_WIDTH, Math.max(MIN_COLUMN_WIDTH, Math.round(width)));
  }
  return widths;
}

/**
 * 1. 処理名: 表示設定の正規化
 * 2. 処理概要: 列の表示有無・列幅・比較の表示モードを、欠け・不正値は既定値で補って返す。
 * 3. 実装理由: 設定ファイルの欠け・不正値を既定値で補うため（docs/architecture.md 3.2）。
 * @param value 読み込んだ値（ファイルがなければ undefined）
 * @returns 表示設定
 */
export function normalizeUiPreferences(value: unknown): UiPreferences {
  const record = asRecord(value);
  const visible = asRecord(record['visibleColumns']);
  const mode = record['compareMode'];
  return {
    visibleColumns: {
      date: asBoolean(visible['date'], true),
      author: asBoolean(visible['author'], true),
      commit: asBoolean(visible['commit'], true),
    },
    columnWidths: normalizeWidths(record['columnWidths']),
    compareMode: (mode === 'independent' ? 'independent' : 'aligned') satisfies CompareMode,
  };
}
