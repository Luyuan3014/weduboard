// AI 题图绘图描述语言的公共入口（前后端共用，无依赖）。
import { checkFigure, resolveFigure, type CheckContext, type FigureIssue, type Resolved } from './geometry.js';
import { conditionErrors, mathText } from './conditions.js';
import { explainProjectile } from './projectile.js';
import { constructTriangle, explainHypotenuse } from './triangle.js';
import { parseFigureSpec, type FigureSpec } from './spec.js';

export * from './expr.js';
export * from './spec.js';
export * from './geometry.js';
export * from './parts.js';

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

export function canExtendStem(spec: FigureSpec) {
  return spec.kind !== 'chart' && spec.kind !== 'numberline';
}

export const ANNOTATION_ITEMS = ['segment', 'line', 'ray', 'polyline', 'polygon', 'circle', 'arc', 'angle', 'function', 'text', 'force'];

/** 两份描述均已由 parseFigureSpec 规范化。只接受完整保留原图的增补，防止旧解析套到新题图上。 */
export function figureAdditions(base: FigureSpec, spec: FigureSpec) {
  const n = base.points.length, m = base.items.length;
  const original = { ...spec, points: spec.points.slice(0, n), items: spec.items.slice(0, m) };
  if (!canExtendStem(base) || JSON.stringify(original) !== JSON.stringify(base)) return;
  const items = spec.items.slice(m);
  const existing = new Set(base.items.map(it => JSON.stringify(it)));
  if (!items.length || items.some(it => !ANNOTATION_ITEMS.includes(it.type)
    || ('fill' in it && it.fill && it.fill !== 'none') || existing.has(JSON.stringify(it)))) return;
  return { points: spec.points.slice(n), items };
}

export function localFigure(req: {
  target: CheckContext['target']; question: { stem: string; answer?: string; explanation?: string };
  subject: string; instruction: string; figureConditions: string;
  previous?: unknown; extendStem?: boolean; referenceImage?: string; parentSpec?: unknown;
}) {
  if ((req.previous && !req.extendStem) || req.referenceImage || req.parentSpec || req.instruction.trim()) return;
  const conditions = req.figureConditions.trim();
  const triangle = !conditions && /^(数学|math)?$/.test(req.subject) && constructTriangle(req.question.stem);
  let spec: FigureSpec | undefined, summary: string;
  if (triangle) {
    spec = req.target === 'explanation' ? explainHypotenuse(triangle, req.question, req.previous) : triangle;
    summary = req.target === 'stem' ? '已在本机按题干条件构造三角形，未调用模型。' : '已在本机按勾股定理核对并标出斜边长度，未调用模型。';
  } else {
    if (req.target !== 'explanation' || !req.extendStem || !req.previous || !/^(物理|physics)?$/.test(req.subject)) return;
    // 综合题只列考查知识点时，没有额外的画图约束。
    if (conditions && !/^考查知识点：[^\n]*$/.test(conditions)) return;
    spec = explainProjectile(req.previous, mathText(req.question.stem));
    summary = '已按平台高度和水平射程在本机绘制平抛轨迹和地面落点。';
  }
  if (!spec) return;
  const a = analyzeFigure(spec, { target: req.target, givenText: req.question.stem });
  if (!a.spec || a.errors.length || a.issues.length) return;
  return { cannotDraw: false, reason: '', spec: a.spec, summary, assumptions: [], issues: [] };
}
