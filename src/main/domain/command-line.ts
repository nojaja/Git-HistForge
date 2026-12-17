/** コマンド行テンプレート中の対象パスの置換位置。 */
export const PATH_PLACEHOLDER = '{path}';

/** 分割途中の状態。 */
interface SplitState {
  args: string[];
  current: string;
  /** 現在のトークンが始まっている（空の引用符も1つの引数とするため）。 */
  started: boolean;
  quote: '"' | "'" | null;
}

/**
 * 1. 処理名: 1文字の取り込み
 * 2. 処理概要: 引用符の開始・終了と空白による区切りを判定して、分割途中の状態を更新する。
 * 3. 実装理由: 分割処理の分岐を小さく保つため。
 * @param state 分割途中の状態
 * @param char 取り込む文字
 */
function consume(state: SplitState, char: string): void {
  if (state.quote) {
    if (char === state.quote) state.quote = null;
    else state.current += char;
    return;
  }
  if (char === '"' || char === "'") {
    state.quote = char;
    state.started = true;
    return;
  }
  if (/\s/.test(char)) {
    if (state.started) state.args.push(state.current);
    state.current = '';
    state.started = false;
    return;
  }
  state.current += char;
  state.started = true;
}

/**
 * 1. 処理名: コマンド行の分割
 * 2. 処理概要: 空白で区切り、二重引用符・一重引用符で囲んだ部分は空白を含めて1つの引数とする。
 *    閉じていない引用符はエラーとする。エスケープ文字は扱わない（Windows のパス区切り `\` をそのまま残すため）。
 * 3. 実装理由: 利用者が設定したエディタコマンドを、シェルを介さず引数配列で起動するため（docs/specs/gui-views.md 2.7）。
 * @param text コマンド行
 * @returns 引数配列（先頭が実行ファイル）
 */
export function splitCommandLine(text: string): string[] {
  const state: SplitState = { args: [], current: '', started: false, quote: null };
  for (const char of text) consume(state, char);
  if (state.quote) throw new Error(`引用符が閉じていません: ${text}`);
  if (state.started) state.args.push(state.current);
  return state.args;
}

/**
 * 1. 処理名: エディタ起動引数の組み立て
 * 2. 処理概要: コマンド行を分割し、各引数の `{path}` を対象パスへ置き換える。`{path}` がなければ末尾に対象パスを加える。
 * 3. 実装理由: `code "{path}"` のような設定と、パスを省略した `code` のような設定の両方を受け付けるため。
 * @param template エディタコマンドの設定値
 * @param path 開く対象の絶対パス
 * @returns 引数配列（先頭が実行ファイル）
 */
export function buildEditorCommand(template: string, path: string): string[] {
  const args = splitCommandLine(template);
  if (args.length === 0) throw new Error('エディタコマンドが空です');
  if (!args.some((arg) => arg.includes(PATH_PLACEHOLDER))) return [...args, path];
  return args.map((arg) => arg.split(PATH_PLACEHOLDER).join(path));
}

/** 起動するコマンドと引数。 */
export interface CommandLine {
  command: string;
  args: string[];
}

/**
 * 1. 処理名: 既定のターミナルの候補
 * 2. 処理概要: OS ごとの既定のターミナルの起動方法を、試す順に返す（作業フォルダは起動側で指定する）。
 *    Windows は Windows Terminal、なければ cmd。それ以外は x-terminal-emulator。
 * 3. 実装理由: 設定がなくても出力リポジトリをターミナルで開けるようにするため（docs/specs/gui-views.md 2.4）。
 * @param platform OS
 * @param path 開くフォルダ
 * @returns 起動方法の候補
 */
export function defaultTerminalCommands(platform: NodeJS.Platform, path: string): CommandLine[] {
  if (platform === 'win32')
    return [
      { command: 'wt.exe', args: ['-d', path] },
      { command: 'cmd.exe', args: ['/K'] },
    ];
  return [{ command: 'x-terminal-emulator', args: [] }];
}
