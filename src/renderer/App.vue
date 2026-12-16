<script setup lang="ts">
import { onMounted } from 'vue';
import EnvironmentStatusBar from './components/EnvironmentStatusBar.vue';
import { useEnvironmentStore } from './stores/environment';

const environment = useEnvironmentStore();

onMounted(() => {
  void environment.load();
});
</script>

<template>
  <div class="app">
    <main class="app-main">
      <h1>Git-HistForge</h1>
      <p>Git History Rewrite &amp; Verification GUI</p>
    </main>
    <EnvironmentStatusBar />
  </div>
</template>

<style>
html,
body,
#app {
  height: 100%;
  margin: 0;
}

body {
  font-family: system-ui, 'Segoe UI', 'Yu Gothic UI', 'Noto Sans JP', sans-serif;
}

.app {
  display: flex;
  flex-direction: column;
  height: 100%;
}

.app-main {
  flex: 1;
  padding: 24px;
  overflow: auto;
}
</style>
