/** 40桁16進のオブジェクトID（SHA-1）。SHA-256 リポジトリは初版非対応。 */
export type Sha = string;

/** アプリが記録する時刻（ISO 8601）。 */
export type IsoDateTime = string;

/** コミット／タグオブジェクトの生の日時表記（例: "1700000000 +0900"）。非標準タイムゾーンも保持する。 */
export type GitRawDate = string;

/** major.minor.patch 形式のバージョン。 */
export interface SemVer {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}
