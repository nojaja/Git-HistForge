/** 外部ツールの設定（userData/external-tools.json、docs/specs/gui-views.md 2.7）。 */
export interface ExternalToolSettings {
  /** Git 実行ファイルのパス。省略時は環境変数 PATH 上の git。 */
  gitExecutable?: string;
  /** 外部エディタのコマンド（`{path}` を対象パスに置き換える）。null は OS 既定のファイラー・アプリで開く。 */
  editorCommand: string | null;
  /** ターミナルの起動コマンド（`{path}` を対象パスに置き換える）。null は OS 既定のターミナル。 */
  terminalCommand: string | null;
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
  /** 履歴グラフにタグのラベルを表示する（既定 true）。 */
  showTags: boolean;
  /** 前回使用したワークスペース保存先親フォルダ（未設定は null）。 */
  lastParentDir: string | null;
}

/** MCP サーバーの設定（userData/mcp-settings.json、docs/specs/mcp-interface.md 3.1・3.2）。 */
export interface McpSettings {
  /** 待ち受けるか（既定は無効）。 */
  enabled: boolean;
  /** 待ち受けポート（127.0.0.1）。 */
  port: number;
  /** アクセストークン（初回の有効化で生成する。Git の認証情報ではない）。 */
  token: string | null;
}

/** 画面から変更できる MCP の設定（トークンは再生成のみ）。 */
export interface McpSettingsUpdate {
  enabled: boolean;
  port: number;
}

/** MCP サーバーの状態（環境ステータスバーに表示する、docs/specs/gui-views.md 2.1）。 */
export type McpStatus =
  | { state: 'disabled' }
  | { state: 'listening'; port: number; clients: number }
  | { state: 'error'; port: number; code: 'PORT_IN_USE' | 'START_FAILED'; message: string };
