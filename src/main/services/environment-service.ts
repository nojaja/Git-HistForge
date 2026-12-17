import type { GitEnvironment } from '@shared/types';
import { evaluateGitProbe, type GitVersionProbeResult } from '../domain/git-version';

/**
 * 1. 処理名: 実行環境検出サービス
 * 2. 処理概要: ローカルの Git CLI 実行環境を検査するサービスのインターフェース。
 * 3. 実装理由: IPC 層とインフラ層の境界を定義しテスト容易性を確保するため。
 */
export interface EnvironmentService {
  getGitEnvironment(): Promise<GitEnvironment>;
}

/**
 * 1. 処理名: 実行環境サービス依存定義
 * 2. 処理概要: EnvironmentService 生成時に注入するプローブ関数の依存定義。
 * 3. 実装理由: 外部プロセス起動を伴うプローブ処理をテスト時にモックへ差し替えるため。
 */
export interface EnvironmentServiceDeps {
  probeGitVersion: () => Promise<GitVersionProbeResult>;
}

/**
 * 1. 処理名: 実行環境サービス生成
 * 2. 処理概要: 実行環境（git CLI）を検出するサービスを生成する。呼び出しのたびに再検出を行う。
 * 3. 実装理由: 起動後の環境変化（git のインストールや PATH 更新）にも即座に対応するため。
 * @param deps 依存するプローブ関数群
 * @returns 生成された EnvironmentService インスタンス
 */
export function createEnvironmentService(deps: EnvironmentServiceDeps): EnvironmentService {
  return {
    async getGitEnvironment() {
      return evaluateGitProbe(await deps.probeGitVersion());
    },
  };
}
