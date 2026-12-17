import type { HistforgeApi, IpcResult } from '@shared/ipc';
import type { GitEnvironment } from '@shared/types';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useEnvironmentStore } from '../../../src/renderer/stores/environment';

const required = { major: 2, minor: 38, patch: 0 };
const okEnv: GitEnvironment = {
  status: 'ok',
  version: { major: 2, minor: 50, patch: 1 },
  raw: 'git version 2.50.1',
  required,
};

type GetEnv = () => Promise<IpcResult<GitEnvironment>>;

function fakeApi(impl: GetEnv): HistforgeApi {
  return { invoke: impl as HistforgeApi['invoke'], on: () => () => undefined };
}

describe('environment ストア', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('初期状態は未取得', () => {
    const store = useEnvironmentStore();
    expect(store.loading).toBe(false);
    expect(store.git).toBeNull();
    expect(store.error).toBeNull();
    expect(store.canStartImport).toBe(false);
  });

  it('load() で git 環境を取得し、ok なら取り込み開始を許可する', async () => {
    const store = useEnvironmentStore();
    await store.load(fakeApi(async () => ({ ok: true, value: okEnv })));

    expect(store.git).toEqual(okEnv);
    expect(store.error).toBeNull();
    expect(store.loading).toBe(false);
    expect(store.canStartImport).toBe(true);
  });

  it('取得中は loading が true', async () => {
    const store = useEnvironmentStore();
    let resolve!: (v: IpcResult<GitEnvironment>) => void;
    const pending = store.load(fakeApi(() => new Promise((r) => (resolve = r))));

    expect(store.loading).toBe(true);
    resolve({ ok: true, value: okEnv });
    await pending;
    expect(store.loading).toBe(false);
  });

  it.each<GitEnvironment>([
    { status: 'unsupported', version: { major: 2, minor: 30, patch: 0 }, raw: 'git version 2.30.0', required },
    { status: 'not_found', required },
    { status: 'error', message: 'failed', required },
  ])('git が $status なら取り込み開始を許可しない', async (env) => {
    const store = useEnvironmentStore();
    await store.load(fakeApi(async () => ({ ok: true, value: env })));

    expect(store.git).toEqual(env);
    expect(store.canStartImport).toBe(false);
  });

  it('IPC がエラーを返したら error に保持する', async () => {
    const store = useEnvironmentStore();
    await store.load(fakeApi(async () => ({ ok: false, error: { code: 'INTERNAL_ERROR', message: 'boom' } })));

    expect(store.git).toBeNull();
    expect(store.error).toBe('boom');
    expect(store.canStartImport).toBe(false);
  });

  it('IPC 呼び出し自体が例外を投げても error に保持しクラッシュしない', async () => {
    const store = useEnvironmentStore();
    await store.load(fakeApi(vi.fn().mockRejectedValue(new Error('ipc down'))));

    expect(store.error).toBe('ipc down');
    expect(store.loading).toBe(false);
  });
});
