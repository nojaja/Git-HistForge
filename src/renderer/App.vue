<script setup lang="ts">
import { storeToRefs } from 'pinia';
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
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
      <strong>Git-HistForge</strong>
      <span
        v-if="view"
        class="workspace"
        data-testid="workspace-root"
      >{{ view.paths.root }}</span>
      <span
        v-if="state"
        class="state"
      >{{ STATE_LABELS[state] }}</span>
      <span
        v-if="view?.notices.dirtySource"
        class="notice"
      >取り込み元に未コミットの変更があります（取り込み対象外）</span>
      <span class="spacer" />
      <button
        v-if="view && screen !== 'replay'"
        type="button"
        data-testid="close-workspace"
        @click="closeWorkspace"
      >
        閉じる
      </button>
      <button
        type="button"
        data-testid="open-settings"
        @click="settingsOpen = true"
      >
        設定
      </button>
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
