import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ExecutionLogRecord } from '@shared/types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ExecutionLogger } from '../../src/main/infra/execution-logger';
import { readJsonl } from '../../src/main/infra/jsonl-file';
import { RECENT_WORKSPACES_LIMIT, RecentWorkspaces } from '../../src/main/infra/recent-workspaces';
import { createTempDir } from '../helpers/temp-dir';

const NOW = () => new Date(Date.UTC(2026, 0, 1));

describe('ワークスペースの永続化（docs/architecture.md 3.1・3.2）', () => {
  let temp: Awaited<ReturnType<typeof createTempDir>>;

  beforeEach(async () => {
    temp = await createTempDir();
  });

  afterEach(async () => {
    await temp.cleanup();
  });

  it('実行ログは連番を継続し、書きかけの末尾行を切り詰めてから追記する', async () => {
    const path = join(temp.path, 'execution-log.jsonl');
    const first = await ExecutionLogger.open(path, NOW);
    await Promise.all([
      first.append({ kind: 'app', level: 'info', message: 'a' }),
      first.append({ kind: 'app', level: 'info', message: 'b' }, 'f'.repeat(40)),
    ]);
    await appendFile(path, '{"v":1,"seq":3');
    const second = await ExecutionLogger.open(path, NOW);
    await second.append({ kind: 'app', level: 'warn', message: 'c' });
    const { records, truncatedBytes } = await readJsonl<ExecutionLogRecord>(path);
    expect(truncatedBytes).toBe(0);
    expect(records.map((record) => [record.seq, record.kind === 'app' && record.message])).toEqual([
      [1, 'a'],
      [2, 'b'],
      [3, 'c'],
    ]);
    expect(records[1]).toMatchObject({ v: 1, at: '2026-01-01T00:00:00.000Z', origSha: 'f'.repeat(40) });
  });

  it('最近のワークスペースは最後に開いた順で上限件数まで保持し、削除できる', async () => {
    const recent = new RecentWorkspaces(join(temp.path, 'recent-workspaces.json'));
    expect(await recent.list()).toEqual([]);
    const entry = (index: number) => ({
      path: `/ws/${index}`,
      state: 'PLANNING' as const,
      progress: null,
      openedAt: `2026-01-01T00:00:${String(index).padStart(2, '0')}Z`,
    });
    for (let index = 0; index <= RECENT_WORKSPACES_LIMIT; index++) await recent.touch(entry(index));
    await recent.touch(entry(5));
    const list = await recent.list();
    expect(list).toHaveLength(RECENT_WORKSPACES_LIMIT);
    expect(list.slice(0, 2).map((item) => item.path)).toEqual(['/ws/5', `/ws/${RECENT_WORKSPACES_LIMIT}`]);
    expect(list.map((item) => item.path)).not.toContain('/ws/0');
    await recent.remove('/ws/5');
    expect((await recent.list()).map((item) => item.path)).not.toContain('/ws/5');
  });
});
