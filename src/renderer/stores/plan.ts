import type {
  DryRunResult,
  RecipeIssue,
  RewriteRecipe,
  SessionView,
  VerificationConfig,
  VerificationIssue,
} from '@shared/types';
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { call, errorMessage, UiError } from '../api';

/** 入力から検証までの待ち時間（ミリ秒）。 */
const VALIDATE_DELAY_MS = 300;

/**
 * 1. 処理名: 値の複製
 * 2. 処理概要: JSON で表せる値を深く複製する。
 * 3. 実装理由: 下書きの編集が保存済みのレシピ（リアクティブな値）を書き換えないようにするため。
 * @param value 値
 * @returns 複製
 */
export function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** 編集レシピ・検証設定の下書きと、検証・Dry-Run の結果（docs/specs/gui-views.md 2.2）。 */
export const usePlanStore = defineStore('plan', () => {
  const draft = ref<RewriteRecipe | null>(null);
  const baseRevision = ref(0);
  const dirty = ref(false);
  const issues = ref<RecipeIssue[]>([]);
  const externalUpdate = ref(false);
  const dryRun = ref<DryRunResult | null>(null);
  const dryRunning = ref(false);
  /** Dry-Run の後に下書きを編集した（結果が古い）。 */
  const dryRunStale = ref(false);
  const saving = ref(false);
  const message = ref<string | null>(null);
  const verification = ref<VerificationConfig | null>(null);
  const verificationDirty = ref(false);
  const verificationIssues = ref<VerificationIssue[]>([]);
  let validateTimer: ReturnType<typeof setTimeout> | null = null;

  const canStart = computed(
    () =>
      !dirty.value &&
      !verificationDirty.value &&
      issues.value.length === 0 &&
      dryRun.value !== null &&
      !dryRunStale.value &&
      !dryRun.value.blocked,
  );

  /**
   * 1. 処理名: セッションとの同期
   * 2. 処理概要: 下書きがなければ保存済みのレシピ・検証設定を読み込む。下書きがあり、より新しい版数が保存された場合は
   *    外部更新の通知を出す（下書きは破棄しない）。
   * 3. 実装理由: MCP 等によるレシピ更新と GUI の下書きの競合を、利用者が選べる形で扱うため（G7、docs/specs/gui-views.md 2.2）。
   * @param view 開いているワークスペース（閉じた場合は null）
   */
  function syncFromSession(view: SessionView | null): void {
    if (!view) {
      reset();
      return;
    }
    const saved = view.session.recipe;
    // 自身の保存による更新は保存結果で読み込むため、外部更新として扱わない
    if (saving.value) {
      syncVerification(view);
      return;
    }
    if (!draft.value || (!dirty.value && saved.revision !== baseRevision.value)) {
      loadRecipe(saved);
      dryRunStale.value = dryRun.value !== null;
    } else if (dirty.value && saved.revision > baseRevision.value) externalUpdate.value = true;
    syncVerification(view);
  }

  /**
   * 1. 処理名: 検証設定の同期
   * 2. 処理概要: 検証設定の下書きがなければ保存済みの検証設定を読み込む。
   * 3. 実装理由: 検証設定の未保存の変更を上書きしないため。
   * @param view 開いているワークスペース
   */
  function syncVerification(view: SessionView): void {
    if (!verificationDirty.value) verification.value = clone(view.session.verification);
  }

  /**
   * 1. 処理名: 下書きの初期化
   * 2. 処理概要: すべての下書き・結果を捨てる。
   * 3. 実装理由: ワークスペースを閉じたときに前の内容を残さないため。
   */
  function reset(): void {
    draft.value = null;
    baseRevision.value = 0;
    dirty.value = false;
    issues.value = [];
    externalUpdate.value = false;
    dryRun.value = null;
    dryRunStale.value = false;
    verification.value = null;
    verificationDirty.value = false;
    verificationIssues.value = [];
    message.value = null;
  }

  /**
   * 1. 処理名: 保存済みレシピの読み込み
   * 2. 処理概要: 保存済みのレシピを下書きとして読み込み、未保存の印と外部更新の通知を消す。
   * 3. 実装理由: 初回表示と「最新を読み込む」で同じ手順を使うため。
   * @param recipe 保存済みのレシピ
   */
  function loadRecipe(recipe: RewriteRecipe): void {
    draft.value = clone(recipe);
    baseRevision.value = recipe.revision;
    dirty.value = false;
    externalUpdate.value = false;
    issues.value = [];
  }

  /**
   * 1. 処理名: 下書きの編集
   * 2. 処理概要: 下書きを変更し、未保存の印を付けて検証を予約する。
   * 3. 実装理由: 入力中もエラーバッジを更新するため。
   * @param change 下書きを書き換える関数
   */
  function edit(change: (recipe: RewriteRecipe) => void): void {
    if (!draft.value) return;
    change(draft.value);
    dirty.value = true;
    dryRunStale.value = true;
    scheduleValidate();
  }

  /**
   * 1. 処理名: 検証の予約
   * 2. 処理概要: 一定時間入力がなければ検証する。
   * 3. 実装理由: 1文字ごとに Main を呼ばないため。
   */
  function scheduleValidate(): void {
    if (validateTimer) clearTimeout(validateTimer);
    validateTimer = setTimeout(() => {
      validateTimer = null;
      void validate();
    }, VALIDATE_DELAY_MS);
  }

  /**
   * 1. 処理名: 下書きの検証
   * 2. 処理概要: 下書きを Main で検証し、エラー一覧を更新する。
   * 3. 実装理由: エラーのあるルールのタブにバッジを表示し、保存・開始を止めるため。
   * @returns 完了
   */
  async function validate(): Promise<void> {
    if (!draft.value) return;
    try {
      issues.value = await call('plan:validate', clone(draft.value));
    } catch (error) {
      message.value = errorMessage(error);
    }
  }

  /**
   * 1. 処理名: Dry-Run の実行
   * 2. 処理概要: 下書きで影響範囲を予測する。
   * 3. 実装理由: 保存前でも影響プレビューを確認できるようにするため。
   * @returns 完了
   */
  async function runDryRun(): Promise<void> {
    if (!draft.value) return;
    dryRunning.value = true;
    message.value = null;
    dryRunStale.value = false;
    try {
      dryRun.value = await call('plan:dryRun', clone(draft.value));
    } catch (error) {
      dryRun.value = null;
      dryRunStale.value = true;
      message.value = errorMessage(error);
    } finally {
      dryRunning.value = false;
    }
  }

  /**
   * 1. 処理名: レシピの保存
   * 2. 処理概要: 下書きを編集の基にした版数で保存する。版数が古ければ外部更新の通知を出す。
   * 3. 実装理由: 外部更新を黙って上書きしないため（REVISION_CONFLICT）。
   * @returns 成功なら true
   */
  async function save(): Promise<boolean> {
    if (!draft.value) return false;
    saving.value = true;
    message.value = null;
    try {
      const saved = await call('plan:save', clone(draft.value), baseRevision.value);
      loadRecipe(saved);
      return true;
    } catch (error) {
      if (error instanceof UiError && error.code === 'REVISION_CONFLICT') externalUpdate.value = true;
      if (error instanceof UiError && Array.isArray(error.details)) issues.value = error.details as RecipeIssue[];
      message.value = errorMessage(error);
      return false;
    } finally {
      saving.value = false;
    }
  }

  /**
   * 1. 処理名: 最新を読み込む
   * 2. 処理概要: 下書きを破棄し、保存済みの最新レシピを読み込む。
   * 3. 実装理由: 外部更新の通知で「最新を読み込む」を選んだ場合の操作。
   * @param view 開いているワークスペース
   */
  function reloadLatest(view: SessionView): void {
    loadRecipe(view.session.recipe);
    dryRun.value = null;
    dryRunStale.value = false;
    message.value = null;
  }

  /**
   * 1. 処理名: 下書きを維持
   * 2. 処理概要: 外部更新の通知を閉じる（版数は古いままのため、保存すると競合になる）。
   * 3. 実装理由: 外部更新の通知で「下書きを維持」を選んだ場合の操作。
   */
  function keepDraft(): void {
    externalUpdate.value = false;
  }

  /**
   * 1. 処理名: 検証設定の編集
   * 2. 処理概要: 検証設定の下書きを変更し、問題を検証する。
   * 3. 実装理由: 入力中に問題を表示するため。
   * @param change 検証設定を書き換える関数
   * @returns 完了
   */
  async function editVerification(change: (config: VerificationConfig) => void): Promise<void> {
    if (!verification.value) return;
    change(verification.value);
    verificationDirty.value = true;
    try {
      verificationIssues.value = await call('verification:validate', clone(verification.value));
    } catch (error) {
      message.value = errorMessage(error);
    }
  }

  /**
   * 1. 処理名: 検証設定の保存
   * 2. 処理概要: 検証設定の下書きを保存する。
   * 3. 実装理由: リプレイ前・一時停止中に検証設定を変更するため。
   * @returns 成功なら true
   */
  async function saveVerification(): Promise<boolean> {
    if (!verification.value) return false;
    try {
      verification.value = await call('verification:save', clone(verification.value));
      verificationDirty.value = false;
      verificationIssues.value = [];
      return true;
    } catch (error) {
      if (error instanceof UiError && Array.isArray(error.details))
        verificationIssues.value = error.details as VerificationIssue[];
      message.value = errorMessage(error);
      return false;
    }
  }

  return {
    draft,
    baseRevision,
    dirty,
    issues,
    externalUpdate,
    dryRun,
    dryRunning,
    dryRunStale,
    saving,
    message,
    verification,
    verificationDirty,
    verificationIssues,
    canStart,
    syncFromSession,
    reset,
    edit,
    validate,
    runDryRun,
    save,
    reloadLatest,
    keepDraft,
    editVerification,
    saveVerification,
  };
});
