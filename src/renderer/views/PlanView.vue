<script setup lang="ts">
import type { CommitDetail, HistoryRow, PlannedCommit } from '@shared/types';
import { storeToRefs } from 'pinia';
import { computed, nextTick, ref, watch } from 'vue';
import { call, errorMessage } from '../api';
import HistoryCompare, { type CommitSelection } from '../components/HistoryCompare.vue';
import CommitEditTab from '../components/plan/CommitEditTab.vue';
import DeleteRulesTab from '../components/plan/DeleteRulesTab.vue';
import PreviewTab from '../components/plan/PreviewTab.vue';
import ReplaceRulesTab from '../components/plan/ReplaceRulesTab.vue';
import VerificationTab from '../components/plan/VerificationTab.vue';
import SplitHandle from '../components/SplitHandle.vue';
import { usePlanStore } from '../stores/plan';
import { usePreferencesStore } from '../stores/preferences';
import { useReplayStore } from '../stores/replay';
import { useSessionStore } from '../stores/session';

type Tab = 'replace' | 'delete' | 'verification' | 'commit' | 'preview';
const TABS: ReadonlyArray<{ key: Tab; label: string }> = [
  { key: 'replace', label: '文字列置換' },
  { key: 'delete', label: 'ファイル削除' },
  { key: 'verification', label: '検証タスク' },
  { key: 'commit', label: '個別コミット編集' },
  { key: 'preview', label: '影響プレビュー' },
];

const session = useSessionStore();
const plan = usePlanStore();
const replay = useReplayStore();
const preferences = usePreferencesStore();
const showTags = computed(() => preferences.ui?.showTags ?? true);
const { draft, dirty, issues, externalUpdate, dryRun, dryRunning, canStart, message } = storeToRefs(plan);
const tab = ref<Tab>('replace');
const compare = ref(false);
const historyKey = ref(0);
const detail = ref<CommitDetail | null>(null);
const detailError = ref<string | null>(null);
const commitEdit = ref<InstanceType<typeof CommitEditTab> | null>(null);
const panesRef = ref<HTMLElement | null>(null);
const leftRatio = ref(0.6);
const branchDropdownOpen = ref(false);
const branchQuery = ref('');

const branches = computed(() => Object.keys(session.view?.session.source.refsSnapshot.heads ?? {}).sort());
const filteredBranches = computed(() => {
  const q = branchQuery.value.trim().toLowerCase();
  return q === '' ? branches.value : branches.value.filter((name) => name.toLowerCase().includes(q));
});
const generalIssues = computed(() => issues.value.filter((issue) => issue.target === undefined));

/**
 * 1. 処理名: 左右ペイン幅の調整
 * 2. 処理概要: SplitHandle の移動量に応じて左ペインの幅割合を 30%〜75% の範囲で調整する。
 * 3. 実装理由: グラフとルール設定の作業領域を利用者が調整できるようにするため（docs/specs/gui-views.md 2.2）。
 * @param delta 移動量（px）
 */
function resizePlanPanes(delta: number): void {
  const width = panesRef.value?.clientWidth ?? 0;
  if (width <= 0) return;
  leftRatio.value = Math.min(0.75, Math.max(0.3, leftRatio.value + delta / width));
}

/**
 * 1. 処理名: 全ブランチの選択切り替え
 * 2. 処理概要: 絞り込み中のブランチをすべて対象に加える、またはすべて外す。
 * 3. 実装理由: ブランチ数が多いリポジトリで一括選択できるようにするため。
 * @param selectAll true なら全選択、false なら全解除
 */
function setAllBranches(selectAll: boolean): void {
  plan.edit((recipe) => {
    const targets = new Set(filteredBranches.value);
    const kept = recipe.selectedBranches.filter((name) => !targets.has(name));
    recipe.selectedBranches = selectAll ? [...kept, ...filteredBranches.value] : kept;
  });
}

/**
 * 1. 処理名: タブごとの件数取得
 * 2. 処理概要: 各タブに登録されているルール・タスク・編集の件数を返す。
 * 3. 実装理由: タブ見出しに件数バッジを表示するため。
 * @param key タブ種別
 * @returns 件数（表示不要なタブは null）
 */
function tabCount(key: Tab): number | null {
  const current = draft.value;
  if (!current) return null;
  if (key === 'replace') return current.replaceRules.length;
  if (key === 'delete') return current.deleteRules.length;
  if (key === 'verification') return plan.verification?.tasks.length ?? null;
  if (key === 'commit') return Object.keys(current.commitEdits).length;
  return null;
}

/**
 * 1. 処理名: タブごとのエラー件数取得
 * 2. 処理概要: 各タブに関連するバリデーションエラー件数を返す。
 * 3. 実装理由: エラーがあるタブをバッジで即座に特定できるようにするため（docs/specs/gui-views.md 第3節）。
 * @param key タブ種別
 * @returns エラー件数
 */
function tabErrorCount(key: Tab): number {
  const current = draft.value;
  if (!current) return 0;
  if (key === 'replace') {
    const ids = new Set(current.replaceRules.map((r) => r.id));
    return issues.value.filter((i) => i.target !== undefined && ids.has(i.target)).length;
  }
  if (key === 'delete') {
    const ids = new Set(current.deleteRules.map((r) => r.id));
    return issues.value.filter((i) => i.target !== undefined && ids.has(i.target)).length;
  }
  if (key === 'verification') return plan.verificationIssues.length;
  if (key === 'commit') {
    return issues.value.filter((i) => i.target !== undefined && i.target in current.commitEdits).length;
  }
  return 0;
}
const squashTarget = computed(() => {
  const sha = detail.value?.sha;
  return sha ? (draft.value?.squashes.find((squash) => squash.commit === sha) ?? null) : null;
});

watch(
  () => plan.baseRevision,
  () => historyKey.value++,
);
watch(dryRun, () => historyKey.value++);

const IMPACT_LABELS: Record<PlannedCommit['outcome'], string> = {
  reused: '',
  rewritten: '波及',
  dropped_empty: 'ドロップ',
  squashed_into_next: '統合',
  squash_result: '統合',
};
const plannedByOrigSha = computed(
  () => new Map((plan.dryRunStale ? [] : (dryRun.value?.commits ?? [])).map((commit) => [commit.origSha, commit])),
);
const manualSelection = computed(() =>
  plan.verification?.mode === 'manual_selection' ? plan.verification.manualSelection : null,
);
const impactOf = (row: HistoryRow): string => {
  const commit = row.sha ? plannedByOrigSha.value.get(row.sha) : undefined;
  if (!commit) return '';
  return commit.outcome === 'rewritten' && commit.direct ? '直接' : IMPACT_LABELS[commit.outcome];
};
const checkedOf = computed(() => {
  const selection = manualSelection.value;
  return selection ? (row: HistoryRow) => row.sha !== null && selection.includes(row.sha) : null;
});

/**
 * 1. 処理名: 検証対象コミットの切り替え
 * 2. 処理概要: 手動指定モードの検証対象にコミットを加える・外す。
 * 3. 実装理由: 履歴グラフのチェック列から検証対象を選べるようにするため（docs/specs/gui-views.md 2.2）。
 * @param sha コミット SHA
 * @param selected 検証対象にする
 * @returns 完了
 */
function toggleVerificationTarget(sha: string, selected: boolean): Promise<void> {
  return plan.editVerification((config) => {
    const others = config.manualSelection.filter((value) => value !== sha);
    config.manualSelection = selected ? [...others, sha] : others;
  });
}

/**
 * 1. 処理名: 対象ブランチの切り替え
 * 2. 処理概要: ブランチを書き換え対象に加える・外す。
 * 3. 実装理由: 書き換えるブランチを利用者が選べるようにするため。
 * @param branch ブランチ名
 * @param selected 対象にする
 */
function toggleBranch(branch: string, selected: boolean): void {
  plan.edit((recipe) => {
    recipe.selectedBranches = selected
      ? [...recipe.selectedBranches.filter((name) => name !== branch), branch]
      : recipe.selectedBranches.filter((name) => name !== branch);
  });
}

/**
 * 1. 処理名: タグ表示の切り替え
 * 2. 処理概要: 履歴グラフにタグのラベルを表示するかを表示設定として保存する。
 * 3. 実装理由: タグ表示切替（docs/specs/gui-views.md 2.2）を再起動後も保つため。
 * @param visible 表示する
 * @returns 完了
 */
function setShowTags(visible: boolean): Promise<void> {
  return preferences.updateUi((value) => {
    value.showTags = visible;
  });
}

/**
 * 1. 処理名: コミットの選択
 * 2. 処理概要: 選択したコミットの元の情報を読み込む。
 * 3. 実装理由: 個別コミット編集・Squash の対象にするため。
 * @param selection 選択したコミット
 * @returns 完了
 */
async function selectCommit(selection: CommitSelection | null): Promise<void> {
  detailError.value = null;
  if (!selection) {
    detail.value = null;
    return;
  }
  try {
    detail.value = await call('history:detail', selection.viewId, 'left', selection.leftIndex);
  } catch (error) {
    detail.value = null;
    detailError.value = errorMessage(error);
  }
}

/**
 * 1. 処理名: メタデータの編集へ移る
 * 2. 処理概要: 個別コミット編集タブを開き、最初の入力欄へフォーカスする。
 * 3. 実装理由: すでにタブを開いている場合も、押したことが分かり、すぐ入力できるようにするため。
 * @returns 完了
 */
async function editMetadata(): Promise<void> {
  tab.value = 'commit';
  await nextTick();
  commitEdit.value?.focus();
}

/**
 * 1. 処理名: 直前の親へ統合
 * 2. 処理概要: 選択中のコミットを第1親へ統合する Squash を加える（登録済みなら取り消す）。
 * 3. 実装理由: コミット行アクションの Squash（docs/specs/gui-views.md 2.2）。
 */
function toggleSquash(): void {
  const current = detail.value;
  const into = current?.parents[0];
  if (!current || !into) return;
  plan.edit((recipe) => {
    const kept = recipe.squashes.filter((squash) => squash.commit !== current.sha);
    recipe.squashes =
      kept.length === recipe.squashes.length
        ? [...kept, { commit: current.sha, into, metadataFrom: 'A', message: null }]
        : kept;
  });
}

/**
 * 1. 処理名: リプレイ開始
 * 2. 処理概要: 保存済みのレシピでリプレイを始める。
 * 3. 実装理由: 計画の確定後に逐次リプレイへ進むため。
 * @returns 完了
 */
async function startReplay(): Promise<void> {
  await replay.act('replay:start');
}

/**
 * 1. 処理名: 最新のレシピを読み込む
 * 2. 処理概要: 下書きを破棄して保存済みの最新のレシピを表示する。
 * 3. 実装理由: 外部更新の通知から選べるようにするため（G7）。
 */
function reloadLatest(): void {
  if (session.view) plan.reloadLatest(session.view);
}
</script>

<template>
  <div
    v-if="draft"
    class="plan"
  >
    <div
      v-if="externalUpdate"
      class="banner"
      data-testid="external-update"
    >
      レシピが外部で更新されました。
      <button
        type="button"
        @click="reloadLatest"
      >
        最新を読み込む（下書きを破棄）
      </button>
      <button
        type="button"
        @click="plan.keepDraft()"
      >
        下書きを維持
      </button>
    </div>
    <div
      ref="panesRef"
      class="panes"
    >
      <section
        class="left"
        :style="{ flex: `0 0 ${(leftRatio * 100).toFixed(1)}%` }"
      >
        <div class="toolbar">
          <div class="branch-dropdown">
            <button
              type="button"
              class="btn-secondary"
              data-testid="branch-dropdown-trigger"
              @click="branchDropdownOpen = !branchDropdownOpen"
            >
              ブランチ ({{ draft.selectedBranches.length }} / {{ branches.length }}) ▾
            </button>
            <div
              v-show="branchDropdownOpen"
              class="branch-menu branches"
            >
              <div class="branch-menu-head">
                <input
                  v-model="branchQuery"
                  type="search"
                  placeholder="ブランチを検索…"
                  data-testid="branch-search"
                >
                <button
                  type="button"
                  class="btn-ghost"
                  @click="setAllBranches(true)"
                >
                  全選択
                </button>
                <button
                  type="button"
                  class="btn-ghost"
                  @click="setAllBranches(false)"
                >
                  解除
                </button>
              </div>
              <div class="branch-options">
                <label
                  v-for="branch in filteredBranches"
                  :key="branch"
                  data-testid="branch-option"
                ><input
                  type="checkbox"
                  :checked="draft.selectedBranches.includes(branch)"
                  @change="toggleBranch(branch, ($event.target as HTMLInputElement).checked)"
                >{{ branch }}</label>
              </div>
            </div>
          </div>
          <label class="toggle"><input
            type="checkbox"
            :checked="showTags"
            data-testid="show-tags"
            @change="setShowTags(($event.target as HTMLInputElement).checked)"
          >タグを表示</label>
          <label><input
            v-model="compare"
            type="checkbox"
            data-testid="compare-toggle"
          >比較表示</label>
        </div>
        <HistoryCompare
          source="plan"
          :recipe="draft"
          :compare="compare"
          :reload-key="historyKey"
          right-title="予測"
          :left-extra="impactOf"
          left-extra-header="影響"
          :left-checked="checkedOf"
          left-check-header="検証対象"
          @select-commit="selectCommit"
          @check-commit="toggleVerificationTarget"
        />
        <div
          v-if="detail"
          class="row-actions"
        >
          <button
            type="button"
            :disabled="detail.parents.length === 0"
            data-testid="squash"
            @click="toggleSquash"
          >
            {{ squashTarget ? 'Squash を取り消す' : '直前の親へ統合（Squash）' }}
          </button>
          <button
            type="button"
            data-testid="edit-metadata"
            @click="editMetadata"
          >
            メタデータを編集
          </button>
        </div>
        <p
          v-if="detailError"
          class="error"
        >
          {{ detailError }}
        </p>
      </section>
      <SplitHandle
        orientation="vertical"
        label="履歴グラフとルール設定の幅を調整"
        data-testid="plan-split-handle"
        @resize="resizePlanPanes"
      />
      <section class="right">
        <nav class="tabs">
          <button
            v-for="item in TABS"
            :key="item.key"
            type="button"
            :class="{ active: tab === item.key }"
            @click="tab = item.key"
          >
            <span>{{ item.label }}</span>
            <span
              v-if="tabCount(item.key) !== null"
              class="tab-count"
            >{{ tabCount(item.key) }}</span>
            <span
              v-if="tabErrorCount(item.key) > 0"
              class="tab-error"
              :data-testid="`tab-error-badge-${item.key}`"
            >{{ tabErrorCount(item.key) }}</span>
          </button>
        </nav>
        <div class="tab-body">
          <ReplaceRulesTab v-if="tab === 'replace'" />
          <DeleteRulesTab v-else-if="tab === 'delete'" />
          <VerificationTab v-else-if="tab === 'verification'" />
          <CommitEditTab
            v-else-if="tab === 'commit'"
            ref="commitEdit"
            :detail="detail"
          />
          <PreviewTab v-else />
        </div>
      </section>
    </div>
    <footer class="actions">
      <span
        v-if="dirty"
        class="dirty"
        data-testid="unsaved"
      >未保存</span>
      <span
        v-if="issues.length > 0"
        class="error"
        data-testid="issue-count"
      >エラー {{ issues.length }} 件</span>
      <span
        v-for="issue in generalIssues"
        :key="issue.code + issue.message"
        class="error"
      >{{ issue.message }}</span>
      <span
        v-if="message || replay.error"
        class="error"
      >{{ message ?? replay.error }}</span>
      <span class="spacer" />
      <button
        type="button"
        class="btn-secondary"
        :disabled="dryRunning"
        data-testid="dry-run"
        @click="plan.runDryRun()"
      >
        {{ dryRunning ? '解析中…' : 'ドライラン解析' }}
      </button>
      <button
        type="button"
        class="btn-secondary"
        :disabled="!dirty || issues.length > 0 || plan.saving"
        data-testid="save-recipe"
        @click="plan.save()"
      >
        レシピ保存
      </button>
      <button
        type="button"
        class="btn-primary"
        :disabled="!canStart || replay.running !== null"
        data-testid="start-replay"
        @click="startReplay"
      >
        リプレイ開始
      </button>
    </footer>
  </div>
</template>

<style scoped>
.plan {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}
.banner {
  background: #fff8c5;
  border: 1px solid #d4a72c;
  padding: 6px 10px;
  display: flex;
  gap: 8px;
  align-items: center;
}
.panes {
  display: flex;
  flex: 1;
  min-height: 0;
  padding: 8px;
  gap: 4px;
}
.left,
.right {
  display: flex;
  flex-direction: column;
  min-height: 0;
  min-width: 0;
}
.right {
  flex: 1;
}
.toolbar {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: center;
  font-size: 13px;
  padding-bottom: 6px;
}
.branch-dropdown {
  position: relative;
}
.branch-menu {
  position: absolute;
  top: 100%;
  left: 0;
  z-index: 20;
  margin-top: 4px;
  width: 280px;
  background: var(--bg-surface);
  border: 1px solid var(--border-default);
  border-radius: var(--radius-md);
  box-shadow: 0 8px 24px rgb(15 23 42 / 12%);
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.branch-menu-head {
  display: flex;
  gap: 4px;
  align-items: center;
}
.branch-menu-head input {
  flex: 1;
  min-width: 0;
}
.branch-options {
  max-height: 200px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.branch-options label {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
}
.toggle {
  margin-left: auto;
}
.row-actions {
  display: flex;
  gap: 6px;
  padding: 4px 0;
}
.tabs {
  display: flex;
  gap: 2px;
  border-bottom: 1px solid var(--border-default);
}
.tabs button {
  border: none;
  border-radius: 0;
  background: none;
  padding: 6px 10px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.tabs .active {
  border-bottom: 2px solid var(--accent-primary);
  font-weight: bold;
  color: var(--accent-primary);
}
.tab-count {
  font-size: 11px;
  padding: 0 6px;
  border-radius: 999px;
  background: var(--bg-subtle);
  color: var(--text-secondary);
}
.tab-error {
  font-size: 11px;
  padding: 0 6px;
  border-radius: 999px;
  background: var(--danger-bg);
  color: var(--danger-fg);
  font-weight: 700;
}
.tab-body {
  flex: 1;
  overflow: auto;
  padding: 8px 0;
}
.actions {
  display: flex;
  gap: 8px;
  align-items: center;
  padding: 8px;
  border-top: 1px solid #d0d7de;
}
.spacer {
  flex: 1;
}
.dirty {
  color: #9a6700;
  font-weight: bold;
}
.error {
  color: #cf222e;
}
</style>
