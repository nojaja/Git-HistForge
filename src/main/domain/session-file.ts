import { SESSION_SCHEMA_VERSION, type SessionFile } from '@shared/types';
import { SESSION_STATES } from './session-state';

/**
 * 1. 処理名: オブジェクト判定
 * 2. 処理概要: 値が null でないオブジェクトかを判定する。
 * 3. 実装理由: 読み込んだ JSON の構造検査で使うため。
 * @param value 値
 * @returns オブジェクトなら true
 */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 1. 処理名: session.json の構造の問題
 * 2. 処理概要: スキーマ版数・状態・入力元・出力リポジトリ名・レシピ・検証設定の有無と型を検査する。
 * 3. 実装理由: 破損・改変された session.json を読み込んで処理を誤らないよう、開く時点で拒否するため。
 * @param value 読み込んだ値
 * @returns 問題の説明（問題なければ null）
 */
function sessionFileProblem(value: unknown): string | null {
  if (!isObject(value)) return 'JSON オブジェクトではありません';
  if (value['schemaVersion'] !== SESSION_SCHEMA_VERSION) return '未対応のスキーマ版数です';
  if (!SESSION_STATES.includes(value['state'] as SessionFile['state'])) return '状態が不正です';
  const { source, workspace, recipe, verification } = value;
  if (!isObject(source) || typeof source['uri'] !== 'string' || !isObject(source['refsSnapshot'])) {
    return '入力元の情報が不正です';
  }
  if (!isObject(workspace) || typeof workspace['repoDirName'] !== 'string') return '出力リポジトリ名が不正です';
  if (!isObject(recipe) || typeof recipe['revision'] !== 'number' || !Array.isArray(recipe['selectedBranches'])) {
    return '編集レシピが不正です';
  }
  if (!isObject(verification) || !Array.isArray(verification['tasks'])) return '検証設定が不正です';
  return null;
}

/**
 * 1. 処理名: session.json の構造エラー
 * 2. 処理概要: session.json の内容が期待する構造でないことを表す例外。
 * 3. 実装理由: 読み込み失敗（ファイルなし・JSON 不正）と区別して通知するため。
 */
export class SessionFormatError extends Error {
  /**
   * 1. 処理名: 構造エラー生成
   * 2. 処理概要: 問題の説明からエラーを生成する。
   * 3. 実装理由: 何が不正かを利用者へ示すため。
   * @param detail 問題の説明
   */
  constructor(readonly detail: string) {
    super(`session.json の内容が不正です: ${detail}`);
    this.name = 'SessionFormatError';
  }
}

/**
 * 1. 処理名: session.json の検査
 * 2. 処理概要: 読み込んだ値の構造を検査し、SessionFile として返す。問題があれば SessionFormatError を投げる。
 * 3. 実装理由: 再開時に破損した session.json でクラッシュせずにエラーを通知するため（docs/specs/workspace-and-session.md 第4節）。
 * @param value 読み込んだ値
 * @returns セッション
 */
export function parseSessionFile(value: unknown): SessionFile {
  const problem = sessionFileProblem(value);
  if (problem !== null) throw new SessionFormatError(problem);
  return value as SessionFile;
}
