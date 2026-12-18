// 「基于此题继续出题」与题目树操作（纯逻辑，不依赖 DOM / 网络，可在 Node 下验证）。
import type { GenParams, Question } from '../ai/types';
import type { BranchRequest } from '../ai/api';
import { normalizeExtra } from '../ai/extra';
import type { BranchSource, GenerationMeta, QuestionCard } from './types';
import { buildIndex, depthOf, rootOf, type TreeIndex } from './tree';

export const FIGURE_COND_MAX = 800;
/** 每批最多生成的题数（与后端一致） */
export const BRANCH_BATCH_MAX = 5;
/** 单个节点的子题数超过此值时提醒（不阻止） */
export const MANY_CHILDREN = 20;

/** 能否从这张题卡继续出题；返回不能的原因。 */
export function branchBlockReason(card: Pick<QuestionCard, 'demo' | 'tutorial'>, boardTutorial: boolean): string | null {
  if (boardTutorial || card.tutorial) return '演示教程的题卡是预置题，不能继续出题（教程数据不会进入你的题目树）。';
  if (card.demo) return '演示题卡不是 AI 生成的真实题目，不能继续出题。';
  return null;
}

/** 生成信息：新题卡用 gen；旧题卡退回 source.params。 */
export function genParamsOf(card: QuestionCard): GenParams | undefined {
  return card.gen?.params ?? card.source?.params;
}

/** 图形条件默认值：沿用本题生成时的图形条件；根题取已确认识别结果里的图形/坐标图描述。 */
export function defaultFigureConditions(card: QuestionCard, idx: TreeIndex<QuestionCard>): string {
  if (card.gen?.from) return card.gen.from.figureConditions.slice(0, FIGURE_COND_MAX);
  const root = card.source ? card : rootOf(idx, card.id);
  const regions = root?.source?.confirmed.regions ?? [];
  return regions
    .filter((r) => r.kind === 'figure' || r.kind === 'graph')
    .map((r) => r.content.trim())
    .filter(Boolean)
    .join('\n')
    .slice(0, FIGURE_COND_MAX);
}

/** 已采纳/未采纳假设：随树向下传递（未采纳的永远不得作为题设）。 */
export function assumptionsOf(card: QuestionCard, idx: TreeIndex<QuestionCard>): { adopted: string[]; rejected: string[] } {
  if (card.gen?.from) return { adopted: card.gen.from.adoptedAssumptions, rejected: card.gen.from.rejectedAssumptions };
  const root = card.source ? card : rootOf(idx, card.id);
  const c = root?.source?.confirmed;
  return { adopted: c?.adoptedAssumptions ?? [], rejected: c?.rejectedAssumptions ?? [] };
}

/** 冻结父题当前内容为源快照（不含答案、解析）。 */
export function snapshotSource(parent: QuestionCard, cards: readonly QuestionCard[], figureConditions: string, figureSent: boolean): BranchSource {
  const idx = buildIndex(cards);
  const q = parent.question;
  const a = assumptionsOf(parent, idx);
  const src: BranchSource = {
    cardId: parent.id,
    cardVersion: parent.versions.length,
    question: {
      type: q.type,
      stem: q.stem.slice(0, 3000),
      options: q.options.slice(0, 6).map((o) => ({ label: o.label.slice(0, 4), text: o.text.slice(0, 800) })),
      knowledgePoints: q.knowledgePoints.slice(0, 6).map((k) => k.slice(0, 40)),
    },
    figureConditions: figureConditions.trim().slice(0, FIGURE_COND_MAX),
    adoptedAssumptions: a.adopted.slice(0, 20),
    rejectedAssumptions: a.rejected.slice(0, 20),
  };
  if (q.figure?.image) src.figure = q.figure.image;
  if (figureSent && q.figure?.image) src.figureSent = true;
  return src;
}

export function branchRequestOf(from: BranchSource, depth: number): BranchRequest {
  return {
    question: from.question,
    figureConditions: from.figureConditions,
    adoptedAssumptions: from.adoptedAssumptions,
    rejectedAssumptions: from.rejectedAssumptions,
    depth: Math.max(0, Math.min(100000, depth)),
  };
}

/** 避免与已有兄弟分支、源题本身重复（最多 10 条）。 */
export function avoidStemsFor(parentId: string, cards: readonly QuestionCard[], extra: string[] = []): string[] {
  const idx = buildIndex(cards);
  const parent = idx.byId.get(parentId);
  const siblings = (idx.children.get(parentId) ?? []).map((id) => idx.byId.get(id)!.question.stem);
  return [...(parent ? [parent.question.stem] : []), ...extra, ...siblings.reverse()].slice(0, 10).map((s) => s.slice(0, 1000));
}

export function branchParams(p: GenParams, count: number): GenParams {
  return { ...p, extra: normalizeExtra(p.extra), count: Math.max(1, Math.min(BRANCH_BATCH_MAX, Math.round(count) || 1)) };
}

export function branchGen(params: GenParams, from: BranchSource, batchId: string, at = Date.now()): GenerationMeta {
  return { mode: 'branch', at, batchId, params, from };
}

/** 子题的初始内容：审核状态不继承（一律待审核）；题图不继承（需要图的标「待补图」，由老师确认后再挂）。 */
export function childQuestion(q: Question): Question {
  const { figure, explanationFigure: _e, explanationFigures: _es, ...rest } = q;
  void _e;
  void _es;
  return figure?.required ? { ...rest, figure: { required: true } } : rest;
}

export function depthLabel(idx: TreeIndex<QuestionCard>, id: string): string {
  const d = depthOf(idx, id);
  return d === 0 ? '根题' : `第 ${d} 层子题`;
}
