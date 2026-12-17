<script setup lang="ts">
import type { PlanWarning } from '@shared/types';
import { shortSha } from '../../format';
import { usePlanStore } from '../../stores/plan';

const plan = usePlanStore();

/**
 * 1. 処理名: 警告の対象
 * 2. 処理概要: 警告の対象（コミット・パス・参照）を1行にまとめる。
 * 3. 実装理由: 警告の種類ごとに異なる項目を同じ形で表示するため。
 * @param warning 警告
 * @returns 表示文字列
 */
function subject(warning: PlanWarning): string {
  const parts = [
    ...(warning.commit ? [shortSha(warning.commit)] : []),
    ...(warning.commits ?? []).map(shortSha),
    ...(warning.path ? [warning.path] : []),
    ...(warning.paths ?? []),
    ...(warning.refs ?? []),
    ...(warning.token ? [warning.token] : []),
    ...(warning.problem ? [warning.problem] : []),
  ];
  return parts.join(', ');
}
</script>

<template>
  <div class="preview">
    <p v-if="!plan.dryRun">
      「ドライラン解析」を実行すると、影響の予測を表示します。
    </p>
    <template v-else>
      <p
        v-if="plan.dryRunStale"
        class="stale"
      >
        下書きが変更されています。もう一度ドライラン解析を実行してください。
      </p>
      <table data-testid="dryrun-totals">
        <tbody>
          <tr><th>コミット数</th><td>{{ plan.dryRun.totals.commits }}</td></tr>
          <tr><th>直接変更</th><td>{{ plan.dryRun.totals.direct }}</td></tr>
          <tr><th>伝搬</th><td>{{ plan.dryRun.totals.propagated }}</td></tr>
          <tr><th>変更なし</th><td>{{ plan.dryRun.totals.reused }}</td></tr>
          <tr><th>ドロップ</th><td>{{ plan.dryRun.totals.dropped }}</td></tr>
          <tr><th>統合</th><td>{{ plan.dryRun.totals.squashed }}</td></tr>
          <tr><th>検証対象</th><td>{{ plan.dryRun.verificationTargets.length }}</td></tr>
        </tbody>
      </table>
      <h4>警告（{{ plan.dryRun.warnings.length }}）</h4>
      <ul>
        <li
          v-for="(warning, index) in plan.dryRun.warnings"
          :key="index"
          :class="warning.severity"
          data-testid="dryrun-warning"
        >
          {{ warning.code }}: {{ subject(warning) }}
        </li>
      </ul>
      <h4>参照の移動</h4>
      <ul>
        <li
          v-for="entry in plan.dryRun.refMap"
          :key="entry.ref"
        >
          {{ entry.ref }}: {{ shortSha(entry.from) }} → {{ entry.to ? shortSha(entry.to) : '削除' }}
        </li>
      </ul>
    </template>
  </div>
</template>

<style scoped>
.preview {
  font-size: 13px;
}
th {
  text-align: left;
  padding-right: 12px;
  font-weight: normal;
  color: #57606a;
}
.stale,
.warning {
  color: #9a6700;
}
.error {
  color: #cf222e;
  font-weight: bold;
}
</style>
