import type { CompareMode, ExternalToolSettings, HistoryColumn, McpSettings, UiPreferences } from '@shared/types';

/** 列幅の下限・上限（px）。 */
/** MCP サーバーの既定ポート（docs/specs/mcp-interface.md 3.1）。 */
export const DEFAULT_MCP_PORT = 47390;

/** アクセストークンとして受け付ける形式（256 bit を base64url で表したもの）。 */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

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
 * 2. 処理概要: エディタ・ターミナルのコマンドを前後の空白を除いた文字列にし、空なら null（OS 既定）とする。
 * 3. 実装理由: 設定ファイルの欠け・不正値を既定値で補うため（docs/specs/gui-views.md 2.7）。
 * @param value 読み込んだ値（ファイルがなければ undefined）
 * @returns 外部ツール設定
 */
export function normalizeExternalToolSettings(value: unknown): ExternalToolSettings {
  const record = asRecord(value);
  const gitExecutable = commandOf(record['gitExecutable']);
  return {
    editorCommand: commandOf(record['editorCommand']),
    terminalCommand: commandOf(record['terminalCommand']),
    ...(gitExecutable ? { gitExecutable } : {}),
  };
}

/**
 * 1. 処理名: コマンド設定の正規化
 * 2. 処理概要: 前後の空白を除き、空や文字列以外は null（OS の既定）とする。
 * 3. 実装理由: エディタとターミナルのコマンド設定を同じ規則で扱うため。
 * @param value 読み込んだ値
 * @returns コマンドまたは null
 */
function commandOf(value: unknown): string | null {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed === '' ? null : trimmed;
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
  const lastParent = record['lastParentDir'];
  return {
    visibleColumns: {
      date: asBoolean(visible['date'], true),
      author: asBoolean(visible['author'], true),
      commit: asBoolean(visible['commit'], true),
    },
    columnWidths: normalizeWidths(record['columnWidths']),
    compareMode: (mode === 'independent' ? 'independent' : 'aligned') satisfies CompareMode,
    showTags: asBoolean(record['showTags'], true),
    lastParentDir: typeof lastParent === 'string' && lastParent.trim() !== '' ? lastParent : null,
  };
}

/**
 * 1. 処理名: ポート番号の判定
 * 2. 処理概要: 待ち受けに使える TCP ポート番号（1024〜65535 の整数）かを判定する。
 * 3. 実装理由: 特権ポートや範囲外の値で待ち受けを試みないため。
 * @param value 値
 * @returns 使えるポート番号なら true
 */
export function isValidMcpPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1024 && value <= 65535;
}

/**
 * 1. 処理名: MCP 設定の正規化
 * 2. 処理概要: 保存値を検査し、不正な項目は既定値（無効・既定ポート・トークンなし）にする。
 * 3. 実装理由: 手で編集された設定や古い形式の設定でも、安全側（無効）で起動するため。
 * @param value 読み込んだ値（ファイルがなければ undefined）
 * @returns MCP 設定
 */
export function normalizeMcpSettings(value: unknown): McpSettings {
  const record = asRecord(value);
  const token = record['token'];
  return {
    enabled: asBoolean(record['enabled'], false),
    port: isValidMcpPort(record['port']) ? record['port'] : DEFAULT_MCP_PORT,
    token: typeof token === 'string' && TOKEN_PATTERN.test(token) ? token : null,
  };
}
