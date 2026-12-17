import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

/** 待ち受けるアドレス（外部インターフェースでは待ち受けない、docs/specs/mcp-interface.md 3.1）。 */
export const MCP_HOST = '127.0.0.1';

/** エンドポイントのパス。 */
export const MCP_PATH = '/mcp';

/** 待ち受けの失敗の種類。 */
export type McpHostErrorCode = 'PORT_IN_USE' | 'START_FAILED';

/**
 * 1. 処理名: 待ち受けの失敗
 * 2. 処理概要: ポートの使用中など、待ち受けを始められなかったことを表す。
 * 3. 実装理由: 別ポートへ自動で切り替えず、GUI にエラーを表示するため（docs/specs/mcp-interface.md 3.1）。
 */
export class McpHostError extends Error {
  /**
   * 1. 処理名: 待ち受けの失敗の生成
   * 2. 処理概要: 種類とメッセージを保持する。
   * 3. 実装理由: 呼び出し側が種類で表示を切り替えるため。
   * @param code 種類
   * @param message メッセージ
   */
  constructor(
    readonly code: McpHostErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'McpHostError';
  }
}

/** 接続（MCP セッション）。 */
interface Session {
  transport: StreamableHTTPServerTransport;
  server: McpServer;
}

/** 待ち受けの依存。 */
export interface McpHttpHostDeps {
  /** 接続ごとの MCP サーバーを作る。 */
  createServer: () => McpServer;
  /** 接続数が変わったときに呼ぶ。 */
  onClientsChanged?: (clients: number) => void;
}

/**
 * 1. 処理名: トークンの比較
 * 2. 処理概要: 両方の SHA-256 を定数時間で比較する。
 * 3. 実装理由: 長さや一致した位置から推測されないよう、比較時間をトークンの内容によらず一定にするため。
 * @param actual 受け取った値
 * @param expected 正しいトークン
 * @returns 一致すれば true
 */
export function tokenMatches(actual: string, expected: string): boolean {
  const digest = (value: string): Buffer => createHash('sha256').update(value, 'utf8').digest();
  return timingSafeEqual(digest(actual), digest(expected));
}

/**
 * 1. 処理名: Bearer トークンの取り出し
 * 2. 処理概要: Authorization ヘッダーから Bearer トークンを取り出す（なければ null）。
 * 3. 実装理由: 認証の判定を HTTP の処理から切り離すため。
 * @param header Authorization ヘッダー
 * @returns トークン
 */
function bearerToken(header: string | undefined): string | null {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header ?? '');
  return match?.[1] ?? null;
}

/**
 * 1. 処理名: 応答の送信
 * 2. 処理概要: 状態コードと JSON の本文を返す。
 * 3. 実装理由: 拒否の応答を同じ形で返すため。
 * @param res 応答
 * @param status 状態コード
 * @param body 本文
 * @param headers 追加のヘッダー
 */
function reply(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

/**
 * 1. 処理名: MCP の HTTP 待ち受け
 * 2. 処理概要: 127.0.0.1 の Streamable HTTP で待ち受け、Host / Origin とアクセストークンを確かめてから、接続ごとの
 *    トランスポートへ渡す。
 * 3. 実装理由: SDK のトランスポートへ渡す前に、DNS リバインディング対策とトークン認証を行うため（docs/architecture.md 第9節）。
 */
export class McpHttpHost {
  private http: Server | null = null;
  private port = 0;
  private token = '';
  private readonly sessions = new Map<string, Session>();

  /**
   * 1. 処理名: 待ち受けの生成
   * 2. 処理概要: 依存を保持する。
   * 3. 実装理由: テストで MCP サーバーの作り方を差し替えられるようにするため。
   * @param deps 依存
   */
  constructor(private readonly deps: McpHttpHostDeps) {}

  /**
   * 1. 処理名: 接続数
   * 2. 処理概要: 初期化を終えた接続の数を返す。
   * 3. 実装理由: ステータスバーに接続中のクライアント数を表示するため。
   * @returns 接続数
   */
  get clients(): number {
    return this.sessions.size;
  }

  /**
   * 1. 処理名: 待ち受けの開始
   * 2. 処理概要: 指定のポートで待ち受ける。使用中なら PORT_IN_USE とし、別のポートは試さない。
   * 3. 実装理由: クライアント設定とポートがずれないようにするため。
   * @param port ポート
   * @param token アクセストークン
   * @returns 完了
   */
  async start(port: number, token: string): Promise<void> {
    await this.stop();
    this.token = token;
    const http = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve, reject) => {
      http.once('error', (error: NodeJS.ErrnoException) => {
        const code = error.code === 'EADDRINUSE' ? 'PORT_IN_USE' : 'START_FAILED';
        const message =
          code === 'PORT_IN_USE' ? `ポート ${port} は使用中です` : `待ち受けを開始できません: ${error.message}`;
        reject(new McpHostError(code, message));
      });
      http.listen(port, MCP_HOST, () => resolve());
    });
    // 待ち受け開始後のソケットエラーでプロセスを落とさない（各接続の失敗は要求ごとに扱う）
    http.on('error', () => undefined);
    this.http = http;
    this.port = port;
  }

  /**
   * 1. 処理名: 待ち受けの停止
   * 2. 処理概要: すべての接続を切断し、待ち受けを止める。
   * 3. 実装理由: 無効化・ポート変更・アプリ終了で、接続とポートを残さないため。
   * @returns 完了
   */
  async stop(): Promise<void> {
    await this.disconnectAll();
    const http = this.http;
    this.http = null;
    if (!http) return;
    http.closeAllConnections();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  }

  /**
   * 1. 処理名: トークンの差し替え
   * 2. 処理概要: 以後の要求で確かめるトークンを替え、既存の接続をすべて切断する。
   * 3. 実装理由: トークンを再生成したら旧トークンで接続できないようにするため（docs/specs/mcp-interface.md 3.2）。
   * @param token 新しいトークン
   * @returns 完了
   */
  async replaceToken(token: string): Promise<void> {
    this.token = token;
    await this.disconnectAll();
  }

  /**
   * 1. 処理名: すべての接続の切断
   * 2. 処理概要: 接続ごとのトランスポートと MCP サーバーを閉じる。
   * 3. 実装理由: 停止・トークンの再生成で既存のセッションを残さないため。
   * @returns 完了
   */
  private async disconnectAll(): Promise<void> {
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(sessions.map((session) => session.server.close()));
    if (sessions.length > 0) this.deps.onClientsChanged?.(0);
  }

  /**
   * 1. 処理名: 要求の検査
   * 2. 処理概要: Host / Origin・パス・トークンを確かめ、拒否する場合は状態コードと本文を返す（受け付けるなら null）。
   * 3. 実装理由: 許可しない Host / Origin は 403、トークンなし・不一致は 401 とするため（docs/specs/mcp-interface.md 3.2）。
   * @param req 要求
   * @returns 拒否の応答または null
   */
  private reject(req: IncomingMessage): { status: number; message: string } | null {
    const allowedHosts = [`${MCP_HOST}:${this.port}`, `localhost:${this.port}`];
    if (!allowedHosts.includes(req.headers.host ?? '')) return { status: 403, message: '許可されていない Host です' };
    const origin = req.headers.origin;
    if (origin !== undefined && !allowedHosts.some((host) => origin === `http://${host}`))
      return { status: 403, message: '許可されていない Origin です' };
    if (new URL(req.url ?? '/', `http://${MCP_HOST}`).pathname !== MCP_PATH)
      return { status: 404, message: 'エンドポイントは /mcp です' };
    const token = bearerToken(req.headers.authorization);
    if (token === null || !tokenMatches(token, this.token))
      return { status: 401, message: 'アクセストークンが違います' };
    return null;
  }

  /**
   * 1. 処理名: 要求の処理
   * 2. 処理概要: 検査を通った要求を、セッション ID に対応するトランスポートへ渡す。セッション ID のない要求は新しい接続として
   *    初期化を試みる。
   * 3. 実装理由: 複数クライアントの同時接続を、接続ごとの MCP サーバーで扱うため。
   * @param req 要求
   * @param res 応答
   * @returns 完了
   */
  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rejected = this.reject(req);
    if (rejected) {
      const headers: Record<string, string> = rejected.status === 401 ? { 'WWW-Authenticate': 'Bearer' } : {};
      reply(res, rejected.status, { error: rejected.message }, headers);
      return;
    }
    try {
      await this.dispatch(req, res);
    } catch (error) {
      if (!res.headersSent) reply(res, 500, { error: error instanceof Error ? error.message : String(error) });
    }
  }

  /**
   * 1. 処理名: 要求の振り分け
   * 2. 処理概要: セッション ID があれば対応するトランスポートへ渡し（未知なら 404）、なければ新しい接続を開く。
   * 3. 実装理由: 認証済みの要求の振り分けを、拒否・例外の扱いから切り離すため。
   * @param req 要求
   * @param res 応答
   * @returns 完了
   */
  private async dispatch(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const sessionId = req.headers['mcp-session-id'];
    if (typeof sessionId !== 'string') {
      await this.open(req, res);
      return;
    }
    const session = this.sessions.get(sessionId);
    if (!session) {
      reply(res, 404, { jsonrpc: '2.0', error: { code: -32001, message: 'セッションが見つかりません' }, id: null });
      return;
    }
    await session.transport.handleRequest(req, res);
  }

  /**
   * 1. 処理名: 新しい接続
   * 2. 処理概要: トランスポートと MCP サーバーを作って要求を渡し、初期化できたら接続として登録する。初期化されなければ閉じる。
   * 3. 実装理由: initialize 以外の要求で接続を作り残さないため。
   * @param req 要求
   * @param res 応答
   * @returns 完了
   */
  private async open(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const server = this.deps.createServer();
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        this.sessions.set(id, { transport, server });
        this.deps.onClientsChanged?.(this.sessions.size);
      },
    });
    transport.onclose = () => {
      const id = transport.sessionId;
      if (id !== undefined && this.sessions.delete(id)) this.deps.onClientsChanged?.(this.sessions.size);
    };
    await server.connect(transport);
    await transport.handleRequest(req, res);
    if (transport.sessionId === undefined) await server.close();
  }
}
