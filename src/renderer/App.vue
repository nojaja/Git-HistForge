<script setup lang="ts">
import { storeToRefs } from 'pinia';
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import appIconUrl from '../../build/icon.png';
import EnvironmentStatusBar from './components/EnvironmentStatusBar.vue';
import SettingsDialog from './components/SettingsDialog.vue';
import { STATE_LABELS } from './format';
import { useEnvironmentStore } from './stores/environment';
import { useMcpStore } from './stores/mcp';
import { usePlanStore } from './stores/plan';
import { usePreferencesStore } from './stores/preferences';
import { useReplayStore } from './stores/replay';
import { useSessionStore } from './stores/session';
import CompleteView from './views/CompleteView.vue';
import PlanView from './views/PlanView.vue';
import ReplayView from './views/ReplayView.vue';
import StartView from './views/StartView.vue';

const environment = useEnvironmentStore();
const session = useSessionStore();
const plan = usePlanStore();
const replay = useReplayStore();
const preferences = usePreferencesStore();
const mcp = useMcpStore();
const { view, screen, state } = storeToRefs(session);
const settingsOpen = ref(false);
const WORKFLOW_STEPS = [
  { key: 'start', label: '1. 取り込み' },
  { key: 'plan', label: '2. 計画' },
  { key: 'replay', label: '3. リプレイ' },
  { key: 'complete', label: '4. 完了' },
] as const;
const currentStepIndex = computed(() => WORKFLOW_STEPS.findIndex((step) => step.key === screen.value));

watch(view, (next) => plan.syncFromSession(next), { immediate: true });
watch(
  () => view.value?.paths.root ?? null,
  (root) => {
    if (root) void replay.init();
    else replay.dispose();
  },
);

onMounted(() => {
  void environment.load();
  void preferences.load();
  void session.init();
  void mcp.init();
});
onBeforeUnmount(() => {
  session.dispose();
  replay.dispose();
  mcp.dispose();
});

/**
 * 1. 処理名: ワークスペースを閉じる
 * 2. 処理概要: 未保存の下書きがあれば確認したうえで、ワークスペースを閉じる。
 * 3. 実装理由: 下書きを黙って失わないため（docs/specs/gui-views.md 2.2）。
 * @returns 完了
 */
async function closeWorkspace(): Promise<void> {
  const unsaved = plan.dirty || plan.verificationDirty;
  if (unsaved && !window.confirm('未保存の変更を破棄してワークスペースを閉じます。よろしいですか？')) return;
  await session.close();
}
</script>

<template>
  <div class="app">
    <header class="app-header">
      <div class="header-left">
        <div class="brand-block">
          <img
            class="brand-icon"
            :src="appIconUrl"
            width="28"
            height="28"
            alt=""
            data-testid="brand-icon"
          >
          <div class="brand-text">
            <div class="brand-title-row">
              <strong class="brand-title">Git-HistForge</strong>
              <span
                v-if="state"
                class="state"
              >{{ STATE_LABELS[state] }}</span>
            </div>
            <div
              v-if="view"
              class="workspace-row"
            >
              <svg
                class="folder-icon"
                viewBox="0 0 16 16"
                width="13"
                height="13"
                fill="none"
                aria-hidden="true"
                data-testid="workspace-folder-icon"
              >
                <path
                  d="M1.75 3.5A1.25 1.25 0 0 1 3 2.25h3.17a1.25 1.25 0 0 1 .94.43l.93 1.07c.12.14.3.22.49.22H13A1.25 1.25 0 0 1 14.25 5.2v7.05A1.25 1.25 0 0 1 13 13.5H3a1.25 1.25 0 0 1-1.25-1.25V3.5Z"
                  stroke="#64748B"
                  stroke-width="1.2"
                />
              </svg>
              <span
                class="workspace"
                data-testid="workspace-root"
              >{{ view.paths.root }}</span>
            </div>
          </div>
        </div>
        <span
          v-if="view?.notices.dirtySource"
          class="notice"
        >取り込み元に未コミットの変更があります（取り込み対象外）</span>
      </div>
      <nav
        class="workflow-stepper"
        aria-label="ワークフロー進行状況"
        data-testid="workflow-stepper"
      >
        <template
          v-for="(step, idx) in WORKFLOW_STEPS"
          :key="step.key"
        >
          <span
            v-if="idx > 0"
            class="step-connector"
            data-testid="step-connector"
            aria-hidden="true"
          />
          <span
            :class="['step-item', { active: screen === step.key, done: idx < currentStepIndex }]"
            :data-testid="`step-${step.key}`"
          >
            <svg
              v-if="idx < currentStepIndex"
              class="step-done-icon"
              viewBox="0 0 16 16"
              width="15"
              height="15"
              fill="none"
              aria-hidden="true"
              data-testid="step-done-icon"
            >
              <circle
                cx="8"
                cy="8"
                r="7"
                fill="#1A7F37"
              />
              <path
                d="M4.8 8.2L7 10.4L11.4 5.8"
                stroke="#FFFFFF"
                stroke-width="1.6"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            </svg>
            <span
              v-else-if="screen !== step.key"
              class="step-circle"
              aria-hidden="true"
              data-testid="step-pending-icon"
            />
            <span>{{ step.label }}</span>
          </span>
        </template>
      </nav>
      <div class="header-actions">
        <button
          type="button"
          class="header-btn"
          data-testid="open-settings"
          @click="settingsOpen = true"
        >
          <svg
            class="settings-icon"
            viewBox="0 0 16 16"
            width="14"
            height="14"
            fill="none"
            aria-hidden="true"
            data-testid="settings-icon"
          >
            <path
              d="M6.8 1.8h2.4l.35 1.55c.4.14.78.34 1.12.6l1.5-.52 1.2 2.08-1.15 1.05c.05.23.08.47.08.72 0 .25-.03.49-.08.72l1.15 1.05-1.2 2.08-1.5-.52c-.34.26-.72.46-1.12.6l-.35 1.55H6.8l-.35-1.55a4.6 4.6 0 0 1-1.12-.6l-1.5.52-1.2-2.08 1.15-1.05A4.4 4.4 0 0 1 3.7 8c0-.25.03-.49.08-.72L2.63 6.23l1.2-2.08 1.5.52c.34-.26.72-.46 1.12-.6L6.8 1.8Z"
              stroke="#475569"
              stroke-width="1.2"
              stroke-linejoin="round"
            />
            <circle
              cx="8"
              cy="8"
              r="2"
              stroke="#475569"
              stroke-width="1.2"
            />
          </svg>
          <span>設定</span>
        </button>
        <button
          v-if="view && screen !== 'replay'"
          type="button"
          class="header-btn"
          data-testid="close-workspace"
          @click="closeWorkspace"
        >
          閉じる
        </button>
      </div>
    </header>
    <main class="app-main">
      <StartView v-if="screen === 'start'" />
      <PlanView v-else-if="screen === 'plan'" />
      <ReplayView v-else-if="screen === 'replay'" />
      <CompleteView v-else />
    </main>
    <EnvironmentStatusBar />
    <SettingsDialog
      :open="settingsOpen"
      @close="settingsOpen = false"
    />
  </div>
</template>

<style scoped>
.app-header {
  display: grid;
  grid-template-columns: 1fr auto 1fr;
  align-items: center;
  gap: 16px;
  padding: 8px 16px;
  min-height: 40px;
  border-bottom: 1px solid var(--border-muted);
  background: var(--bg-surface);
}
.header-left {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}
.brand-block {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}
.brand-icon {
  flex-shrink: 0;
  border-radius: 6px;
  display: block;
}
.brand-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.brand-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.brand-title {
  font-size: 15px;
  font-weight: 700;
  color: #1e293b;
  line-height: 1.2;
}
.state {
  font-size: 10px;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--bg-subtle);
  color: var(--text-secondary);
  border: 1px solid var(--border-muted);
  white-space: nowrap;
}
.workspace-row {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
}
.folder-icon {
  flex-shrink: 0;
}
.workspace {
  font-size: 11px;
  color: var(--text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.workflow-stepper {
  display: flex;
  align-items: center;
  gap: 8px;
}
.step-connector {
  width: 24px;
  height: 1px;
  background: var(--border-default);
}
.step-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text-muted);
  white-space: nowrap;
  padding: 4px 2px;
}
.step-item.done {
  color: var(--success-fg);
  font-weight: 500;
}
.step-item.active {
  background: var(--accent-primary);
  color: #ffffff;
  font-weight: 600;
  padding: 4px 12px;
  border-radius: 999px;
}
.step-done-icon {
  flex-shrink: 0;
}
.step-circle {
  width: 13px;
  height: 13px;
  border-radius: 50%;
  border: 1.5px solid var(--border-default);
  background: var(--bg-surface);
  box-sizing: border-box;
  flex-shrink: 0;
}
.header-actions {
  display: flex;
  align-items: center;
  justify-self: end;
  gap: 8px;
}
.header-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  background: var(--bg-surface);
  border: 1px solid var(--border-default);
  border-radius: var(--radius-md);
  color: var(--text-primary);
  font-weight: 500;
  box-shadow: 0 1px 2px rgb(15 23 42 / 5%);
}
.header-btn:hover:not(:disabled) {
  background: var(--bg-canvas);
}
</style>
