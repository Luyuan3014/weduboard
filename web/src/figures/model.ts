// 题图的纯逻辑（不依赖 DOM / 存储，可在 Node 下验证）。
// - 题图只以 assetId + 摘要引用，图片本体在 IndexedDB assets 库；题卡、版本历史、试卷 JSON 里不出现 base64
// - 题图（学生版可见）与解析图（仅教师版）分开
// - 需要配图但没有可靠题图 → 「待补图」；复用原题/父题图必须经老师确认（A/B），构造改变（C）不能复用
import type { AiFigureMeta, ExplanationFigureEntry, FigureRef, Question, QuestionFigure } from '../ai/types';
import { parseFigureSpec } from './ai/dsl';

export const ASSET_ID_RE = /^a_[\w-]{1,80}$/;

/** 题干里出现这些说法时，题意依赖图 */
const FIGURE_WORDS = /如图|图中|下图|上图|见图|图示|如右图|如左图|图\s*\d|所示的?图/;

export function stemMentionsFigure(stem: string): boolean {
  return FIGURE_WORDS.test(stem);
}

export type FigureState =
  /** 不需要图，也没挂图 */
  | 'none'
  /** 已挂图 */
  | 'ok'
  /** 需要图但没有 → 待补图 */
  | 'missing';

export function figureState(q: Pick<Question, 'figure'>): FigureState {
  const f = q.figure;
  if (f?.image) return 'ok';
  if (f?.required) return 'missing';
  return 'none';
}

export const FIGURE_STATE_LABEL: Record<FigureState, string> = { none: '', ok: '已配图', missing: '待补图' };

/**
 * 生成结果落地时的初始题图状态：模型标记需要图、或题干里写了「如图」→ required。
 * 绝不自动挂任何图（包括原题图、父题图），由老师在题卡上确认后挂。
 */
export function initialFigure(q: Pick<Question, 'stem' | 'needsFigure'>): QuestionFigure | undefined {
  const required = !!q.needsFigure || stemMentionsFigure(q.stem);
  return required ? { required: true } : undefined;
}

/** 把生成结果规范化为可落地的题目：needsFigure → figure.required，去掉模型可能夹带的图字段。 */
export function landQuestion(q: Question): Question {
  const { needsFigure: _n, figure: _f, explanationFigure: _e, explanationFigures: _es, ...rest } = q;
  void _n;
  void _f;
  void _e;
  void _es;
  const fig = initialFigure(q);
  return fig ? { ...rest, figure: fig } : rest;
}

/** 防御脏数据：只保留合法的引用字段；任何内嵌数据（data: URL 等）一律丢弃。 */
export const FIGURE_SCALE_MIN = 0.4;
export const FIGURE_SCALE_MAX = 1.6;

/** 规范化题图缩放比例（缺省或非法值回退为 1）。 */
export function normalizeFigureScale(scale?: number): number {
  if (typeof scale !== 'number' || !Number.isFinite(scale)) return 1;
  return Math.round(Math.min(FIGURE_SCALE_MAX, Math.max(FIGURE_SCALE_MIN, scale)) * 100) / 100;
}

export function sanitizeFigureRef(raw: unknown): FigureRef | undefined {
  const r = raw as Partial<FigureRef> | null;
  if (!r || typeof r !== 'object' || typeof r.assetId !== 'string' || !ASSET_ID_RE.test(r.assetId)) return undefined;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
  const out: FigureRef = {
    assetId: r.assetId,
    sha: typeof r.sha === 'string' && /^[0-9a-f]{8,64}$/.test(r.sha) ? r.sha : '',
    width: num(r.width),
    height: num(r.height),
    origin: (['source-selection', 'board-selection', 'board-image', 'parent', 'ai'] as const).includes(r.origin as never) ? (r.origin as FigureRef['origin']) : 'board-image',
    attachedAt: num(r.attachedAt),
  };
  if (Array.isArray(r.crop) && r.crop.length === 4 && r.crop.every((v) => typeof v === 'number' && Number.isFinite(v))) out.crop = r.crop.map((v) => Math.round(v)) as FigureRef['crop'];
  if (typeof r.originRef === 'string' && r.originRef.length <= 80) out.originRef = r.originRef;
  if (r.reuse && (r.reuse.level === 'A' || r.reuse.level === 'B'))
    out.reuse = { level: r.reuse.level, confirmedAt: num(r.reuse.confirmedAt), ...(typeof r.reuse.fromCardId === 'string' ? { fromCardId: r.reuse.fromCardId.slice(0, 80) } : {}) };
  // AI 生图（或复用了 AI 生图的父题图）：保留校验过的绘图描述，供「AI 调整」使用
  const ai = r.ai === undefined ? undefined : sanitizeAiMeta(r.ai);
  if (ai) out.ai = ai;
  if (typeof r.scale === 'number' && Number.isFinite(r.scale)) {
    const s = normalizeFigureScale(r.scale);
    if (s !== 1) out.scale = s;
  }
  return out;
}

/** AI 生图元数据：规则图需重新校验 spec；生图模型模式保留 prompt/model 元数据。 */
export function sanitizeAiMeta(raw: unknown): AiFigureMeta | undefined {
  const a = raw as Partial<AiFigureMeta> | null;
  if (!a || typeof a !== 'object') return undefined;
  const strs = (v: unknown, max: number, n: number) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, n).map((x) => x.slice(0, max)) : []);
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
  if (a.engine === 'image') {
    const out: AiFigureMeta = {
      engine: 'image',
      target: a.target === 'explanation' ? 'explanation' : 'stem',
      summary: typeof a.summary === 'string' ? a.summary.slice(0, 300) : '',
      assumptions: strs(a.assumptions, 200, 8),
      issues: strs(a.issues, 300, 12),
      generatedAt: num(a.generatedAt),
      checkedAt: num(a.checkedAt),
    };
    if (typeof a.prompt === 'string' && a.prompt.trim()) out.prompt = a.prompt.slice(0, 2000);
    if (typeof a.model === 'string' && a.model.trim()) out.model = a.model.slice(0, 160);
    if (typeof a.instruction === 'string' && a.instruction.trim()) out.instruction = a.instruction.slice(0, 200);
    return out;
  }
  const parsed = parseFigureSpec(a.spec);
  if (!parsed.spec) return undefined;
  const out: AiFigureMeta = {
    engine: 'spec',
    spec: parsed.spec,
    target: a.target === 'explanation' ? 'explanation' : 'stem',
    summary: typeof a.summary === 'string' ? a.summary.slice(0, 300) : '',
    assumptions: strs(a.assumptions, 200, 8),
    issues: strs(a.issues, 300, 12),
    generatedAt: num(a.generatedAt),
    checkedAt: num(a.checkedAt),
  };
  if (typeof a.instruction === 'string' && a.instruction.trim()) out.instruction = a.instruction.slice(0, 200);
  return out;
}

export function sanitizeQuestionFigures<Q extends Question>(q: Q): Q {
  const out = { ...q } as Q;
  delete out.needsFigure;
  if (q.figure && typeof q.figure === 'object') {
    const image = sanitizeFigureRef(q.figure.image);
    const fig: QuestionFigure = { required: !!q.figure.required };
    if (image) fig.image = image;
    if (q.figure.spec !== undefined) fig.spec = q.figure.spec;
    if (fig.required || fig.image || fig.spec !== undefined) out.figure = fig;
    else delete out.figure;
  } else delete out.figure;
  const ex = sanitizeFigureRef(q.explanationFigure);
  if (ex) out.explanationFigure = ex;
  else delete out.explanationFigure;
  if (Array.isArray(q.explanationFigures)) {
    const seen = new Set<string>();
    const list: ExplanationFigureEntry[] = [];
    for (const raw of q.explanationFigures) {
      if (!raw || typeof raw !== 'object') continue;
      const key = typeof raw.key === 'string' ? raw.key.trim().slice(0, 8) : '';
      const label = typeof raw.label === 'string' ? raw.label.trim().slice(0, 20) : '';
      const figure = sanitizeFigureRef((raw as { figure?: unknown }).figure);
      if (!key || !label || !figure || seen.has(key)) continue;
      seen.add(key);
      list.push({ key, label, figure });
      if (list.length >= 12) break;
    }
    if (list.length) out.explanationFigures = list;
    else delete out.explanationFigures;
  } else delete out.explanationFigures;
  return out;
}

/** 解析图列表：旧版单张整题图 + 新版按小问图，顺序稳定。 */
export function explanationFiguresOf(q: Pick<Question, 'explanationFigure' | 'explanationFigures'>): { key: string; label?: string; figure: FigureRef }[] {
  const out: { key: string; label?: string; figure: FigureRef }[] = [];
  if (q.explanationFigure) out.push({ key: 'whole', figure: q.explanationFigure });
  for (const e of q.explanationFigures ?? []) out.push({ key: e.key, label: e.label, figure: e.figure });
  return out;
}

/** 一道题引用的全部资源（题图 + 解析图）。 */
export function questionAssetIds(q: unknown): string[] {
  const out: string[] = [];
  const x = q as Partial<Question> | null;
  if (!x || typeof x !== 'object') return out;
  const a = x.figure?.image?.assetId;
  if (typeof a === 'string' && a) out.push(a);
  const b = x.explanationFigure?.assetId;
  if (typeof b === 'string' && b) out.push(b);
  if (Array.isArray(x.explanationFigures)) for (const e of x.explanationFigures) if (typeof e?.figure?.assetId === 'string' && e.figure.assetId) out.push(e.figure.assetId);
  return out;
}

/**
 * 导出某个版本时需要的资源。学生版只取题图——解析图绝不进入学生版。
 */
export function exportFigureIds(q: Question, kind: 'student' | 'teacher'): string[] {
  const out: string[] = [];
  if (q.figure?.image) out.push(q.figure.image.assetId);
  if (kind === 'teacher' && q.explanationFigure) out.push(q.explanationFigure.assetId);
  if (kind === 'teacher' && q.explanationFigures) for (const e of q.explanationFigures) out.push(e.figure.assetId);
  return out;
}

/** 题卡引用的资源：当前题目、全部版本、生成时父题快照里的题图。 */
export function cardAssetIds(card: unknown): string[] {
  const c = card as { question?: unknown; versions?: unknown; gen?: { from?: { figure?: unknown } } } | null;
  if (!c || typeof c !== 'object') return [];
  const out = new Set<string>(questionAssetIds(c.question));
  if (Array.isArray(c.versions)) for (const v of c.versions) for (const id of questionAssetIds((v as { question?: unknown } | null)?.question)) out.add(id);
  const pf = c.gen?.from?.figure as { assetId?: unknown } | undefined;
  if (pf && typeof pf.assetId === 'string' && pf.assetId) out.add(pf.assetId);
  return [...out];
}

/** 题卡与板书元素之外，一块板书引用的全部资源。 */
export function cardsAssetIds(cards: unknown): string[] {
  const out = new Set<string>();
  if (Array.isArray(cards)) for (const c of cards) for (const id of cardAssetIds(c)) out.add(id);
  return [...out];
}

/** 试卷引用的资源（试卷题目是独立快照，引用必须单独计入 GC）。 */
export function paperAssetIds(paper: unknown): string[] {
  const p = paper as { items?: unknown } | null;
  const out = new Set<string>();
  if (p && Array.isArray(p.items)) for (const it of p.items) for (const id of questionAssetIds((it as { question?: unknown } | null)?.question)) out.add(id);
  return [...out];
}

/** 参与「内容是否改动」判断的题图部分；没有题图时返回 null（旧数据哈希保持不变）。 */
export function figureHashPart(q: Question): unknown[] | null {
  const f = q.figure;
  const e = q.explanationFigure;
  const es = q.explanationFigures ?? [];
  if (!f && !e && !es.length) return null;
  const fScale = normalizeFigureScale(f?.image?.scale);
  const eScale = normalizeFigureScale(e?.scale);
  const refHash = (ref: FigureRef) => {
    const s = normalizeFigureScale(ref.scale);
    return s !== 1 ? [ref.sha || ref.assetId, s] : ref.sha || ref.assetId;
  };
  return [
    f ? (fScale !== 1 ? [!!f.required, f.image?.sha || f.image?.assetId || '', fScale] : [!!f.required, f.image?.sha || f.image?.assetId || '']) : null,
    e ? (eScale !== 1 ? [e.sha || e.assetId, eScale] : e.sha || e.assetId) : null,
    ...es.map((x) => [x.key, refHash(x.figure)]),
  ];
}

// ---------- 复用原题图 / 父题图：A/B/C 判定 ----------

export type ReuseLevel = 'A' | 'B' | 'C';

export const REUSE_OPTIONS: { level: ReuseLevel; title: string; detail: string }[] = [
  { level: 'A', title: 'A · 与原题条件一致', detail: '只改问法、拆小问；点、线、构造、图上标注都没变。可以直接复用。' },
  { level: 'B', title: 'B · 图形结构不变，改了数值或所求', detail: '点和构造没变，但改了长度/角度等数值或所求量。必须逐项核对图上标注（如原图写着 2 而新题是 3，图就和题矛盾）。' },
  { level: 'C', title: 'C · 构造变了 / 换了几何体', detail: '改了点的位置（如中点 → 三等分点）、新增点或辅助线、改了直角/等长条件、换了图形。原图会「说谎」，不能复用，需要重新画图。' },
];

/** 复用确认的结论：A 直接复用；B 必须勾选「已核对标注」；C 一律拒绝，标「待补图」。 */
export function decideReuse(level: ReuseLevel, labelsChecked: boolean): { ok: true } | { ok: false; reason: string } {
  if (level === 'A') return { ok: true };
  if (level === 'B') return labelsChecked ? { ok: true } : { ok: false, reason: '请先逐项核对图上的数值与记号，并勾选「已核对」' };
  return { ok: false, reason: '构造或图形已改变，原图与新题不一致，不能复用。本题已标「待补图」，请在白板上重新画图后挂图' };
}

/** 是否属于「把原题图/父题图用于变式」——需要走 A/B/C 确认。 */
export function needsReuseCheck(origin: FigureRef['origin']): boolean {
  // 来源选区是「原题」，AI 生成的题都是它的变式；父题图同理
  return origin === 'parent' || origin === 'source-selection';
}

export function figureNoteText(f: FigureRef): string {
  const aiLabel = f.ai?.engine === 'image' ? 'AI 生图模型（已预览核对）' : 'AI 生图（已预览核对）';
  const from = { 'source-selection': '来源选区截取', 'board-selection': '白板选中内容截取', 'board-image': '白板插图', parent: '父题题图', ai: aiLabel }[f.origin];
  const reuse = f.reuse ? `；复用确认 ${f.reuse.level}${f.reuse.level === 'B' ? '（已核对标注）' : ''}` : '';
  return `${from}${reuse}`;
}

// ---------- 导出前缺图检查 ----------

export interface FigureIssue {
  /** 在导出列表中的下标 */
  index: number;
  reason: 'missing' | 'unreadable';
}

/**
 * 导出前列出缺图的题：需要图却没挂（待补图），或题图资源读不到。
 * failed：导出时读取失败的资源 id。只检查题图（学生版必须有题图）；解析图缺失只在教师版内联标注。
 */
export function figureIssues(questions: readonly Pick<Question, 'figure'>[], failed: ReadonlySet<string>): FigureIssue[] {
  const out: FigureIssue[] = [];
  questions.forEach((q, index) => {
    const st = figureState(q);
    if (st === 'missing') out.push({ index, reason: 'missing' });
    else if (st === 'ok' && failed.has(q.figure!.image!.assetId)) out.push({ index, reason: 'unreadable' });
  });
  return out;
}

export const FIGURE_ISSUE_TEXT: Record<FigureIssue['reason'], string> = { missing: '待补图（需要配图但未挂图）', unreadable: '题图无法从本机读取' };

export type MissingPolicy = 'mark' | 'exclude';
