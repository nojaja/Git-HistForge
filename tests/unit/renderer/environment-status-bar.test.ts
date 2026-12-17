import { mount } from '@vue/test-utils';
import { createPinia, type Pinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it } from 'vitest';
import EnvironmentStatusBar from '../../../src/renderer/components/EnvironmentStatusBar.vue';
import { useEnvironmentStore } from '../../../src/renderer/stores/environment';

const required = { major: 2, minor: 38, patch: 0 };

describe('EnvironmentStatusBar', () => {
  let pinia: Pinia;

  beforeEach(() => {
    pinia = createPinia();
    setActivePinia(pinia);
  });

  function mountBar() {
    return mount(EnvironmentStatusBar, { global: { plugins: [pinia] } });
  }

  it('取得中は確認中と表示する', () => {
    useEnvironmentStore().loading = true;
    expect(mountBar().text()).toContain('git を確認しています');
  });

  it('ok なら検出バージョンを表示する', () => {
    useEnvironmentStore().git = {
      status: 'ok',
      version: { major: 2, minor: 50, patch: 1 },
      raw: 'git version 2.50.1.windows.1',
      required,
    };
    const wrapper = mountBar();
    expect(wrapper.text()).toContain('git 2.50.1');
    expect(wrapper.get('[data-testid="git-status"]').attributes('data-status')).toBe('ok');
  });

  it('unsupported なら検出バージョンと必要バージョンを示す', () => {
    useEnvironmentStore().git = {
      status: 'unsupported',
      version: { major: 2, minor: 30, patch: 0 },
      raw: 'git version 2.30.0',
      required,
    };
    const wrapper = mountBar();
    expect(wrapper.text()).toContain('2.30.0');
    expect(wrapper.text()).toContain('2.38.0 以上');
    expect(wrapper.get('[data-testid="git-status"]').attributes('data-status')).toBe('unsupported');
  });

  it('not_found ならセットアップを案内する', () => {
    useEnvironmentStore().git = { status: 'not_found', required };
    const wrapper = mountBar();
    expect(wrapper.text()).toContain('git が見つかりません');
    expect(wrapper.text()).toContain('PATH');
  });

  it('error なら理由を表示する', () => {
    useEnvironmentStore().git = { status: 'error', message: 'exit code 1', required };
    expect(mountBar().text()).toContain('exit code 1');
  });

  it('IPC エラーを表示する', () => {
    useEnvironmentStore().error = 'boom';
    expect(mountBar().text()).toContain('boom');
  });
});
