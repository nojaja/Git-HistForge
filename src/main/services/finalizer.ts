import type { CommitMapRecord, CompletionSummary, RefMapEntry, RewriteRecipe, Sha, TagSnapshot } from '@shared/types';
import type { HashLookupResult } from '../domain/commit-rewrite';
import { findFirstChangedCommits, summarizeCompletion } from '../domain/completion-summary';
import { ShaPrefixIndex } from '../domain/hash-reference';
import { type CompiledReplaceRule, compileReplaceRules, rulesForTarget } from '../domain/replace';
import { parseTag, rewriteTagObject } from '../domain/tag-rewrite';
import type { WorkspaceLayout } from '../domain/workspace-layout';
import { CatFileBatch } from '../infra/cat-file-batch';
import type { ExecutionLogger } from '../infra/execution-logger';
import type { GitCli } from '../infra/git-cli';
import { readJsonl } from '../infra/jsonl-file';
import { readDag, readRefsSnapshot } from '../infra/mirror-repo';
import { ObjectWriter } from '../infra/object-writer';
import { HIDDEN_REF_PREFIX, OutputRepo } from '../infra/output-repo';

const HEADS = 'refs/heads/';
const TAGS = 'refs/tags/';

/** 最終化の入力。 */
export interface FinalizeInput {
  git: GitCli;
  layout: WorkspaceLayout;
  logger: ExecutionLogger;
  recipe: RewriteRecipe;
  defaultBranch: string | null;
  cleanMode: 'fd' | 'fdx';
  integrationRefs?: RefMapEntry[];
}

/** タグ再作成の設定。 */
interface TagContext {
  logger: ExecutionLogger;
  reader: CatFileBatch;
  writer: ObjectWriter;
  messageRules: readonly CompiledReplaceRule[];
  personRules: readonly CompiledReplaceRule[];
  lookupHash: ((token: string) => HashLookupResult) | null;
}

/**
 * 1. 処理名: 旧ハッシュ解決関数の作成
 * 2. 処理概要: 確定記録から、短縮ハッシュを新しいコミット SHA へ解決する関数を作る。
 * 3. 実装理由: 注釈付きタグのメッセージ中の旧ハッシュもコミットメッセージと同じ規則で書き換えるため（docs/domain.md 2.2.2）。
 * @param records 確定記録
 * @returns 解決関数
 */
function createHashLookup(records: readonly CommitMapRecord[]): (token: string) => HashLookupResult {
  const byOrig = new Map(records.map((record) => [record.origSha, record]));
  const index = new ShaPrefixIndex(byOrig.keys());
  return (token) => {
    const resolution = index.resolve(token);
    if (resolution.kind !== 'unique') return { kind: 'unresolved', reason: resolution.kind };
    const record = byOrig.get(resolution.sha) as CommitMapRecord;
    if (record.outcome === 'dropped_empty' || record.newSha === null) return { kind: 'unresolved', reason: 'dropped' };
    return { kind: 'resolved', sha: record.newSha };
  };
}

/**
 * 1. 処理名: 注釈付きタグの再作成
 * 2. 処理概要: 元のタグオブジェクトをソースミラーから読み、指す先（タグを指すタグは内側を先に再作成）を
 *    新しい ID へ替えて書き込む。
 * 3. 実装理由: タグの連鎖構造を保ったまま新しいコミットを指すタグを作るため（docs/domain.md 2.4）。
 * @param context タグ再作成の設定
 * @param tagSha 元のタグオブジェクト
 * @param commit 最終的に指す新しいコミット
 * @returns 新しいタグオブジェクトの ID
 */
async function recreateTag(context: TagContext, tagSha: Sha, commit: Sha): Promise<Sha> {
  const object = await context.reader.read(tagSha);
  if (object?.type !== 'tag') throw new Error(`タグオブジェクトを読み出せません: ${tagSha}`);
  const parsed = parseTag(object.content);
  const target = parsed.type === 'tag' ? await recreateTag(context, parsed.object, commit) : commit;
  const rewritten = rewriteTagObject(object.content, {
    target,
    messageRules: context.messageRules,
    personRules: context.personRules,
    lookupHash: context.lookupHash,
  });
  if (rewritten.unresolved.length > 0) {
    await context.logger.append({
      kind: 'app',
      level: 'warn',
      message: `タグメッセージ中の旧ハッシュを解決できません: ${tagSha}`,
      data: rewritten.unresolved,
    });
  }
  return context.writer.writeNow('tag', rewritten.content);
}

/**
 * 1. 処理名: 最終化
 * 2. 処理概要: ブランチ・タグを新しい履歴へ付け替え、デフォルトブランチをチェックアウトし、隠し参照を削除して
 *    旧オブジェクトを除去する。最初に変更されたコミットの消失とリモート未設定を確認して完了サマリを返す。
 *    すべての手順は再実行しても同じ結果になる（元のタグはソースミラーから読む）。
 * 3. 実装理由: 最終化の手順と冪等性（docs/specs/replay-and-intervention.md 第4節）を実装するため。
 * @param input 最終化の入力
 * @returns 完了サマリ
 */
export async function finalizeOutput(input: FinalizeInput): Promise<CompletionSummary> {
  const { git, layout, recipe } = input;
  const repo = new OutputRepo(git, layout.outputRepo);
  const { records } = await readJsonl<CommitMapRecord>(layout.commitMap);
  const byOrig = new Map(records.map((record) => [record.origSha, record]));
  const [dag, refs] = await Promise.all([
    readDag(git, layout.sourceMirror),
    readRefsSnapshot(git, layout.sourceMirror),
  ]);
  const newShaOf = (sha: Sha): Sha | null => byOrig.get(sha)?.newSha ?? null;
  const branchMap = new Map<string, RefMapEntry>(
    recipe.selectedBranches.map((branch) => {
      const from = refs.heads[branch] as Sha;
      const ref = `${HEADS}${branch}`;
      return [ref, { ref, from, to: newShaOf(from) }];
    }),
  );
  for (const entry of input.integrationRefs ?? []) {
    branchMap.set(entry.ref, { ...entry, from: branchMap.get(entry.ref)?.from ?? entry.from });
  }
  const branches = [...branchMap.values()];
  const tags = refs.tags.filter((tag) => tag.targetType === 'commit' && byOrig.has(tag.targetSha));
  const refMap = [
    ...branches,
    ...tags.map((tag) => ({ ref: `${TAGS}${tag.name}`, from: tag.targetSha, to: newShaOf(tag.targetSha) })),
  ];
  const tagUpdates = await prepareTags(input, tags, newShaOf, records);
  const updates = new Map(tagUpdates);
  for (const entry of branches) if (entry.to !== null) updates.set(entry.ref, entry.to);
  await repo.updateRefs(updates);
  await checkoutDefault(repo, input, branches);
  await repo.deleteRefs(HIDDEN_REF_PREFIX);
  await repo.unsetConfig('gc.auto');
  await repo.purgeUnreachable();
  const firstChangedCommits = findFirstChangedCommits(records, (sha) => dag.get(sha)?.parents ?? []);
  const remaining: Sha[] = [];
  for (const sha of firstChangedCommits) if (await repo.objectExists(sha)) remaining.push(sha);
  if ((await repo.remotes()).length > 0) throw new Error('出力リポジトリにリモートが設定されています');
  return summarizeCompletion(records, {
    refMap,
    tagsRetargeted: tagUpdates.length,
    firstChangedCommits,
    purgeVerified: remaining.length === 0,
    remoteVerifiedEmpty: true,
  });
}

/**
 * 1. 処理名: タグの付け替え準備
 * 2. 処理概要: 軽量タグは参照先を求め、注釈付きタグはオブジェクトを再作成する。
 *    指す先がドロップで消えたタグは更新対象から除く。
 * 3. 実装理由: タグの付け替え規則（docs/domain.md 2.4）を保ち、ブランチと同じ一括更新に渡すため。
 * @param input 最終化の入力
 * @param tags 対象タグ
 * @param newShaOf 元コミット → 新しいコミット
 * @param records 確定記録
 * @returns タグ参照名と更新先オブジェクト ID の組
 */
async function prepareTags(
  input: FinalizeInput,
  tags: readonly TagSnapshot[],
  newShaOf: (sha: Sha) => Sha | null,
  records: readonly CommitMapRecord[],
): Promise<Array<[string, Sha]>> {
  const compiled = compileReplaceRules(input.recipe.replaceRules).compiled;
  const context: TagContext = {
    logger: input.logger,
    reader: CatFileBatch.start(input.git, input.layout.sourceMirror),
    writer: new ObjectWriter(input.git, input.layout.outputRepo, input.layout.objectTempDir),
    messageRules: input.recipe.applyMessageRulesToTagMessage ? rulesForTarget(compiled, 'commitMessage') : [],
    personRules: rulesForTarget(compiled, 'authorCommitter'),
    lookupHash: input.recipe.rewriteCommitHashesInMessages ? createHashLookup(records) : null,
  };
  const updates: Array<[string, Sha]> = [];
  try {
    for (const tag of tags) {
      const commit = newShaOf(tag.targetSha);
      if (commit === null) continue;
      const target = tag.tagObjectSha === null ? commit : await recreateTag(context, tag.tagObjectSha, commit);
      updates.push([`${TAGS}${tag.name}`, target]);
    }
  } finally {
    await context.writer.close();
    await context.reader.close();
  }
  return updates;
}

/**
 * 1. 処理名: デフォルトブランチのチェックアウト
 * 2. 処理概要: 元のデフォルトブランチ（作成されなかった場合は作成された最初のブランチ）をチェックアウトし、
 *    作業ツリーを清掃する。作成されたブランチがなければ何もしない。
 * 3. 実装理由: 最終化後の出力リポジトリを、元の HEAD 相当のブランチを展開したクリーンな状態にするため。
 * @param repo 出力リポジトリ
 * @param input 最終化の入力
 * @param branches ブランチの付け替え結果
 */
async function checkoutDefault(
  repo: OutputRepo,
  input: FinalizeInput,
  branches: readonly RefMapEntry[],
): Promise<void> {
  const created = branches.filter((entry) => entry.to !== null).map((entry) => entry.ref.slice(HEADS.length));
  const branch = created.find((name) => name === input.defaultBranch) ?? created[0];
  if (branch === undefined) return;
  await repo.checkoutBranch(branch);
  await repo.clean(input.cleanMode);
}
