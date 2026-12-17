/** 外部ツールの設定（userData/external-tools.json、docs/specs/gui-views.md 2.7）。 */
export interface ExternalToolSettings {
  /** 外部エディタのコマンド（`{path}` を対象パスに置き換える）。null は OS 既定のファイラー・アプリで開く。 */
  editorCommand: string | null;
}

/** 履歴グラフの列。 */
export type HistoryColumn = 'description' | 'date' | 'author' | 'commit';

/** 履歴比較の表示モード（docs/specs/gui-views.md 2.5.2）。 */
export type CompareMode = 'aligned' | 'independent';

/** 表示設定（userData/ui-preferences.json、docs/architecture.md 3.2）。 */
export interface UiPreferences {
  /** 表示を切り替えられる列の表示有無（Graph・Description は常に表示）。 */
  visibleColumns: { date: boolean; author: boolean; commit: boolean };
  /** 列幅（px）。 */
  columnWidths: Record<HistoryColumn, number>;
  compareMode: CompareMode;
}
