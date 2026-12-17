import type { McpSettings, McpSettingsUpdate, McpStatus } from '@shared/types';
import { isValidMcpPort } from '../domain/app-settings';
import type { SettingsFile } from '../infra/settings-file';
import { McpToolError } from './errors';
import { McpHostError, type McpHttpHost } from './http-host';

/** McpManager の依存。 */
export interface McpManagerDeps {
  settings: SettingsFile<McpSettings>;
  host: McpHttpHost;
  /** 256 bit の乱数トークンを作る。 */
  newToken: () => string;
  /** 状態が変わったときに呼ぶ。 */
  onStatus: (status: McpStatus) => void;
}

/**
 * 1. 処理名: MCP サーバーの管理
 * 2. 処理概要: 設定（有効化・ポート・トークン）を保存し、設定に合わせて待ち受けを開始・停止する。状態（無効・待ち受け中・
 *    接続数・エラー）を通知する。
 * 3. 実装理由: 設定ダイアログの変更を即座に反映し、ステータスバーに MCP の状態を表示するため（docs/specs/gui-views.md 2.6）。
 */
export class McpManager {
  private current: McpStatus = { state: 'disabled' };

  /**
   * 1. 処理名: 管理の生成
   * 2. 処理概要: 依存を保持する。
   * 3. 実装理由: Electron に依存せずテストできるようにするため。
   * @param deps 依存
   */
  constructor(private readonly deps: McpManagerDeps) {}

  /**
   * 1. 処理名: 現在の状態
   * 2. 処理概要: 最後に通知した状態を返す。
   * 3. 実装理由: 画面の再読み込み時に状態を取り直すため。
   * @returns 状態
   */
  status(): McpStatus {
    return this.current;
  }

  /**
   * 1. 処理名: 接続数の反映
   * 2. 処理概要: 待ち受け中なら接続数を更新して通知する。
   * 3. 実装理由: 接続・切断のたびにステータスバーの接続数を更新するため。
   * @param clients 接続数
   */
  clientsChanged(clients: number): void {
    if (this.current.state === 'listening') this.publish({ ...this.current, clients });
  }

  /**
   * 1. 処理名: 起動時の開始
   * 2. 処理概要: 保存済みの設定で有効なら待ち受けを始める。
   * 3. 実装理由: 有効化の設定をアプリ再起動後も保つため。
   * @returns 完了
   */
  async init(): Promise<void> {
    await this.apply(await this.deps.settings.read());
  }

  /**
   * 1. 処理名: 設定の取得
   * 2. 処理概要: 保存済みの設定（トークンを含む）を返す。
   * 3. 実装理由: 設定ダイアログでトークンを表示・コピーするため。
   * @returns 設定
   */
  settings(): Promise<McpSettings> {
    return this.deps.settings.read();
  }

  /**
   * 1. 処理名: 設定の変更
   * 2. 処理概要: 有効化とポートを保存し、待ち受けをやり直す。初めて有効にするときはトークンを生成する。
   * 3. 実装理由: 有効にすると即座に待ち受け、無効にすると接続を切断して停止するため（docs/specs/gui-views.md 2.6）。
   * @param update 変更
   * @returns 保存した設定
   */
  async update(update: McpSettingsUpdate): Promise<McpSettings> {
    if (!isValidMcpPort(update.port))
      throw new McpToolError('INVALID_ARGUMENT', 'ポートは 1024〜65535 の整数で指定してください');
    const previous = await this.deps.settings.read();
    const token = update.enabled && previous.token === null ? this.deps.newToken() : previous.token;
    const saved = await this.deps.settings.write({ enabled: update.enabled, port: update.port, token });
    await this.apply(saved);
    return saved;
  }

  /**
   * 1. 処理名: トークンの再生成
   * 2. 処理概要: 新しいトークンを保存し、既存の接続をすべて切断する。
   * 3. 実装理由: 漏れたおそれのあるトークンを無効にするため（docs/specs/mcp-interface.md 3.2）。
   * @returns 保存した設定
   */
  async regenerateToken(): Promise<McpSettings> {
    const previous = await this.deps.settings.read();
    const saved = await this.deps.settings.write({ ...previous, token: this.deps.newToken() });
    if (saved.token !== null) await this.deps.host.replaceToken(saved.token);
    return saved;
  }

  /**
   * 1. 処理名: 終了処理
   * 2. 処理概要: 接続を切断して待ち受けを止める。
   * 3. 実装理由: アプリ終了時にポートを残さないため。
   * @returns 完了
   */
  async shutdown(): Promise<void> {
    await this.deps.host.stop();
  }

  /**
   * 1. 処理名: 設定の適用
   * 2. 処理概要: 無効なら停止、有効なら（トークンがなければ生成して保存し）指定ポートで待ち受け直す。失敗は状態として通知する。
   * 3. 実装理由: ポートが使用中でも別ポートへ切り替えず、エラーを GUI に表示するため。
   * @param settings 設定
   * @returns 完了
   */
  private async apply(settings: McpSettings): Promise<void> {
    if (!settings.enabled) {
      await this.deps.host.stop();
      this.publish({ state: 'disabled' });
      return;
    }
    const token =
      settings.token ?? (await this.deps.settings.write({ ...settings, token: this.deps.newToken() })).token ?? '';
    try {
      await this.deps.host.start(settings.port, token);
      this.publish({ state: 'listening', port: settings.port, clients: 0 });
    } catch (error) {
      const code = error instanceof McpHostError ? error.code : 'START_FAILED';
      const message = error instanceof Error ? error.message : String(error);
      this.publish({ state: 'error', port: settings.port, code, message });
    }
  }

  /**
   * 1. 処理名: 状態の通知
   * 2. 処理概要: 状態を記録して通知する。
   * 3. 実装理由: 状態の記録と通知を1か所にまとめるため。
   * @param status 状態
   */
  private publish(status: McpStatus): void {
    this.current = status;
    this.deps.onStatus(status);
  }
}
