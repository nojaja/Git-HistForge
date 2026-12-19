import type { ReplaceRule } from './types';

/** 置換または検索検証に使う設定。 */
export type ReplaceCondition = Pick<
  ReplaceRule,
  'pattern' | 'isRegex' | 'caseSensitive' | 'targets' | 'fileGlobFilter'
>;

/**
 * 置換と検索検証で共通の照合規則を適用する。リテラルのメタ文字はエスケープする。
 * @param condition 検索語とフラグ
 * @param unicode UTF-8 用の u フラグを付ける場合は true
 * @returns 検索用の正規表現
 */
export function createReplaceRegex(condition: ReplaceCondition, unicode: boolean): RegExp {
  const { pattern, isRegex, caseSensitive } = condition;
  const source = isRegex ? pattern : pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(source, `g${unicode ? 'u' : ''}${caseSensitive ? '' : 'i'}`);
}
