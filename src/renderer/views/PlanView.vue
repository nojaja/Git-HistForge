<script setup lang="ts">
import type { CommitDetail } from '@shared/types';
import { storeToRefs } from 'pinia';
import { computed, nextTick, ref, watch } from 'vue';
import { call, errorMessage } from '../api';
import HistoryCompare, { type CommitSelection } from '../components/HistoryCompare.vue';
import CommitEditTab from '../components/plan/CommitEditTab.vue';
import DeleteRulesTab from '../components/plan/DeleteRulesTab.vue';
import PreviewTab from '../components/plan/PreviewTab.vue';
import ReplaceRulesTab from '../components/plan/ReplaceRulesTab.vue';
import VerificationTab from '../components/plan/VerificationTab.vue';
import { usePlanStore } from '../stores/plan';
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
const { draft, dirty, issues, externalUpdate, dryRun, dryRunning, canStart, message } = storeToRefs(plan);
const tab = ref<Tab>('replace');
const compare = ref(false);
const historyKey = ref(0);
const detail = ref<CommitDetail | null>(null);
const detailError = ref<string | null>(null);
const commitEdit = ref<InstanceType<typeof CommitEditTab> | null>(null);

const branches = computed(() => Object.keys(session.view?.session.source.refsSnapshot.heads ?? {}).sort());
const generalIssues = computed(() => issues.value.filter((issue) => issue.target === undefined));
const squashTarget = computed(() => {
  const sha = detail.value?.sha;
  return sha ? (draft.value?.squashes.find((squash) => squash.commit === sha) ?? null) : null;
});

watch(
  () => plan.baseRevision,
  () => historyKey.value++,
);
watch(dryRun, () => historyKey.value++);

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
    <div class="panes">
      <section class="left">
        <div class="branches">
          <label
            v-for="branch in branches"
            :key="branch"
          ><input
            type="checkbox"
            :checked="draft.selectedBranches.includes(branch)"
            @change="toggleBranch(branch, ($event.target as HTMLInputElement).checked)"
          >{{ branch }}</label>
          <label class="toggle"><input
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
          @select-commit="selectCommit"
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
      <section class="right">
        <nav class="tabs">
          <button
            v-for="item in TABS"
            :key="item.key"
            type="button"
            :class="{ active: tab === item.key }"
            @click="tab = item.key"
          >
            {{ item.label }}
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
        :disabled="dryRunning"
        data-testid="dry-run"
        @click="plan.runDryRun()"
      >
        {{ dryRunning ? '解析中…' : 'ドライラン解析' }}
      </button>
      <button
        type="button"
        :disabled="!dirty || issues.length > 0 || plan.saving"
        data-testid="save-recipe"
        @click="plan.save()"
      >
        レシピ保存
      </button>
      <button
        type="button"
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
  display: grid;
  grid-template-columns: minmax(0, 3fr) minmax(0, 2fr);
  gap: 12px;
  flex: 1;
  min-height: 0;
  padding: 8px;
}
.left,
.right {
  display: flex;
  flex-direction: column;
  min-height: 0;
  min-width: 0;
}
.branches {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  font-size: 13px;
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
  border-bottom: 1px solid #d0d7de;
}
.tabs button {
  border: none;
  background: none;
  padding: 6px 10px;
  cursor: pointer;
}
.tabs .active {
  border-bottom: 2px solid #0969da;
  font-weight: bold;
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
