<script setup lang="ts">
import type { ShellKind, VerificationConfig, VerificationMode, VerificationTask } from '@shared/types';
import { computed, ref } from 'vue';
import { call, errorMessage } from '../../api';
import { usePlanStore } from '../../stores/plan';

const plan = usePlanStore();
const config = computed(() => plan.verification);
const openError = ref<string | null>(null);
const MODES: ReadonlyArray<{ value: VerificationMode; label: string }> = [
  { value: 'impacted_and_descendants', label: '影響コミットと子孫' },
  { value: 'directly_modified_only', label: '直接変更したコミットのみ' },
  { value: 'all_commits', label: 'すべてのコミット' },
  { value: 'manual_selection', label: '手動選択' },
];
const SHELLS: readonly ShellKind[] = ['cmd', 'powershell', 'bash', 'sh'];

/**
 * 1. 処理名: 検証設定の変更
 * 2. 処理概要: 検証設定の下書きを変更して検証する。
 * 3. 実装理由: 入力のたびに不備を表示するため。
 * @param change 変更
 */
function change(change: (value: VerificationConfig) => void): void {
  void plan.editVerification(change);
}

/**
 * 1. 処理名: タスクの変更
 * 2. 処理概要: 指定した検証タスクを変更する。
 * 3. 実装理由: タスク行の入力欄から呼ぶため。
 * @param index タスクの位置
 * @param update 変更
 */
function updateTask(index: number, update: (task: VerificationTask) => void): void {
  change((value) => {
    const task = value.tasks[index];
    if (task) update(task);
  });
}

/**
 * 1. 処理名: タスクの追加
 * 2. 処理概要: 既定値の検証タスクを末尾に加える。
 * 3. 実装理由: build / test などのタスクを登録するため。
 */
function addTask(): void {
  change((value) => {
    value.tasks.push({
      id: `task-${crypto.randomUUID().slice(0, 8)}`,
      name: '',
      enabled: true,
      sourceType: 'in_repo',
      command: '',
      workingSubDir: '',
      env: {},
      timeoutSec: 600,
    });
  });
}

/**
 * 1. 処理名: 環境変数の解析
 * 2. 処理概要: `NAME=value` を1行ずつ書いた文字列を環境変数の対応表にする。
 * 3. 実装理由: 環境変数を1つの入力欄で編集できるようにするため。
 * @param text 入力
 * @returns 環境変数
 */
function parseEnv(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const at = line.indexOf('=');
    if (at > 0) env[line.slice(0, at).trim()] = line.slice(at + 1);
  }
  return env;
}

/**
 * 1. 処理名: スクリプト置き場を開く
 * 2. 処理概要: workspace/script/ をファイラーで開く。
 * 3. 実装理由: external_script のタスクを置く場所を開けるようにするため。
 * @returns 完了
 */
async function openScriptDir(): Promise<void> {
  openError.value = null;
  try {
    await call('external:open', 'scriptDir', 'folder');
  } catch (error) {
    openError.value = errorMessage(error);
  }
}

/**
 * 1. 処理名: シェルの設定
 * 2. 処理概要: 空欄なら OS の既定のシェルに戻し、それ以外は指定のシェルを設定する。
 * 3. 実装理由: 既定のシェルを使うタスクに shell を保存しないため。
 * @param index タスクの位置
 * @param shell 選択値
 */
function setShell(index: number, shell: string): void {
  updateTask(index, (task) => {
    const found = SHELLS.find((kind) => kind === shell);
    if (found) task.shell = found;
    else delete task.shell;
  });
}

const text = (event: Event): string => (event.target as HTMLInputElement).value;
const envText = (env: Record<string, string>): string =>
  Object.entries(env)
    .map(([name, value]) => `${name}=${value}`)
    .join('\n');
const issuesFor = (id: string) => plan.verificationIssues.filter((issue) => issue.taskId === id);
const generalIssues = computed(() => plan.verificationIssues.filter((issue) => issue.taskId === undefined));
</script>

<template>
  <div
    v-if="config"
    class="verification"
  >
    <label>検証対象
      <select
        :value="config.mode"
        @change="change((value) => (value.mode = text($event) as VerificationMode))"
      >
        <option
          v-for="mode in MODES"
          :key="mode.value"
          :value="mode.value"
        >{{ mode.label }}</option>
      </select>
    </label>
    <label v-if="config.mode === 'manual_selection'">対象コミット（1行に1つ）
      <textarea
        :value="config.manualSelection.join('\n')"
        rows="3"
        @change="change((value) => (value.manualSelection = text($event).split(/\s+/).filter((sha) => sha !== '')))"
      />
    </label>
    <div
      v-for="(task, index) in config.tasks"
      :key="task.id"
      class="task"
      data-testid="verification-task"
    >
      <div class="row">
        <input
          type="checkbox"
          :checked="task.enabled"
          title="有効"
          @change="updateTask(index, (t) => (t.enabled = ($event.target as HTMLInputElement).checked))"
        >
        <input
          type="text"
          :value="task.name"
          placeholder="タスク名"
          @input="updateTask(index, (t) => (t.name = text($event)))"
        >
        <select
          :value="task.sourceType"
          @change="updateTask(index, (t) => (t.sourceType = text($event) === 'external_script' ? 'external_script' : 'in_repo'))"
        >
          <option value="in_repo">
            リポジトリ内
          </option>
          <option value="external_script">
            外部スクリプト
          </option>
        </select>
        <select
          :value="task.shell ?? ''"
          @change="setShell(index, text($event))"
        >
          <option value="">
            既定のシェル
          </option>
          <option
            v-for="shell in SHELLS"
            :key="shell"
            :value="shell"
          >
            {{ shell }}
          </option>
        </select>
        <button
          type="button"
          @click="change((value) => value.tasks.splice(index, 1))"
        >
          削除
        </button>
      </div>
      <div class="row">
        <input
          class="command"
          type="text"
          :value="task.command"
          placeholder="コマンド（例: npm test）"
          @input="updateTask(index, (t) => (t.command = text($event)))"
        >
        <input
          type="text"
          :value="task.workingSubDir"
          placeholder="作業サブディレクトリ"
          @input="updateTask(index, (t) => (t.workingSubDir = text($event)))"
        >
        <label>タイムアウト（秒）<input
          type="number"
          min="1"
          :value="task.timeoutSec"
          @change="updateTask(index, (t) => (t.timeoutSec = Number(text($event))))"
        ></label>
      </div>
      <textarea
        :value="envText(task.env)"
        rows="2"
        placeholder="環境変数（NAME=value を1行に1つ）"
        @change="updateTask(index, (t) => (t.env = parseEnv(text($event))))"
      />
      <p
        v-for="issue in issuesFor(task.id)"
        :key="issue.code + issue.message"
        class="issue"
      >
        {{ issue.message }}
      </p>
    </div>
    <div class="row">
      <button
        type="button"
        data-testid="add-task"
        @click="addTask"
      >
        タスクを追加
      </button>
      <button
        type="button"
        @click="openScriptDir"
      >
        script/ を開く
      </button>
    </div>
    <label>作業ツリーの掃除
      <select
        :value="config.cleanMode"
        @change="change((value) => (value.cleanMode = text($event) === 'fdx' ? 'fdx' : 'fd'))"
      >
        <option value="fd">未追跡ファイルを削除（無視ファイルは残す）</option>
        <option value="fdx">無視ファイルも削除</option>
      </select>
    </label>
    <label>成功後の後片付けコマンド
      <input
        type="text"
        :value="config.postSuccessCleanup?.command ?? ''"
        placeholder="なし"
        @change="change((value) => (value.postSuccessCleanup = text($event) ? { command: text($event) } : null))"
      >
    </label>
    <p
      v-for="issue in generalIssues"
      :key="issue.code + issue.message"
      class="issue"
    >
      {{ issue.message }}
    </p>
    <p
      v-if="openError"
      class="issue"
    >
      {{ openError }}
    </p>
    <button
      type="button"
      :disabled="!plan.verificationDirty || plan.verificationIssues.length > 0"
      data-testid="save-verification"
      @click="plan.saveVerification()"
    >
      検証設定を保存
    </button>
  </div>
</template>

<style scoped>
.verification {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.task {
  border: 1px solid #d8dee4;
  padding: 6px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}
.command {
  flex: 1;
  min-width: 200px;
}
.issue {
  color: #cf222e;
  font-size: 12px;
  margin: 0;
}
</style>
