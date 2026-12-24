import { describe, expect, it } from 'vitest';
import {
  type HistoryIntegrationRequest,
  sameIntegrationRequest,
  usesAddedBase,
} from '../../../src/shared/types/integration';

/** 比較の基準にする統合設定（任意項目もすべて指定する）。 */
const BASE: HistoryIntegrationRequest = {
  usePrediction: true,
  mode: 'primary-insert',
  sourceId: 'src-b',
  base: 'base-sha',
  start: 'start-sha',
  end: 'end-sha',
  continueThrough: 'through-sha',
  sourceBranch: 'feature',
  branch: 'integrated',
  targetBranch: 'main',
};

describe('sameIntegrationRequest', () => {
  it('内容が同じなら別のオブジェクトでも同じ設定とみなす', () => {
    expect(sameIntegrationRequest(BASE, { ...BASE })).toBe(true);
  });

  it.each<[keyof HistoryIntegrationRequest, unknown]>([
    ['usePrediction', false],
    ['mode', 'added-tail'],
    ['sourceId', 'src-c'],
    ['base', 'other-base'],
    ['start', 'other-start'],
    ['end', 'other-end'],
    ['continueThrough', 'other-through'],
    ['sourceBranch', 'other-feature'],
    ['branch', 'other-integrated'],
    ['targetBranch', 'develop'],
  ])('%s だけが違えば別の設定とみなす', (key, value) => {
    const changed = { ...BASE, [key]: value } as HistoryIntegrationRequest;
    expect(sameIntegrationRequest(BASE, changed)).toBe(false);
    expect(sameIntegrationRequest(changed, BASE)).toBe(false);
  });
});

describe('usesAddedBase', () => {
  it.each<[HistoryIntegrationRequest['mode'], boolean]>([
    ['added-tail', true],
    ['added-cutoff', true],
    ['primary-insert', false],
    ['primary-tail', false],
    [undefined, false],
  ])('つなぎ方 %s で B を土台にするかは %s', (mode, expected) => {
    expect(usesAddedBase(mode)).toBe(expected);
  });
});
