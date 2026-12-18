<script setup lang="ts">
import type { OpenTarget, OpenTool, PauseInfo, SessionState } from '@shared/types';
import { storeToRefs } from 'pinia';
import { computed, onMounted, ref } from 'vue';
import { call, errorMessage } from '../api';
import { useReplayStore } from '../stores/replay';

const props = defineProps<{ state: SessionState; pause: PauseInfo | null; currentMessage: string | null }>();

const replay = useReplayStore();
const { changes, selected, running, error, errorCode } = storeToRefs(replay);
const editMessage = ref(false);
const message = ref('');
const openError = ref<string | null>(null);

const paused = computed(() => props.state.startsWith('PAUSED_'));
const reason = computed(() => {
  const pause = props.pause;
  if (!pause) return '';
  if (pause.reason === 'user') return pause.recoveredFromCrash ? '前回の異常終了から復帰しました' : '一時停止中';
  if (pause.reason === 'conflict') return pause.kind === 'merge_conflict' ? 'マージのコンフリクト' : 'パスの衝突';
  const detail = pause.timedOut ? 'タイムアウト' : pause.killedByUser ? '中断' : `終了コード ${pause.exitCode ?? '-'}`;
  return `検証タスク「${pause.taskName}」が失敗しました（${detail}）`;
});
const conflictFiles = computed(() => (props.pause?.reason === 'conflict' ? props.pause.files : []));
const collisions = computed(() => (props.pause?.reason === 'conflict' ? props.pause.collisions : []));

onMounted(() => void replay.refreshChanges());

/**
 * 1. 処理名: 外部ツールで開く
 * 2. 処理概要: 出力リポジトリやスクリプト置き場を外部エディタ・ファイラーで開く。
 * 3. 実装理由: 手動修正を外部ツールへ委ねるため（docs/specs/gui-views.md 2.3）。
 * @param target 開く対象
 * @param tool エディタまたはフォルダ
 * @returns 完了
 */
async function openExternal(target: OpenTarget, tool: OpenTool): Promise<void> {
  openError.value = null;
  try {
    await call('external:open', target, tool);
  } catch (caught) {
    openError.value = errorMessage(caught);
  }
}

/**
 * 1. 処理名: 変更を取り込んで再コミット
 * 2. 処理概要: 選択したファイルと（指定時は）新しいメッセージで現在のコミットを作り直して再検証する。
 * 3. 実装理由: 検証失敗時の Amend & Retry（docs/specs/replay-and-intervention.md 3.1）。
 * @returns 完了
 */
async function retry(): Promise<void> {
  const ok = await replay.retry(editMessage.value ? { message: message.value } : null);
  if (ok) editMessage.value = false;
}

/**
 * 1. 処理名: 検証のスキップ
 * 2. 処理概要: 確認のうえ、失敗した検証をスキップして続行する。
 * 3. 実装理由: スキップは検証の欠落を残すため、誤操作を防ぐ。
 * @returns 完了
 */
async function skip(): Promise<void> {
  if (window.confirm('このコミットの検証をスキップして続行します。よろしいですか？')) await replay.act('replay:skip');
}

/**
 * 1. 処理名: 解消済みとして続行
 * 2. 処理概要: コンフリクトを解消済みとして確定する。未解消が残っている場合は確認のうえ強制する。
 * 3. 実装理由: マーカーの残ったファイルを誤って確定しないため（docs/specs/replay-and-intervention.md 3.2）。
 * @returns 完了
 */
async function resolve(): Promise<void> {
  if (await replay.resolve(false)) return;
  if (errorCode.value !== 'CONFLICT_UNRESOLVED') return;
  if (window.confirm('コンフリクトマーカーまたは未解消のファイルが残っています。このまま確定しますか？'))
    await replay.resolve(true);
}

/**
 * 1. 処理名: メッセージ編集の切り替え
 * 2. 処理概要: 再コミット時にメッセージを変更するかを切り替え、初期値に現在のメッセージを入れる。
 * 3. 実装理由: 修正に合わせてコミットメッセージも直せるようにするため。
 */
function toggleMessage(): void {
  editMessage.value = !editMessage.value;
  if (editMessage.value) message.value = props.currentMessage ?? '';
}
</script>

<template>
  <section
    :class="['intervention', { active: paused }]"
    data-testid="intervention-panel"
  >
    <h3>手動介入</h3>
    <p
      v-if="reason"
      class="reason"
      data-testid="pause-reason"
    >
      {{ reason }}
    </p>
    <ul
      v-if="conflictFiles.length > 0"
      class="files"
    >
      <li
        v-for="file in conflictFiles"
        :key="file"
      >
        {{ file }}
      </li>
    </ul>
    <ul
      v-if="collisions.length > 0"
      class="files"
    >
      <li
        v-for="collision in collisions"
        :key="collision.path"
      >
        {{ collision.path }} ← {{ collision.sources.join(', ') }}
      </li>
    </ul>
    <div
      class="step-block"
      data-testid="intervention-step-1"
    >
      <div class="step-title">
        Step 1: 外部ツールで修正
      </div>
      <div class="buttons">
        <button
          type="button"
          class="btn-secondary"
          @click="openExternal('outputRepo', 'editor')"
        >
          出力リポジトリを外部エディタで開く
        </button>
        <button
          type="button"
          class="btn-secondary"
          @click="openExternal('outputRepo', 'folder')"
        >
          フォルダを開く
        </button>
        <button
          type="button"
          class="btn-secondary"
          @click="openExternal('scriptDir', 'folder')"
        >
          script/ を開く
        </button>
      </div>
    </div>
    <div
      class="changes step-block"
      data-testid="intervention-step-2"
    >
      <div class="changes-header">
        <span class="step-title">Step 2: 作業ツリーの変更確認（{{ changes.length }}）</span>
        <button
          type="button"
          class="btn-secondary"
          @click="replay.refreshChanges()"
        >
          更新
        </button>
      </div>
      <label
        v-for="change in changes"
        :key="change.path"
        class="change"
      >
        <input
          type="checkbox"
          :checked="selected.includes(change.path)"
          @change="replay.toggle(change.path)"
        >
        <code>{{ change.status }}</code> {{ change.path }}
      </label>
    </div>
    <div
      class="step-block"
      data-testid="intervention-step-3"
    >
      <div class="step-title">
        Step 3: 修正を反映して再開
      </div>
      <template v-if="state === 'PAUSED_VERIFY_FAILED'">
        <label><input
          type="checkbox"
          :checked="editMessage"
          @change="toggleMessage"
        >コミットメッセージも変更する</label>
        <textarea
          v-if="editMessage"
          v-model="message"
          rows="4"
        />
        <div class="buttons">
          <button
            type="button"
            class="btn-primary"
            :disabled="running !== null"
            data-testid="action-retry"
            @click="retry"
          >
            変更を取り込んで再コミット＆再検証
          </button>
          <button
            type="button"
            class="btn-secondary"
            :disabled="running !== null"
            @click="replay.act('replay:rerun')"
          >
            検証のみ再実行
          </button>
          <button
            type="button"
            class="btn-ghost skip-link"
            :disabled="running !== null"
            data-testid="action-skip"
            @click="skip"
          >
            この検証をスキップして続行
          </button>
        </div>
      </template>
      <div
        v-else-if="state === 'PAUSED_CONFLICT'"
        class="buttons"
      >
        <button
          type="button"
          class="btn-primary"
          :disabled="running !== null"
          data-testid="action-resolve"
          @click="resolve"
        >
          解消済みとしてコミット＆続行
        </button>
      </div>
      <div
        v-else-if="state === 'PAUSED_USER'"
        class="buttons"
      >
        <button
          type="button"
          class="btn-primary"
          :disabled="running !== null"
          data-testid="action-resume"
          @click="replay.act('replay:resume')"
        >
          リプレイ再開
        </button>
      </div>
    </div>
    <p
      v-if="error || openError"
      class="error"
      data-testid="intervention-error"
    >
      {{ error ?? openError }}
      <button
        v-if="errorCode === 'HEAD_MISMATCH'"
        type="button"
        @click="replay.act('replay:recoverHead')"
      >
        HEAD を復旧する
      </button>
    </p>
  </section>
</template>

<style scoped>
.intervention {
  border: 1px solid var(--border-default);
  border-radius: var(--radius-md);
  background: var(--bg-surface);
  padding: 10px;
  font-size: 13px;
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.intervention.active {
  border: 2px solid #d4a72c;
  background: #fffbeb;
}
.step-block {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.step-title {
  font-size: 12px;
  font-weight: 700;
  color: var(--text-primary);
}
.skip-link {
  color: var(--warning-fg);
  font-size: 12px;
}
h3 {
  margin: 0 0 4px;
  font-size: 14px;
}
.reason {
  font-weight: bold;
}
.files {
  margin: 4px 0;
  font-family: Consolas, monospace;
  font-size: 12px;
}
.buttons {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin: 6px 0;
}
.changes-header {
  display: flex;
  gap: 8px;
  align-items: center;
}
.change {
  display: block;
  font-size: 12px;
}
textarea {
  width: 100%;
  box-sizing: border-box;
}
.error {
  color: #cf222e;
}
</style>
