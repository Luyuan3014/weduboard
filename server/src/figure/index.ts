// AI 题图绘图描述语言的公共入口（前后端共用，无依赖）。
import { checkFigure, resolveFigure, type CheckContext, type FigureIssue, type Resolved } from './geometry.js';
import { conditionErrors } from './conditions.js';
import { constructTriangle, explainHypotenuse } from './triangle.js';
import { parseFigureSpec, type FigureSpec } from './spec.js';

export * from './expr.js';
export * from './spec.js';
export * from './geometry.js';

export interface FigureTiming {
  modelMs: number;
  repairMs: number;
  checkMs: number;
  calls: number;
}

export interface FigureAnalysis {
  spec?: FigureSpec;
  resolved?: Resolved;
  /** 结构或几何错误：有错误的图不能被采用 */
  errors: string[];
  /** 一致性检查结果（记号与几何是否矛盾、题图数值是否来自题干） */
  issues: FigureIssue[];
}

/** 结构校验 → 求解点坐标 → 一致性检查。 */
export function analyzeFigure(raw: unknown, ctx: CheckContext): FigureAnalysis {
  const p = parseFigureSpec(raw);
  if (!p.spec) return { errors: p.errors, issues: [] };
  const resolved = resolveFigure(p.spec);
  if (resolved.errors.length) return { spec: p.spec, resolved, errors: resolved.errors.slice(0, 12), issues: [] };
  const errors = conditionErrors(p.spec, resolved, ctx).slice(0, 12);
  return { spec: p.spec, resolved, errors, issues: checkFigure(p.spec, resolved, ctx) };
}

export function localFigure(req: {
  target: CheckContext['target']; question: { stem: string; answer?: string; explanation?: string };
  subject: string; instruction: string; figureConditions: string;
  previous?: unknown; extendStem?: boolean; referenceImage?: string; parentSpec?: unknown;
}) {
  if ((req.previous && !req.extendStem) || req.referenceImage || req.parentSpec || req.instruction.trim() || req.figureConditions.trim()) return;
  if (req.subject && !/^(数学|math)$/.test(req.subject)) return;
  const triangle = constructTriangle(req.question.stem);
  if (!triangle) return;
  const spec = req.target === 'explanation' ? explainHypotenuse(triangle, req.question, req.previous) : triangle;
  if (!spec) return;
  const a = analyzeFigure(spec, { target: req.target, givenText: req.question.stem });
  if (!a.spec || a.errors.length || a.issues.length) return;
  const summary = req.target === 'stem' ? '已在本机按题干条件构造三角形，未调用模型。' : '已在本机按勾股定理核对并标出斜边长度，未调用模型。';
  return { cannotDraw: false, reason: '', spec: a.spec, summary, assumptions: [], issues: [] };
}
