import { basename, dirname, join } from 'node:path';
import type { HistoryRow, RewriteRecipe } from '@shared/types';
import type { IntegrationPreview } from '@shared/types/history';
import type { IntegratedCommit } from '@shared/types/integration';
import { type ParsedCommit, parseCommit } from '../domain/commit-object';
import { buildCommitObject } from '../domain/commit-rewrite';
import { type GitObject, hashGitObject } from '../domain/git-object';
import { layoutGraph } from '../domain/graph-layout';
import { type ManualMerge, planReplay, type ReplayPlan } from '../domain/replay-planner';
import { workspaceLayout } from '../domain/workspace-layout';
import { CatFileBatch } from './cat-file-batch';
import type { GitCli } from './git-cli';
import { ObjectWriter } from './object-writer';
import { HIDDEN_REF_PREFIX, initOutputRepository, OutputRepo, OutputRepoMerger } from './output-repo';

const HEADS = 'refs/heads/';
const OID = /^[0-9a-f]{40}$/i;
const SOURCE_REF = 'refs/histforge/source';
const BASE_REF = 'refs/histforge/base';
const RESULT_REF = 'refs/histforge/result';
const WRITE_BATCH_SIZE = 256;
const ORDERED_COMMITS = ['rev-list', '--topo-order', '--reverse'] as const;

/** 統合に使用するミラー・作業領域・確定済みの参照。 */
interface Preparation {
  primary: string;
  source: string;
  stage: string;
  base: string;
  start: string;
  tip: string;
  continueThrough?: string;
  fullBranches?: Record<string, string>;
  branch: string;
  signal?: AbortSignal;
  addedRules?: { recipe: RewriteRecipe; retained: boolean };
}

/** 統合結果と、B に適用した編集レシピの結果。 */
export interface PreparedIntegration extends IntegrationPreview {
  addedPlan?: ReplayPlan;
}

/** コミット書き換えに使う共通の入出力。 */
interface RewriteContext {
  reader: CatFileBatch;
  writer: ObjectWriter;
  merger: OutputRepoMerger;
  signal?: AbortSignal;
}

/** 親の変更を子へ引き継ぐための情報。 */
interface RewrittenCommit {
  commit: IntegratedCommit;
  originalTree: string;
  tree: string;
}

/**
 * 1. 処理名: コミットIDの検査
 * 2. 処理概要: 指定値を完全なSHA-1コミットIDに解決する。
 * 3. 実装理由: Git引数と履歴の境界を厳密に指定するため。
 * @param git Git CLI
 * @param cwd 読み取り先
 * @param value 指定コミット
 * @returns 確定したID
 */
async function resolveCommit(git: GitCli, cwd: string, value: string): Promise<string> {
  if (!OID.test(value)) throw new Error('40桁のコミットIDを指定してください');
  const resolved = (
    await git.runText(['rev-parse', '--verify', '--end-of-options', `${value}^{commit}`], { cwd })
  ).trim();
  if (resolved !== value.toLowerCase()) throw new Error('タグIDではなくコミットIDを指定してください');
  return resolved;
}

/**
 * 1. 処理名: オブジェクト取得
 * 2. 処理概要: 作業先の専用参照にコミットを取得する。
 * 3. 実装理由: ミラーに書き込まずリモートも設定しないため。
 * @param git Git CLI
 * @param cwd 書き込み先
 * @param source 読み取り先
 * @param refspec 読み取り参照と書き込み参照
 * @param signal 処理の中止
 */
async function fetchRef(
  git: GitCli,
  cwd: string,
  source: string,
  refspec: string,
  signal?: AbortSignal,
): Promise<void> {
  await git.run(
    ['fetch', '--no-tags', '--no-write-fetch-head', '--', source, refspec],
    signal ? { cwd, signal } : { cwd },
  );
}

/**
 * 1. 処理名: 移行範囲の正順取得
 * 2. 処理概要: 起点を先頭にし、後続を親から子の順に並べる。
 * 3. 実装理由: 親IDを子の書き込み前に確定するため。
 * @param git Git CLI
 * @param cwd 作業領域
 * @param start 開始コミット
 * @param tip 先端コミット
 * @param descendantsOnly 開始コミットの子孫に限定する
 * @returns 移行コミットのID
 */
async function integrationOrder(
  git: GitCli,
  cwd: string,
  start: string,
  tip: string,
  descendantsOnly = false,
): Promise<string[]> {
  const ancestry = await git.run(['merge-base', '--is-ancestor', start, tip], { cwd, okExitCodes: [0, 1] });
  if (ancestry.exitCode !== 0) throw new Error('開始コミットは先端の祖先または先端自身を指定してください');
  const ancestryPath = descendantsOnly ? ['--ancestry-path'] : [];
  const subsequent = await git.runText([...ORDERED_COMMITS, ...ancestryPath, tip, `^${start}`], {
    cwd,
  });
  return subsequent.trim().split('\n').filter(Boolean);
}

/**
 * 1. 処理名: 親IDの対応付け
 * 2. 処理概要: 処理済みの移行コミットを親として解決する。
 * 3. 実装理由: 範囲をまたぐ分岐を暗黙に除外しないため。
 * @param mapped 対応済みのコミット
 * @param sha 対応対象コミットのID
 * @param parents 元の親
 * @returns 新しい親
 */
function mappedParents(mapped: ReadonlyMap<string, string>, sha: string, parents: string[]): string[] {
  if (parents.length === 0) throw new Error(`移行範囲外のルートコミットがあります (${sha})`);
  return parents.map((parent) => {
    const to = mapped.get(parent);
    if (to === undefined) throw new Error(`移行範囲外の親があります (${sha} → ${parent})`);
    return to;
  });
}

/**
 * 1. 処理名: 接続後のコミット生成
 * 2. 処理概要: 各コミットを元のツリーと新しい親で組み立てる。
 * 3. 実装理由: パッチ適用なしで断面とマージ順をそのまま移行するため。
 * @param context 書き換えの入出力
 * @param base 分岐元
 * @param order 移行コミット順
 * @param full 全履歴を取り込む
 * @returns コミットの対応
 */
async function rewriteRange(
  context: RewriteContext,
  base: string,
  order: string[],
  full = false,
): Promise<RewrittenCommit[]> {
  const mapped = new Map<string, string>();
  const commits: RewrittenCommit[] = [];
  for (const from of order) {
    const parsed = await readIntegrationCommit(context, from);
    const boundary = full ? parsed.parents.length === 0 : commits.length === 0;
    const parents = boundary ? [base] : mappedParents(mapped, from, parsed.parents);
    const rewritten = enqueueCommit(context.writer, from, parsed, parsed.tree, parents);
    mapped.set(from, rewritten.commit.to);
    commits.push(rewritten);
    if (commits.length % WRITE_BATCH_SIZE === 0) await context.writer.flush();
  }
  return commits;
}

/**
 * 1. 処理名: 統合対象のコミット取得
 * 2. 処理概要: コミットのツリー、親、メタデータを取り出す。
 * 3. 実装理由: 統合範囲と挿入後の再適用で同じ読み取り処理を使うため。
 * @param context 書き換えの入出力
 * @param sha コミットID
 * @returns 元のコミット
 */
async function readIntegrationCommit(context: RewriteContext, sha: string): Promise<ParsedCommit> {
  context.signal?.throwIfAborted();
  const object = await context.reader.read(sha);
  if (object?.type !== 'commit') throw new Error(`コミットを読み込めません (${sha})`);
  return parseCommit(object.content);
}

/**
 * 1. 処理名: 統合コミットの書き込み予約
 * 2. 処理概要: 新しい親とツリーを反映した生コミットを書き込み器へ渡す。
 * 3. 実装理由: メタデータと履歴の対応を全工程で保持するため。
 * @param writer 書き込み器
 * @param from 元コミットID
 * @param parsed 元コミット
 * @param tree 新しいツリー
 * @param parents 新しい親
 * @returns 元と新のコミットの対応
 */
function enqueueCommit(
  writer: ObjectWriter,
  from: string,
  parsed: ParsedCommit,
  tree: string,
  parents: string[],
): RewrittenCommit {
  parsed.headers = parsed.headers.filter((header) => !header.subarray(0, 9).equals(Buffer.from('mergetag ')));
  const content = buildCommitObject(parsed, { tree, parents, metadata: parsed });
  const to = hashGitObject('commit', content);
  writer.add('commit', to, content);
  const authorTime = Number.parseInt(parsed.author.date, 10);
  return {
    originalTree: parsed.tree,
    tree,
    commit: {
      from,
      to,
      parents,
      subject: parsed.message.toString().split('\n', 1)[0] ?? '',
      authorName: parsed.author.name,
      authorTime: Number.isFinite(authorTime) ? authorTime : null,
    },
  };
}

/**
 * 1. 処理名: A の後続コミットの再適用
 * 2. 処理概要: 書き換えた親ごとの差分を元の子のツリーへ順に合成する。
 * 3. 実装理由: A の変更を保持しながら B の影響を後続へ伝えるため。
 * @param context 書き換えの入出力
 * @param base 挿入位置
 * @param last 取り込んだ履歴の末尾
 * @param order A の後続コミット
 * @returns 再適用されたコミット
 */
async function rewriteContinuation(
  context: RewriteContext,
  base: string,
  last: RewrittenCommit,
  order: string[],
): Promise<RewrittenCommit[]> {
  const originalBase = await readIntegrationCommit(context, base);
  const mapped = new Map([[base, { ...last, originalTree: originalBase.tree }]]);
  const commits: RewrittenCommit[] = [];
  for (const sha of order) {
    const parsed = await readIntegrationCommit(context, sha);
    const merges = parsed.parents.flatMap((parent) => {
      const change = mapped.get(parent);
      return change && change.originalTree !== change.tree ? [{ base: change.originalTree, theirs: change.tree }] : [];
    });
    const tree = await continueTree(context, sha, parsed.tree, merges);
    const parents = parsed.parents.map((parent) => mapped.get(parent)?.commit.to ?? parent);
    const rewritten = enqueueCommit(context.writer, sha, parsed, tree, parents);
    commits.push(rewritten);
    mapped.set(sha, rewritten);
    if (commits.length % WRITE_BATCH_SIZE === 0) await context.writer.flush();
  }
  return commits;
}

/**
 * 1. 処理名: 後続コミットのツリー合成
 * 2. 処理概要: 書き換えた親の差分を利用して子のツリーを構築する。
 * 3. 実装理由: 両方で変更されたファイルを暗黙に上書きしないため。
 * @param context 書き換えの入出力
 * @param sha A の後続コミット
 * @param original 元の子のツリー
 * @param merges 各親から引き継ぐ差分
 * @returns 再構築後のツリー
 */
async function continueTree(
  context: RewriteContext,
  sha: string,
  original: string,
  merges: ManualMerge[],
): Promise<string> {
  if (merges.length === 0) return original;
  const result = await context.merger.merge(original, merges);
  if (result.kind === 'conflict') throw new Error(`A の後続コミット ${sha} で競合しました: ${result.files.join('、')}`);
  return result.tree;
}

/**
 * 1. 処理名: 統合履歴の構築
 * 2. 処理概要: 取り込む履歴をつなぎ、必要に応じて土台側の後続を再適用する。
 * 3. 実装理由: ドライランと出力で同じコミットオブジェクトを生成するため。
 * @param git Git CLI
 * @param input 統合範囲と作業領域
 * @param base 確定した接続位置
 * @param order 取り込む範囲
 * @param continuation 再適用する後続
 * @returns 生成したコミット
 */
async function rewriteHistory(
  git: GitCli,
  input: Preparation,
  base: string,
  order: string[],
  continuation: string[],
): Promise<IntegratedCommit[]> {
  const { stage, signal } = input;
  const reader = CatFileBatch.start(git, stage, signal);
  const writer = new ObjectWriter(git, stage, join(stage, 'histforge-tmp'));
  const merger = new OutputRepoMerger(new OutputRepo(git, stage), () => writer.flush());
  const context = { reader, writer, merger, ...(signal ? { signal } : {}) };
  try {
    const attached = await rewriteRange(context, base, order, input.fullBranches !== undefined);
    const last = attached.at(-1) as RewrittenCommit;
    const tail = continuation.length ? await rewriteContinuation(context, base, last, continuation) : [];
    await writer.flush();
    return [...attached, ...tail].map(({ commit }) => commit);
  } finally {
    await Promise.all([reader.close(), writer.close()]);
  }
}

/**
 * 1. 処理名: 接続点のファイル一覧
 * 2. 処理概要: パスの追加・削除・変更を取り出す。
 * 3. 実装理由: 起点の断面による差分を計画時に確認できるようにするため。
 * @param git Git CLI
 * @param cwd 作業領域
 * @param base 分岐元
 * @param start 作り直した起点
 * @returns ファイル差分
 */
async function boundaryChanges(
  git: GitCli,
  cwd: string,
  base: string,
  start: string,
): Promise<IntegrationPreview['changes']> {
  const raw = await git.runText(['diff', '--name-status', '--no-renames', '-z', base, start, '--'], { cwd });
  const fields = raw.split('\0').slice(0, -1);
  return fields.flatMap((status, index) => (index % 2 === 0 ? [{ status, path: fields[index + 1] as string }] : []));
}

/**
 * 1. 処理名: 統合予測グラフの生成
 * 2. 処理概要: 生成コミットと分岐元を既存のグラフレイアウトで並べる。
 * 3. 実装理由: ドライランで接続と内部の分岐・マージを確認できるようにするため。
 * @param commits 移行したコミット
 * @param base 主編集元の分岐元
 * @param branch 出力ブランチ名
 * @returns 履歴グラフの描画情報
 */
function integrationGraph(commits: IntegratedCommit[], base: string, branch: string): IntegrationPreview['graph'] {
  const newestFirst = [...commits].reverse();
  newestFirst.push({ from: base, to: base, parents: [], subject: 'この直後につなぐ' });
  const layout = layoutGraph(
    newestFirst.map((commit, index) => ({
      sha: commit.to,
      parents: commit.parents,
      hasRefs: index === 0,
    })),
  );
  const rows: HistoryRow[] = newestFirst.map((commit, index) => ({
    index,
    sha: commit.to,
    origSha: commit.from,
    placeholder: null,
    subject: commit.subject,
    authorName: commit.authorName ?? '',
    authorTime: commit.authorTime ?? null,
    refs: index === 0 ? [`${HEADS}${branch}`] : [],
    layout: layout.rows[index] as HistoryRow['layout'],
    badges: commit.from === commit.to ? [] : ['parents'],
    counterpart: null,
  }));
  return { rows, laneCount: layout.laneCount };
}

/**
 * 1. 処理名: 統合計画の準備
 * 2. 処理概要: ミラーから別領域へ取得し、統合ブランチと接続差分を構築する。
 * 3. 実装理由: 出力前に確定する履歴を検査し、同じ履歴を再現できるようにするため。
 * @param git Git CLI
 * @param input 統合範囲と作業領域
 * @returns 予測履歴
 */
export async function prepareHistoryIntegration(git: GitCli, input: Preparation): Promise<PreparedIntegration> {
  const { primary, source, stage, branch, signal } = input;
  signal?.throwIfAborted();
  await git.run(['check-ref-format', `${HEADS}${branch}`], { cwd: stage });
  await git.run(['check-ref-format', '--branch', branch], { cwd: stage });
  const [base, start, tip, continuedTip] = await Promise.all([
    resolveCommit(git, primary, input.base),
    input.fullBranches ? null : resolveCommit(git, source, input.start),
    resolveCommit(git, source, input.tip),
    input.continueThrough ? resolveCommit(git, primary, input.continueThrough) : null,
  ]);
  await git.run(['init', '--bare', '--object-format=sha1', '-q'], { cwd: stage });
  await fetchRef(git, stage, primary, `${continuedTip ?? base}:${BASE_REF}`, signal);
  const order = await incomingOrder(git, input, start, tip);
  const continuation = continuedTip ? await integrationOrder(git, stage, base, continuedTip, true) : [];
  const rewritten = await applyAddedRules(git, input, base, order);
  const commits = await rewriteHistory(git, input, rewritten.base, rewritten.order, continuation);
  const first = commits[0] as IntegratedCommit;
  const branches = integrationBranches(input, commits);
  await new OutputRepo(git, stage).updateRefs(
    new Map(Object.entries(branches).map(([name, id]) => [`${HEADS}${name}`, id])),
  );
  return {
    commits,
    branches,
    base: rewritten.base,
    changes: await boundaryChanges(git, stage, rewritten.base, first.to),
    graph: integrationGraph(commits, rewritten.base, branch),
    ...(rewritten.plan ? { addedPlan: rewritten.plan } : {}),
  };
}

/**
 * 1. 処理名: B の必要範囲を変換
 * 2. 処理概要: 通常の編集レシピを B に適用してから、接続に使う ID を確定する。
 * 3. 実装理由: A への再適用を避けながら、B の保持履歴と移行範囲にも同じ規則を使うため。
 * @param git Git CLI
 * @param input 統合の準備情報
 * @param base 元の接続点
 * @param order 取り込むコミットの順序
 * @returns 編集済みの境界と順序、適用したレシピの結果
 */
async function applyAddedRules(
  git: GitCli,
  input: Preparation,
  base: string,
  order: string[],
): Promise<{ base: string; order: string[]; plan?: ReplayPlan }> {
  const { stage, signal, addedRules } = input;
  if (!addedRules) return { base, order };
  const { retained, recipe } = addedRules;
  const addedOrder = retained
    ? (
        await git.runText([...ORDERED_COMMITS, base], {
          cwd: stage,
          ...(signal ? { signal } : {}),
        })
      )
        .trim()
        .split(/\s+/)
    : order;
  const writer = new ObjectWriter(git, stage, join(stage, 'rule-tmp'));
  const reader = CatFileBatch.start(git, stage, signal);
  try {
    const plan = await planReplay({
      reader,
      order: addedOrder,
      recipe: {
        ...recipe,
        squashes: [],
        commitEdits: {},
        emptyCommitPolicy: 'keep',
        rewriteCommitHashesInMessages: retained && recipe.rewriteCommitHashesInMessages,
      },
      squashGroups: [],
      ...(retained ? {} : { boundaryRoot: order[0] as string }),
      sink: writer,
      onStep: () => {
        signal?.throwIfAborted();
        return Promise.resolve();
      },
    });
    const issue = plan.warnings.find(({ severity, code }) => severity === 'error' || code === 'PATH_COLLISION');
    if (issue) {
      throw new Error(
        `追加編集元の編集ルールを適用できません (${[issue.code, issue.commit, issue.path].filter(Boolean).join(', ')})`,
      );
    }
    await writer.flush();
    const mapped = (sha: string): string => plan.byOrig.get(sha)?.newSha ?? sha;
    return { base: retained ? mapped(base) : base, order: retained ? order : order.map(mapped), plan };
  } finally {
    await Promise.all([reader.close(), writer.close()]);
  }
}

/**
 * 1. 処理名: 統合予測のオブジェクト保存
 * 2. 処理概要: 統合後の履歴から参照される新規オブジェクトを予測キャッシュへ読み込む。
 * 3. 実装理由: 作業領域の破棄後も、統合後の詳細と差分を確認できるようにするため。
 * @param git Git CLI
 * @param repo 準備済みの統合リポジトリ
 * @param objects ドライランのオブジェクトキャッシュ
 * @param signal 中止要求
 */
export async function recordIntegrationObjects(
  git: GitCli,
  repo: string,
  objects: Map<string, GitObject>,
  signal?: AbortSignal,
): Promise<void> {
  const revisions = await git.runText(
    ['rev-list', '--objects', '--no-object-names', '--branches', '--not', `--glob=${HIDDEN_REF_PREFIX}*`],
    { cwd: repo, ...(signal ? { signal } : {}) },
  );
  const reader = CatFileBatch.start(git, repo, signal);
  try {
    for (const sha of revisions.trim().split(/\s+/).filter(Boolean)) {
      if (objects.has(sha)) continue;
      const object = await reader.read(sha);
      if (!object) throw new Error(`統合後のオブジェクトを読めません: ${sha}`);
      objects.set(sha, object);
    }
  } finally {
    await reader.close();
  }
}

/**
 * 1. 処理名: 取り込み範囲の読み込み
 * 2. 処理概要: 選択範囲または A の全選択ブランチを取得する。
 * 3. 実装理由: A 全体の取り込みで共通の祖先を一度だけ処理するため。
 * @param git Git CLI
 * @param input 作業領域
 * @param start 取り込み開始。全履歴の場合は null
 * @param tip 単独ブランチの先端
 * @returns 親から子の順のコミット
 */
async function incomingOrder(git: GitCli, input: Preparation, start: string | null, tip: string): Promise<string[]> {
  const { stage, source, signal, fullBranches } = input;
  if (start !== null) {
    await fetchRef(git, stage, source, `${tip}:${SOURCE_REF}`, signal);
    return [start, ...(await integrationOrder(git, stage, start, tip))];
  }
  const tips = [...new Set(Object.values(fullBranches ?? {}))];
  for (const [index, sha] of tips.entries())
    await fetchRef(git, stage, source, `${sha}:${SOURCE_REF}/${index}`, signal);
  const history = await git.runText([...ORDERED_COMMITS, ...tips], { cwd: stage });
  return history.trim().split('\n').filter(Boolean);
}

/**
 * 1. 処理名: 統合ブランチの整理
 * 2. 処理概要: 各ブランチの先端を対応する生成コミットに置き換える。
 * 3. 実装理由: A 全体の取り込み時に分岐した先端を保持するため。
 * @param input ブランチ指定
 * @param commits 生成したコミット
 * @returns ブランチ名と先端
 */
function integrationBranches(input: Preparation, commits: IntegratedCommit[]): Record<string, string> {
  if (!input.fullBranches) return { [input.branch]: (commits.at(-1) as IntegratedCommit).to };
  const mapped = new Map(commits.map(({ from, to }) => [from, to]));
  return Object.fromEntries(Object.entries(input.fullBranches).map(([name, sha]) => [name, mapped.get(sha) as string]));
}

/**
 * 1. 処理名: 統合ブランチの出力
 * 2. 処理概要: 新しい出力へ統合ブランチだけを取得して検証する。
 * 3. 実装理由: 作業用の参照と範囲外のオブジェクトを持ち出さないため。
 * @param git Git CLI
 * @param stage 準備済みリポジトリ
 * @param target 新規出力先
 * @param branch 統合ブランチ
 * @param signal 出力の中止
 * @param branches 検証する出力ブランチ
 */
export async function publishHistoryIntegration(
  git: GitCli,
  stage: string,
  target: string,
  branch: string,
  signal?: AbortSignal,
  branches?: Record<string, string>,
): Promise<void> {
  signal?.throwIfAborted();
  const layout = workspaceLayout(dirname(target), basename(target));
  await initOutputRepository(git, layout, branch);
  const ref = `${HEADS}${branch}`;
  const all = Object.keys(branches ?? {}).length > 1;
  await fetchRef(git, target, stage, all ? `${HEADS}*:refs/histforge/result/*` : `${ref}:${RESULT_REF}`, signal);
  const repo = new OutputRepo(git, target);
  if (all && branches) {
    await repo.updateRefs(new Map(Object.entries(branches).map(([name, sha]) => [`${HEADS}${name}`, sha])));
  } else {
    const tip = (await git.runText(['rev-parse', RESULT_REF], { cwd: target })).trim();
    await repo.updateRefs(new Map([[ref, tip]]));
  }
  await repo.checkoutBranch(branch);
  await repo.deleteRefs(HIDDEN_REF_PREFIX);
  await repo.unsetConfig('gc.auto');
  await repo.purgeUnreachable();
  await git.run(['fsck', '--full'], { cwd: target });
  if ((await repo.remotes()).length > 0) throw new Error('統合出力にリモートが設定されています');
}

/**
 * 1. 処理名: リプレイ出力への統合コミット取得
 * 2. 処理概要: 検証済みの統合ブランチを作業用参照へ取り込む。
 * 3. 実装理由: 通常ブランチと同時に最終化するため。
 * @param git Git CLI
 * @param stage 準備済みリポジトリ
 * @param output 出力リポジトリ
 * @param branch 統合ブランチ
 * @param signal 中断シグナル
 * @returns 取り込みの完了
 */
export function importIntegrationBranch(
  git: GitCli,
  stage: string,
  output: string,
  branch: string,
  signal?: AbortSignal,
): Promise<void> {
  return fetchRef(git, output, stage, `+${HEADS}${branch}:${HIDDEN_REF_PREFIX}integration/${branch}`, signal);
}
