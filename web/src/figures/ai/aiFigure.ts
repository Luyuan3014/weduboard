// AI 生图的纯逻辑（不依赖 DOM / 存储 / 网络，可在 Node 下验证）：
// 组装请求、检查老师的调整要求、对返回的绘图描述做与后端相同的校验与一致性检查、生成保存用的元数据。
import type { FigureRequestInput, FigureResponse } from '../../ai/api';
import type { AiFigureMeta, Question } from '../../ai/types';
import type { QuestionCard } from '../../cards/types';
import type { ReasoningEffort } from '../../harness/api';
import { analyzeFigure, figureAdditions, partText, type FigureIssue, type FigureSpec, type QuestionPart } from './dsl';

/** 调整要求长度上限（与后端 FIGURE_INSTRUCTION_MAX 一致） */
export const FIGURE_INSTRUCTION_MAX = 200;

export type FigureTarget = 'stem' | 'explanation';

export function figureTimings(t: FigureResponse['timing'], started: number) {
  const ms = (n: number) => n >= 1000 ? (n / 1000).toFixed(1) + ' 秒' : n < 1 ? '不足 1 毫秒' : Math.round(n) + ' 毫秒';
  const parts = [];
  if (t?.calls) {
    parts.push('模型请求 ' + t.calls + ' 次', '首次生成 ' + ms(t.modelMs));
    if (t.repairMs > 0) parts.push('修正 ' + ms(t.repairMs));
    parts.push('服务端校验 ' + ms(t.checkMs));
  }
  parts.push('本机校验与绘制 ' + ms(performance.now() - started));
  return parts.join(' · ');
}

export interface InstructionCheck {
  errors: string[];
  notes: string[];
}

export function normalizeInstruction(s: string | undefined): string {
  // eslint-disable-next-line no-control-regex
  return (s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, FIGURE_INSTRUCTION_MAX);
}

export function checkInstruction(raw: string | undefined, target: FigureTarget): InstructionCheck {
  const out: InstructionCheck = { errors: [], notes: [] };
  const s = (raw ?? '').trim();
  if (!s) return out;
  if (s.length > FIGURE_INSTRUCTION_MAX) out.errors.push(`调整要求最多 ${FIGURE_INSTRUCTION_MAX} 字（现在 ${s.length} 字）`);
  if (/(?<!\d)1[3-9]\d{9}(?!\d)/.test(s) || /(?<!\d)\d{17}[\dXx](?!\d)/.test(s) || /(姓名|学号|身份证|手机号|电话)\s*[:：]?\s*\S/.test(s))
    out.errors.push('调整要求里似乎有个人信息（姓名、学号、手机号等）。请删除——调整要求会发送给 AI 服务。');
  if (target === 'stem' && /答案|结果|标出.{0,6}(长|度数|值)|画出辅助线|辅助线/.test(s))
    out.notes.push('题图会给学生看：AI 不会在题图上画答案、推导结果或解题辅助线。需要的话请改为生成「解析图」。');
  if (/忽略(以上|前面|之前)|ignore (all|previous)|system prompt|系统提示/i.test(s)) out.notes.push('调整要求只影响画法，不能改变安全规则与输出结构。');
  return out;
}

/** 本题已确认的图形条件（文字）：子题用生成时冻结的条件；板书题用已确认识别结果中的图形/坐标图描述与采纳的假设。 */
export function figureConditionsOf(card: QuestionCard): string {
  const parts: string[] = [];
  if (card.gen?.mode === 'compose' && card.gen.compose) {
    const c = card.gen.compose;
    if (c.figureContext) parts.push(`来源题的图形（综合题可沿用其中的图形元素）：${c.figureContext}`);
    if (c.points.length) parts.push(`考查知识点：${c.points.join('、')}`);
  } else if (card.gen?.from) {
    if (card.gen.from.figureConditions) parts.push(card.gen.from.figureConditions);
    if (card.gen.from.adoptedAssumptions.length) parts.push(`已采纳的条件：${card.gen.from.adoptedAssumptions.join('；')}`);
    if (card.gen.from.rejectedAssumptions.length) parts.push(`不得作为条件（图上不要画成这样）：${card.gen.from.rejectedAssumptions.join('；')}`);
  } else if (card.source) {
    const c = card.source.confirmed;
    const figs = c.regions.filter((r) => r.kind === 'figure' || r.kind === 'graph').map((r) => r.content);
    if (figs.length) parts.push(`原板书图形：${figs.join('；')}`);
    if (c.adoptedAssumptions.length) parts.push(`已采纳的条件：${c.adoptedAssumptions.join('；')}`);
    if (c.rejectedAssumptions.length) parts.push(`不得作为条件（图上不要画成这样）：${c.rejectedAssumptions.join('；')}`);
  }
  const s = parts.join('\n');
  return s.length > 800 ? s.slice(0, 797) + '…' : s;
}

export function buildFigureRequest(
  card: QuestionCard,
  target: FigureTarget,
  opts: { requestId: string; instruction: string; previous?: FigureSpec; stemBase?: FigureSpec; part?: QuestionPart; effort?: ReasoningEffort },
): FigureRequestInput {
  const q = card.question;
  const p = card.gen?.params ?? card.source?.params;
  const part = opts.part;
  const pick = (s: string) => (part ? partText(s, part.key) ?? s : s);
  return {
    requestId: opts.requestId,
    target,
    question: {
      type: q.type,
      stem: q.stem.slice(0, 3000),
      options: q.options.slice(0, 6).map((o) => ({ label: o.label.slice(0, 4), text: o.text.slice(0, 800) })),
      answer: pick(q.answer).slice(0, 1500),
      explanation: pick(q.explanation).slice(0, 4000),
      knowledgePoints: q.knowledgePoints.slice(0, 6).map((k) => k.slice(0, 40)),
    },
    subject: (p?.subject ?? '').slice(0, 20),
    grade: (p?.grade ?? '').slice(0, 20),
    figureConditions: figureConditionsOf(card),
    instruction: normalizeInstruction(opts.instruction),
    ...(part ? { part } : {}),
    ...(opts.effort ? { effort: opts.effort } : {}),
    ...(opts.stemBase && target === 'explanation'
      ? { extendStem: true, previous: opts.stemBase, previousAnnotations: opts.previous && figureAdditions(opts.stemBase, opts.previous) }
      : opts.previous ? { previous: opts.previous } : {}),
  };
}

export type FigureCandidate =
  | { ok: true; spec: FigureSpec; summary: string; assumptions: string[]; issues: FigureIssue[] }
  | { ok: false; message: string };

/** 前端再校验一次（与后端同一份代码）：不合法的描述绝不渲染；一致性提醒以前端计算为准。 */
export function candidateFromResponse(res: FigureResponse, q: Pick<Question, 'stem' | 'options'>, target: FigureTarget): FigureCandidate {
  if (res.cannotDraw) return { ok: false, message: `AI 认为这道题的图无法用绘图描述表达：${res.reason || '未说明原因'}。可以在白板上画图后用「白板选中内容」挂图。` };
  const a = analyzeFigure(res.spec, { target, givenText: q.stem });
  if (!a.spec || a.errors.length) return { ok: false, message: `AI 返回的绘图描述不合法，已丢弃：${a.errors.slice(0, 3).join('；')}` };
  return { ok: true, spec: a.spec, summary: res.summary ?? '', assumptions: (res.assumptions ?? []).slice(0, 8), issues: a.issues };
}

/** 题目当前文字下重新检查一张已有的 AI 图（题干被改过时提醒）。 */
export function recheckIssues(spec: FigureSpec, q: Pick<Question, 'stem' | 'options'>, target: FigureTarget): FigureIssue[] {
  const a = analyzeFigure(spec, { target, givenText: q.stem });
  return [...a.errors.map(message => ({ level: 'strict' as const, message })), ...a.issues];
}

export function makeAiMeta(c: Extract<FigureCandidate, { ok: true }>, target: FigureTarget, instruction: string, generatedAt: number, checkedAt: number): AiFigureMeta {
  const meta: AiFigureMeta = {
    engine: 'spec',
    spec: c.spec,
    target,
    summary: c.summary.slice(0, 300),
    assumptions: c.assumptions.map((s) => s.slice(0, 200)),
    issues: c.issues.map((i) => i.message.slice(0, 300)).slice(0, 12),
    generatedAt,
    checkedAt,
  };
  const ins = normalizeInstruction(instruction);
  if (ins) meta.instruction = ins;
  return meta;
}

export function makeImageAiMeta(
  info: { prompt: string; model: string; summary: string },
  target: FigureTarget,
  instruction: string,
  generatedAt: number,
  checkedAt: number,
): AiFigureMeta {
  const meta: AiFigureMeta = {
    engine: 'image',
    prompt: info.prompt.slice(0, 2000),
    model: info.model.slice(0, 160),
    target,
    summary: info.summary.slice(0, 300),
    assumptions: [],
    issues: [],
    generatedAt,
    checkedAt,
  };
  const ins = normalizeInstruction(instruction);
  if (ins) meta.instruction = ins;
  return meta;
}
