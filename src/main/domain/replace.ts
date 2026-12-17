import type { ReplaceRule } from '@shared/types';
import { createGlobMatcher, type PathMatcher, pathPatternErrorMessage, validateGlobPattern } from './glob';

/** 置換ルールの検証エラー種別。 */
export type ReplaceRuleErrorCode = 'EMPTY_PATTERN' | 'INVALID_REGEX' | 'INVALID_GLOB_FILTER';

/** 置換ルールの検証エラー。 */
export interface ReplaceRuleError {
  ruleId: string;
  code: ReplaceRuleErrorCode;
  message: string;
}

/** 置換の適用対象（`ReplaceRule.targets` のキー）。 */
export type ReplaceTarget = keyof ReplaceRule['targets'];

/** 文字列として照合するルールの正規表現。 */
interface RegexMatcher {
  kind: 'regex';
  /** UTF-8 として妥当な対象に使う（`u` フラグ付き）。 */
  unicode: RegExp;
  /** UTF-8 として不正な対象に latin1 で使う（`u` フラグなし。構文上作れない場合は null）。 */
  latin1: RegExp | null;
  /** `String.prototype.replace` へ渡す置換文字列。 */
  replacement: string;
}

/** バイト列として照合する単純文字列ルール（大小区別あり）。 */
interface BytesMatcher {
  kind: 'bytes';
  pattern: Buffer;
  replacement: Buffer;
}

/**
 * 1. 処理名: コンパイル済み置換ルール
 * 2. 処理概要: 検証済みの置換ルールと、その照合器・fileGlobFilter の照合関数をまとめた型。
 * 3. 実装理由: 大量の blob へ適用する際に、正規表現や glob の構築を一度だけで済ませるため。
 */
export interface CompiledReplaceRule {
  id: string;
  rule: ReplaceRule;
  matcher: RegexMatcher | BytesMatcher;
  /** fileGlobFilter の照合関数（指定なしは null）。 */
  fileFilter: PathMatcher | null;
}

/**
 * 1. 処理名: 置換結果
 * 2. 処理概要: 置換後のバイト列、変更有無、ルールごとのヒット件数、非UTF-8 への正規表現適用有無。
 * 3. 実装理由: 置換結果を Dry-Run の集計と警告にもそのまま使うため。
 */
export interface ReplaceResult {
  bytes: Buffer;
  changed: boolean;
  hits: Record<string, number>;
  /** UTF-8 として不正な対象へ正規表現（または大小区別なしの単純文字列）を適用した。 */
  nonUtf8Regex: boolean;
}

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * 1. 処理名: 正規表現特殊文字のエスケープ
 * 2. 処理概要: 単純文字列を正規表現の中で文字どおりに一致させるためにエスケープする。
 * 3. 実装理由: 大小区別なしの単純文字列を `i` フラグ付き正規表現で処理するため（docs/domain.md 3.1.1）。
 * @param text エスケープする文字列
 * @returns エスケープ後の文字列
 */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 1. 処理名: 正規表現フラグ決定
 * 2. 処理概要: 置換ルールから正規表現フラグ（常に `g`、大小区別なしで `i`、必要に応じ `u`）を組み立てる。
 * 3. 実装理由: multiline / dotAll を付与しない規則（docs/domain.md 3.1.1）を1か所で守るため。
 * @param rule 置換ルール
 * @param unicode `u` フラグを付けるか
 * @returns フラグ文字列
 */
function regexFlags(rule: ReplaceRule, unicode: boolean): string {
  return `g${unicode ? 'u' : ''}${rule.caseSensitive ? '' : 'i'}`;
}

/**
 * 1. 処理名: 置換ルール検証
 * 2. 処理概要: パターンの空チェック、正規表現の構文、fileGlobFilter の形式を検証する。
 * 3. 実装理由: 不正なルールを入力時点でエラー表示し、リプレイ開始をブロックするため（docs/specs/rewrite-rules-and-plan.md 2.2）。
 * @param rule 検証する置換ルール
 * @returns エラー一覧（問題なければ空）
 */
export function validateReplaceRule(rule: ReplaceRule): ReplaceRuleError[] {
  const errors: ReplaceRuleError[] = [];
  if (rule.pattern === '') {
    errors.push({ ruleId: rule.id, code: 'EMPTY_PATTERN', message: '検索パターンが空です' });
  } else if (rule.isRegex) {
    try {
      new RegExp(rule.pattern, regexFlags(rule, true));
    } catch (error) {
      errors.push({ ruleId: rule.id, code: 'INVALID_REGEX', message: `正規表現が不正です: ${String(error)}` });
    }
  }
  const globError = rule.fileGlobFilter === undefined ? null : validateGlobPattern(rule.fileGlobFilter);
  if (globError) {
    errors.push({ ruleId: rule.id, code: 'INVALID_GLOB_FILTER', message: pathPatternErrorMessage(globError) });
  }
  return errors;
}

/**
 * 1. 処理名: latin1 用正規表現の生成
 * 2. 処理概要: `u` フラグなしの正規表現を生成する。`u` 前提の構文で生成できない場合は null を返す。
 * 3. 実装理由: 非UTF-8 の対象をバイト透過で照合するため（docs/domain.md 3.1.1）。
 * @param source 正規表現のソース
 * @param rule 置換ルール
 * @returns 正規表現または null
 */
function tryLatin1Regex(source: string, rule: ReplaceRule): RegExp | null {
  try {
    return new RegExp(source, regexFlags(rule, false));
  } catch {
    return null;
  }
}

/**
 * 1. 処理名: 照合器の構築
 * 2. 処理概要: 単純文字列（大小区別あり）はバイト列照合、それ以外は正規表現照合の照合器を構築する。
 * 3. 実装理由: 単純文字列は元の文字コードを問わずバイト単位で置換し、それ以外は JavaScript の RegExp に委ねるため。
 * @param rule 検証済みの置換ルール
 * @returns 照合器
 */
function buildMatcher(rule: ReplaceRule): RegexMatcher | BytesMatcher {
  if (!rule.isRegex && rule.caseSensitive) {
    return {
      kind: 'bytes',
      pattern: Buffer.from(rule.pattern, 'utf8'),
      replacement: Buffer.from(rule.replacement, 'utf8'),
    };
  }
  const source = rule.isRegex ? rule.pattern : escapeRegExp(rule.pattern);
  return {
    kind: 'regex',
    unicode: new RegExp(source, regexFlags(rule, true)),
    latin1: tryLatin1Regex(source, rule),
    replacement: rule.isRegex ? rule.replacement : rule.replacement.replaceAll('$', '$$$$'),
  };
}

/**
 * 1. 処理名: 置換ルール群のコンパイル
 * 2. 処理概要: 全ルールを検証し、有効かつエラーのないルールを登録順にコンパイルする。
 * 3. 実装理由: 検証エラー（無効ルール分も含む）の提示と、適用用の照合器構築を一度に行うため。
 * @param rules 置換ルール一覧（登録順）
 * @returns コンパイル済みルールと検証エラー
 */
export function compileReplaceRules(rules: readonly ReplaceRule[]): {
  compiled: CompiledReplaceRule[];
  errors: ReplaceRuleError[];
} {
  const compiled: CompiledReplaceRule[] = [];
  const errors: ReplaceRuleError[] = [];
  for (const rule of rules) {
    const ruleErrors = validateReplaceRule(rule);
    errors.push(...ruleErrors);
    if (rule.enabled && ruleErrors.length === 0) {
      const fileFilter = rule.fileGlobFilter === undefined ? null : createGlobMatcher(rule.fileGlobFilter);
      compiled.push({ id: rule.id, rule, matcher: buildMatcher(rule), fileFilter });
    }
  }
  return { compiled, errors };
}

/**
 * 1. 処理名: 適用対象によるルール選択
 * 2. 処理概要: 適用対象フラグで絞り込み、本文置換ではパス（パス置換後）で fileGlobFilter を照合する。
 * 3. 実装理由: 本文・パス・メッセージ・人名メールごとに適用するルールを決める規則を1か所にまとめるため。
 * @param compiled コンパイル済みルール一覧
 * @param target 適用対象
 * @param gitPath 本文置換時のファイルパス（パス置換後）
 * @returns 適用するルール一覧（登録順）
 */
export function rulesForTarget(
  compiled: readonly CompiledReplaceRule[],
  target: ReplaceTarget,
  gitPath?: string,
): CompiledReplaceRule[] {
  return compiled.filter((rule) => {
    if (!rule.rule.targets[target]) return false;
    if (target !== 'fileContent' || rule.fileFilter === null) return true;
    return gitPath !== undefined && rule.fileFilter(gitPath);
  });
}

/**
 * 1. 処理名: バイト列の単純置換
 * 2. 処理概要: パターンのバイト列に一致する箇所を左から重ならないようにすべて置換する。
 * 3. 実装理由: 元の文字コード・改行・BOM を保ったまま、ヒット箇所だけを書き換えるため。
 * @param input 対象のバイト列
 * @param matcher バイト列照合器
 * @returns 置換後のバイト列とヒット件数
 */
function replaceBytes(input: Buffer, matcher: BytesMatcher): { bytes: Buffer; hits: number } {
  const parts: Buffer[] = [];
  let from = 0;
  let hits = 0;
  for (let index = input.indexOf(matcher.pattern, from); index !== -1; index = input.indexOf(matcher.pattern, from)) {
    parts.push(input.subarray(from, index), matcher.replacement);
    from = index + matcher.pattern.length;
    hits++;
  }
  if (hits === 0) return { bytes: input, hits };
  parts.push(input.subarray(from));
  return { bytes: Buffer.concat(parts), hits };
}

/**
 * 1. 処理名: UTF-8 デコード試行
 * 2. 処理概要: バイト列を BOM を保持したまま UTF-8 として厳密にデコードする。不正な場合は null。
 * 3. 実装理由: UTF-8 として妥当な対象のみ文字列（`u` フラグ）で照合し、不正な対象は latin1 で扱うため。
 * @param input 対象のバイト列
 * @returns デコード結果または null
 */
function tryDecodeUtf8(input: Buffer): string | null {
  try {
    return UTF8_DECODER.decode(input);
  } catch {
    return null;
  }
}

/**
 * 1. 処理名: 正規表現による置換
 * 2. 処理概要: UTF-8 なら文字列で、そうでなければ latin1 でバイト透過に照合・置換する。
 * 3. 実装理由: 非UTF-8 のファイルでもヒット箇所以外のバイト列を変えずに置換するため（docs/domain.md 3.1.1）。
 * @param input 対象のバイト列
 * @param matcher 正規表現照合器
 * @returns 置換後のバイト列、ヒット件数、非UTF-8 として処理したか
 */
function replaceRegex(input: Buffer, matcher: RegexMatcher): { bytes: Buffer; hits: number; nonUtf8: boolean } {
  const text = tryDecodeUtf8(input);
  if (text !== null) {
    const hits = text.match(matcher.unicode)?.length ?? 0;
    return {
      bytes: hits === 0 ? input : Buffer.from(text.replace(matcher.unicode, matcher.replacement), 'utf8'),
      hits,
      nonUtf8: false,
    };
  }
  if (matcher.latin1 === null) return { bytes: input, hits: 0, nonUtf8: true };
  const latin1 = input.toString('latin1');
  const hits = latin1.match(matcher.latin1)?.length ?? 0;
  if (hits === 0) return { bytes: input, hits, nonUtf8: true };
  const replacement = Buffer.from(matcher.replacement, 'utf8').toString('latin1');
  return { bytes: Buffer.from(latin1.replace(matcher.latin1, replacement), 'latin1'), hits, nonUtf8: true };
}

/**
 * 1. 処理名: 置換ルールの適用
 * 2. 処理概要: コンパイル済みルールを登録順に逐次適用し、置換結果とルールごとのヒット件数を返す。
 * 3. 実装理由: 本文・パス・メッセージ・人名メールのいずれもバイト列を基準に同じ規則で置換するため（docs/domain.md 3.1.1）。
 * @param input 対象のバイト列
 * @param rules 適用するルール（rulesForTarget で選択済み）
 * @returns 置換結果
 */
export function applyReplaceRules(input: Buffer, rules: readonly CompiledReplaceRule[]): ReplaceResult {
  let bytes = input;
  let nonUtf8Regex = false;
  const hits: Record<string, number> = {};
  for (const rule of rules) {
    if (rule.matcher.kind === 'bytes') {
      const result = replaceBytes(bytes, rule.matcher);
      bytes = result.bytes;
      hits[rule.id] = result.hits;
    } else {
      const result = replaceRegex(bytes, rule.matcher);
      bytes = result.bytes;
      hits[rule.id] = result.hits;
      nonUtf8Regex ||= result.nonUtf8;
    }
  }
  return { bytes, changed: bytes !== input && !bytes.equals(input), hits, nonUtf8Regex };
}
