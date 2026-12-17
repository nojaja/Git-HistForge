import type { SemVer } from './types/common';

/**
 * 1. 処理名: SemVer 比較
 * 2. 処理概要: 2つの SemVer を major → minor → patch の順に比較し、大小に応じた数値を返す。
 * 3. 実装理由: 外部ライブラリに依存せず軽量かつ決定的にバージョン要件を判定するため。
 * @param a 比較対象の SemVer
 * @param b 比較基準の SemVer
 * @returns a > b なら正、a < b なら負、等しければ 0
 */
export function compareSemVer(a: SemVer, b: SemVer): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

/**
 * 1. 処理名: SemVer 文字列化
 * 2. 処理概要: SemVer 構造体を `major.minor.patch` 形式の文字列表現へ変換する。
 * 3. 実装理由: UI 表示やエラーメッセージで一貫したバージョン表記を行うため。
 * @param v 変換対象の SemVer
 * @returns ドット区切りのバージョン文字列
 */
export function formatSemVer(v: SemVer): string {
  return `${v.major}.${v.minor}.${v.patch}`;
}
