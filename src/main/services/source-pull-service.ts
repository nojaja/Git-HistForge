import { randomUUID } from 'node:crypto';
import type { SessionFile } from '@shared/types';
import { type SourcePullResult, type SourcePullTarget, usesAddedBase } from '@shared/types/integration';
import { additionalSourceMirror } from '../domain/workspace-layout';
import type { GitCli } from '../infra/git-cli';
import { type RefsSnapshot, readRefsSnapshot } from '../infra/mirror-repo';
import { type MirrorPullOptions, pullIntoMirror, readMirrorOrigin } from '../infra/mirror-update';
import type { OpenedWorkspace } from './workspace-service';

/**
 * 1. 処理名: 統合計画の取り直し
 * 2. 処理概要: 更新した編集元を使う統合計画の先端を引き直し、新しい計画 ID で未出力に戻す。
 * 3. 実装理由: 更新前の履歴で作った統合の出力を、更新後の計画の出力として再利用しないため。
 * @param session 更新後のセッション
 * @param target 更新した編集元
 * @returns 統合計画を見直したセッション
 */
function refreshIntegration(session: SessionFile, target: SourcePullTarget): SessionFile {
  const plan = session.historyIntegration;
  if (plan === undefined || (target.kind === 'additional' && plan.request.sourceId !== target.id)) return session;
  const { request } = plan;
  const heads = usesAddedBase(request.mode)
    ? session.source.refsSnapshot.heads
    : (session.additionalSources?.find(({ id }) => id === request.sourceId)?.heads ?? {});
  const tip = request.end ?? (Object.hasOwn(heads, request.sourceBranch) ? heads[request.sourceBranch] : plan.tip);
  return {
    ...session,
    historyIntegration: { ...plan, id: randomUUID(), tip: tip ?? plan.tip, published: false },
  };
}

/**
 * 1. 処理名: 取り込んだ参照の反映
 * 2. 処理概要: 主編集元は参照スナップショットと既定ブランチ・選択ブランチを、追加編集元は登録の先端を置き換える。
 * 3. 実装理由: 参照元から消えたブランチを計画に残さないため。選択を外した場合はレシピの版数を進める。
 * @param session 現在のセッション
 * @param target 更新した編集元
 * @param refs 更新後のミラーの参照
 * @returns 参照を反映したセッション
 */
function withPulledRefs(session: SessionFile, target: SourcePullTarget, refs: RefsSnapshot): SessionFile {
  if (target.kind === 'additional') {
    return {
      ...session,
      additionalSources: (session.additionalSources ?? []).map((source) =>
        source.id === target.id ? { ...source, heads: refs.heads } : source,
      ),
    };
  }
  const selected = session.recipe.selectedBranches;
  const kept = selected.filter((branch) => Object.hasOwn(refs.heads, branch));
  const { defaultBranch } = session.source;
  return {
    ...session,
    source: {
      ...session.source,
      defaultBranch: defaultBranch !== null && Object.hasOwn(refs.heads, defaultBranch) ? defaultBranch : null,
      refsSnapshot: { heads: refs.heads, tags: refs.tags },
    },
    recipe:
      kept.length === selected.length
        ? session.recipe
        : { ...session.recipe, selectedBranches: kept, revision: session.recipe.revision + 1 },
  };
}

/**
 * 1. 処理名: 編集元の更新サービス
 * 2. 処理概要: 計画中に、編集元の参照URI（追加編集元は登録したリポジトリ）から最新のブランチ・タグを取り込む。
 * 3. 実装理由: 取り込み後に参照元が更新された場合に、ワークスペースを作り直さずに差分を計画へ取り入れるため。
 */
export class SourcePullService {
  /**
   * 1. 処理名: 編集元の更新サービスの生成
   * 2. 処理概要: Git CLI と対象のワークスペースを受け取る。
   * 3. 実装理由: 開いているワークスペースのミラーだけを更新するため。
   * @param git Git CLI
   * @param workspace 対象のワークスペース
   */
  constructor(
    private readonly git: GitCli,
    private readonly workspace: OpenedWorkspace,
  ) {}

  /**
   * 1. 処理名: 編集元の更新
   * 2. 処理概要: ミラーへ参照元の更新を取り込み、セッションの参照スナップショットを置き換える。
   *    主編集元では参照元から消えたブランチを選択から外す。参照元と同じ場合はミラーとセッションを変えない。
   * 3. 実装理由: 計画・予測・最終化が同じ更新後の参照を使うようにするため。
   * @param target 更新する編集元
   * @param options 停止要求と、ミラーの参照を変える直前に待つ処理
   * @returns 更新結果
   */
  async pull(target: SourcePullTarget, options: MirrorPullOptions = {}): Promise<SourcePullResult> {
    const { store, layout, logger } = this.workspace;
    if (store.current.state !== 'PLANNING') throw new Error('計画中のみ編集元を更新できます');
    const mirror = target.kind === 'primary' ? layout.sourceMirror : this.additionalMirror(target.id);
    const remote = target.kind === 'primary' ? store.current.source.uri : await readMirrorOrigin(this.git, mirror);
    const changes = await pullIntoMirror(this.git, mirror, remote, options);
    const changed = changes.added.length + changes.updated.length + changes.removed.length + changes.tagsChanged > 0;
    let deselected: string[] = [];
    if (changed) {
      const refs = await readRefsSnapshot(this.git, mirror);
      await store.update((session) => {
        const next = withPulledRefs(session, target, refs);
        deselected = session.recipe.selectedBranches.filter((branch) => !next.recipe.selectedBranches.includes(branch));
        return refreshIntegration(next, target);
      });
    }
    await logger.append({
      kind: 'app',
      level: 'info',
      message: changed
        ? `編集元を更新しました（追加 ${changes.added.length}・更新 ${changes.updated.length}・削除 ${changes.removed.length} ブランチ、タグ ${changes.tagsChanged} 件）`
        : '編集元は最新です',
    });
    return { changed, ...changes, deselected };
  }

  /**
   * 1. 処理名: 追加編集元のミラー
   * 2. 処理概要: 登録済みの追加編集元のミラーを返す。
   * 3. 実装理由: 未登録の ID からワークスペース外や別のミラーを更新しないため。
   * @param id 追加編集元 ID
   * @returns ミラーのパス
   */
  private additionalMirror(id: string): string {
    const { store, layout } = this.workspace;
    if (!store.current.additionalSources?.some((source) => source.id === id))
      throw new Error('追加した編集元が見つかりません');
    return additionalSourceMirror(layout, id);
  }
}
