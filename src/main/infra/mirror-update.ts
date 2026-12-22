import type { Sha } from '@shared/types';
import type { GitCli } from './git-cli';

/** fetch の受け取り先。検査が終わるまでブランチ・タグへ反映しない。 */
const INCOMING = 'refs/histforge-incoming/';
const HEADS = 'refs/heads/';
const TAGS = 'refs/tags/';

/** 取り込みで変わったブランチ・タグ。 */
export interface MirrorUpdateChanges {
  added: string[];
  updated: string[];
  removed: string[];
  tagsChanged: number;
}

/**
 * 1. 処理名: 参照の一覧
 * 2. 処理概要: 指定した名前空間の参照名と指す先を読む。
 * 3. 実装理由: 取り込み前後の参照を比較するため。
 * @param git GitCli
 * @param dir リポジトリ
 * @param prefixes 名前空間
 * @returns 参照名 → オブジェクト
 */
async function listRefs(git: GitCli, dir: string, prefixes: readonly string[]): Promise<Map<string, Sha>> {
  const output = await git.runText(['for-each-ref', '--format=%(objectname) %(refname)', ...prefixes], { cwd: dir });
  return new Map(
    output
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => {
        const index = line.indexOf(' ');
        return [line.slice(index + 1), line.slice(0, index) as Sha];
      }),
  );
}

/**
 * 1. 処理名: 受け取り用参照の削除
 * 2. 処理概要: 前回の失敗などで残った受け取り用の参照を消す。
 * 3. 実装理由: 履歴の読み出しや次回の取り込みに古い参照を混ぜないため。
 * @param git GitCli
 * @param dir ミラー
 */
async function clearIncoming(git: GitCli, dir: string): Promise<void> {
  const refs = await listRefs(git, dir, [INCOMING]);
  if (refs.size === 0) return;
  const input = [...refs.keys()].map((ref) => `delete ${ref}\n`).join('');
  await git.run(['update-ref', '--stdin'], { cwd: dir, input });
}

/**
 * 1. 処理名: 名前空間を外した参照
 * 2. 処理概要: 参照名の接頭辞を取り除いた対応表を作る。
 * 3. 実装理由: 受け取り用とミラーのブランチ・タグを同じ名前で比較するため。
 * @param refs 参照名 → オブジェクト
 * @param prefix 取り除く接頭辞
 * @returns 名前 → オブジェクト
 */
function strip(refs: ReadonlyMap<string, Sha>, prefix: string): Map<string, Sha> {
  return new Map(
    [...refs].filter(([name]) => name.startsWith(prefix)).map(([name, sha]) => [name.slice(prefix.length), sha]),
  );
}

/** 取り込みの指定。 */
export interface MirrorPullOptions {
  /** 停止要求。 */
  signal?: AbortSignal;
  /** ミラーの参照を変える直前に待つ処理。参照が変わらない場合は呼ばない。 */
  beforeApply?: () => Promise<void>;
}

/** 参照の差分。 */
interface RefDiff {
  added: string[];
  updated: string[];
  removed: string[];
  commands: string[];
}

/**
 * 1. 処理名: 参照の差分
 * 2. 処理概要: 取り込んだ参照とミラーの参照を比べ、追加・更新・削除の名前と update-ref の命令を作る。
 * 3. 実装理由: ブランチとタグで同じ比較を行い、ミラーを参照元と同じ状態にするため。
 * @param next 取り込んだ参照（名前 → オブジェクト）
 * @param old ミラーの参照（名前 → オブジェクト）
 * @param prefix 参照名の接頭辞
 * @returns 差分
 */
function diffRefs(next: ReadonlyMap<string, Sha>, old: ReadonlyMap<string, Sha>, prefix: string): RefDiff {
  const diff: RefDiff = { added: [], updated: [], removed: [], commands: [] };
  for (const [name, sha] of next) {
    const before = old.get(name);
    if (before === sha) continue;
    (before === undefined ? diff.added : diff.updated).push(name);
    diff.commands.push(`update ${prefix}${name} ${sha}`);
  }
  for (const name of old.keys()) {
    if (next.has(name)) continue;
    diff.removed.push(name);
    diff.commands.push(`delete ${prefix}${name}`);
  }
  return diff;
}

/**
 * 1. 処理名: ミラーへの更新の取り込み
 * 2. 処理概要: 参照元のブランチ・タグを受け取り用の名前空間へ fetch し、ブランチがあることを確かめてから、
 *    ミラーのブランチ・タグを1つのトランザクションで参照元と同じ状態にする。参照元と同じ場合は参照を変えない。
 * 3. 実装理由: 取り込みや検査に失敗した場合にミラーの参照を変えず、参照元へは読み取りだけを行うため。
 *    参照を変える直前だけ呼び出し側の処理を待ち、ミラーを読む処理を必要なときだけ止められるようにする。
 * @param git GitCli
 * @param mirror 更新するミラー
 * @param remote 参照元（URI またはローカルパス）
 * @param options 停止要求と反映直前の処理
 * @returns 変わったブランチ・タグ
 */
export async function pullIntoMirror(
  git: GitCli,
  mirror: string,
  remote: string,
  options: MirrorPullOptions = {},
): Promise<MirrorUpdateChanges> {
  const { signal, beforeApply } = options;
  await clearIncoming(git, mirror);
  try {
    await git.run(
      [
        'fetch',
        '--quiet',
        '--atomic',
        '--no-tags',
        '--no-write-fetch-head',
        '--',
        remote,
        `+${HEADS}*:${INCOMING}heads/*`,
        `+${TAGS}*:${INCOMING}tags/*`,
      ],
      { cwd: mirror, ...(signal ? { signal } : {}) },
    );
    const [incoming, current] = await Promise.all([
      listRefs(git, mirror, [INCOMING]),
      listRefs(git, mirror, [HEADS, TAGS]),
    ]);
    const heads = strip(incoming, `${INCOMING}heads/`);
    if (heads.size === 0) throw new Error('参照元にブランチがありません');
    const branches = diffRefs(heads, strip(current, HEADS), HEADS);
    const tags = diffRefs(strip(incoming, `${INCOMING}tags/`), strip(current, TAGS), TAGS);
    const { added, updated, removed } = branches;
    const changes = { added, updated, removed, tagsChanged: tags.commands.length };
    const updates = [...branches.commands, ...tags.commands];
    if (updates.length === 0) return changes;
    await beforeApply?.();
    const commands = [...updates, ...[...incoming.keys()].map((ref) => `delete ${ref}`)];
    await git.run(['update-ref', '--stdin'], { cwd: mirror, input: commands.map((line) => `${line}\n`).join('') });
    return changes;
  } finally {
    await clearIncoming(git, mirror).catch(() => undefined);
  }
}

/**
 * 1. 処理名: 追加編集元の参照元
 * 2. 処理概要: 登録時の clone が記録した参照元のパスを読む。
 * 3. 実装理由: 追加編集元の更新で、登録したリポジトリから取り込むため。
 * @param git GitCli
 * @param mirror 追加編集元のミラー
 * @returns 参照元のパス
 */
export async function readMirrorOrigin(git: GitCli, mirror: string): Promise<string> {
  const result = await git.run(['config', '--get', 'remote.origin.url'], { cwd: mirror, okExitCodes: [0, 1] });
  const url = result.stdout.toString('utf8').trim();
  if (result.exitCode !== 0 || url === '') throw new Error('編集元の参照先が記録されていません');
  return url;
}
