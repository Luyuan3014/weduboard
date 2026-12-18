import { z } from 'zod';
import { REASONING_EFFORTS } from './config.js';
import { knowledgePointErrors, normalizeKnowledgePoints } from './shared/knowledge.js';
import { QUESTION_TYPES, SUBJECTS, stepScores, subjectOf, type GValue } from './shared/subjects.js';
import { gMismatch, physicsAnswerIssues } from './shared/units.js';
import { chemTextIssues, findCe } from './shared/chem.js';
import { normalizeGenerated } from './shared/normalize.js';

export { QUESTION_TYPES };

// ===================== 请求 =====================
const dataUrl = z
  .string()
  .regex(/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/, '图片必须是 base64 data URL（png/jpeg/webp）');

export const regionHintSchema = z.object({
  id: z.string().regex(/^r\d{1,3}$/),
  /** 快照像素坐标 [x, y, w, h] */
  bbox: z.tuple([z.number(), z.number(), z.number(), z.number()]),
  elementCount: z.number().int().min(0).max(100000),
});

export const recognizeRequestSchema = z.object({
  requestId: z.string().min(8).max(64).regex(/^[A-Za-z0-9_-]+$/),
  image: dataUrl,
  snapshot: z.object({ width: z.number().int().min(1).max(4096), height: z.number().int().min(1).max(4096) }),
  regions: z.array(regionHintSchema).max(40),
  hints: z.object({ subject: z.string().max(20).optional(), grade: z.string().max(20).optional() }).optional(),
});
export type RecognizeRequest = z.infer<typeof recognizeRequestSchema>;

export const REGION_KINDS = ['text', 'formula', 'figure', 'graph', 'annotation', 'other'] as const;
export const DIFFICULTIES = ['基础', '中等', '提高'] as const;

export const confirmedSchema = z.object({
  regions: z
    .array(z.object({ id: z.string().max(16), kind: z.enum(REGION_KINDS), content: z.string().max(2000) }))
    .max(40),
  adoptedAssumptions: z.array(z.string().max(300)).max(20),
  rejectedAssumptions: z.array(z.string().max(300)).max(20),
  topics: z.array(z.string().max(40)).max(10),
  teacherNote: z.string().max(800),
  manual: z.boolean(),
});
export type Confirmed = z.infer<typeof confirmedSchema>;

/** 老师额外出题要求的长度上限（与前端 EXTRA_MAX 一致） */
export const EXTRA_MAX = 300;

export const paramsSchema = z.object({
  grade: z.string().max(20),
  subject: z.string().max(20),
  /** 单一题型（旧客户端只传这个；多题型时为第一个选中的题型） */
  type: z.enum(QUESTION_TYPES),
  /** 多题型（可选）：按 shared/typeMix.ts 的轮转规则分配到各题；缺省 = [type] */
  types: z.array(z.enum(QUESTION_TYPES)).min(1).max(5).optional(),
  /** 可选：各题型精确数量映射（如 { '单选': 1, '解答': 2 }）；存在时按固定顺序展开，优先生效 */
  typeMix: z.partialRecord(z.enum(QUESTION_TYPES), z.number().int().min(1).max(5)).optional(),
  difficulty: z.enum(DIFFICULTIES),
  count: z.number().int().min(1).max(5),
  goal: z.string().max(200),
  /** 额外要求：出题偏好，不能改变题型/题数/输出结构/安全规则。旧客户端不传 → 空串 */
  extra: z.string().max(EXTRA_MAX, `额外要求不能超过 ${EXTRA_MAX} 字`).optional().default(''),
  /** 物理：重力加速度取值（9.8 或 10）；其他学科忽略 */
  g: z.union([z.literal(9.8), z.literal(10)]).optional(),
});
export type GenParams = z.infer<typeof paramsSchema>;

/**
 * 「基于此题继续出题」：以老师选定的那一道题（任意深度的节点）为源，而不是最初的板书。
 * 只带这一道题的题设（题干、选项、知识点）与图形条件文字——输入大小与树深度无关。
 */
export const branchSchema = z.object({
  question: z.object({
    type: z.enum(QUESTION_TYPES),
    stem: z.string().min(1).max(3000),
    options: z.array(z.object({ label: z.string().max(4), text: z.string().max(800) })).max(6),
    knowledgePoints: z.array(z.string().max(40)).max(6),
  }),
  figureConditions: z.string().max(800),
  adoptedAssumptions: z.array(z.string().max(300)).max(20),
  rejectedAssumptions: z.array(z.string().max(300)).max(20),
  /** 源题在树中的深度（仅供参考，不影响上下文大小） */
  depth: z.number().int().min(0).max(100000),
});
export type BranchSource = z.infer<typeof branchSchema>;

/**
 * 按知识点出题 / 综合题：没有板书原题。
 * - kind = knowledge：只按 points 命题（points ≥ 1）；
 * - kind = synthesis：把 sources（已有的题，2–6 道或 1 道 + 知识点）与 points 的考查内容综合成一道题。
 * figure 是来源题配图的绘图描述转写（文字），只作为图形条件参考。
 */
export const composeSchema = z
  .object({
    kind: z.enum(['knowledge', 'synthesis']),
    points: z.array(z.string().min(1).max(20)).max(8),
    sources: z
      .array(
        z.object({
          type: z.enum(QUESTION_TYPES),
          stem: z.string().min(1).max(3000),
          options: z.array(z.object({ label: z.string().max(4), text: z.string().max(800) })).max(6),
          knowledgePoints: z.array(z.string().max(40)).max(6),
          figure: z.string().max(1500).optional().default(''),
        }),
      )
      .max(6),
  })
  .refine((c) => (c.kind === 'knowledge' ? c.points.length >= 1 && c.sources.length === 0 : c.sources.length + c.points.length >= 2), {
    message: '按知识点出题至少需要 1 个知识点；综合题至少需要 2 个来源（题目或知识点）',
    path: ['points'],
  });
export type ComposeSource = z.infer<typeof composeSchema>;

/** 从题库直接出题（变式 / 多题综合 / 仿照母题风格） */
export const bankSourceSchema = z.object({
  ids: z.array(z.string().min(1).max(120)).min(1).max(6),
  mode: z.enum(['variant', 'synthesis', 'style']).default('variant'),
});
export type BankSource = z.infer<typeof bankSourceSchema>;

/** 出题时附带的题库母题参考（RAG 增强） */
export const bankRefsSchema = z.object({
  ids: z.array(z.string().min(1).max(120)).max(5).optional(),
  autoMatch: z.boolean().optional().default(false),
});
export type BankRefs = z.infer<typeof bankRefsSchema>;

export const generateRequestSchema = z
  .object({
    idempotencyKey: z.string().min(8).max(64).regex(/^[A-Za-z0-9_-]+$/),
    recognitionId: z.string().max(64).optional(),
    image: dataUrl.optional(),
    /** 从板书出题：老师确认过的识别结果 */
    confirmed: confirmedSchema.optional(),
    /** 从已有题继续出题 */
    branch: branchSchema.optional(),
    /** 按知识点出题 / 综合题（与 confirmed、branch、bank 四选一） */
    compose: composeSchema.optional(),
    /** 从题库出题 */
    bank: bankSourceSchema.optional(),
    /** 附带的题库母题参考 */
    bankRefs: bankRefsSchema.optional(),
    params: paramsSchema,
    avoidStems: z.array(z.string().max(1000)).max(10).optional(),
  })
  .refine((b) => [b.confirmed, b.branch, b.compose, b.bank].filter(Boolean).length === 1, { message: 'confirmed、branch、compose、bank 必须且只能提供一个', path: ['branch'] });
export type GenerateRequest = z.infer<typeof generateRequestSchema>;

// ===================== 模型输出 =====================
const str = (max: number) => z.string().max(max);

export const recognitionOutputSchema = z.object({
  regions: z
    .array(
      z.object({
        id: str(16),
        kind: z.enum(REGION_KINDS),
        content: str(3000),
        confidence: z.enum(['high', 'low']),
        reason: str(300).default(''),
        question: str(300).default(''),
        candidates: z.array(str(200)).max(6).default([]),
      }),
    )
    .max(40),
  pendingAssumptions: z.array(z.object({ statement: str(300), reason: str(300) })).max(20).default([]),
  topics: z.array(str(40)).max(8).default([]),
  grade: str(20).default(''),
  subject: str(20).default(''),
  summary: str(500).default(''),
  personalInfoSuspected: z.boolean().default(false),
  personalInfoNote: str(300).default(''),
});
export type RecognitionOutput = z.infer<typeof recognitionOutputSchema>;

export const CHECK_KINDS = ['insufficient', 'out_of_scope', 'ambiguous', 'other'] as const;

/** 补全知识点：为已有的题推断知识点（只发题干与选项）。 */
export const knowledgeRequestSchema = z.object({
  requestId: z.string().min(8).max(64).regex(/^[A-Za-z0-9_-]+$/),
  subject: z.string().max(20).optional().default(''),
  grade: z.string().max(20).optional().default(''),
  /** 板书上已有的知识点：优先沿用这些说法，保持一致 */
  known: z.array(z.string().max(20)).max(60).optional().default([]),
  questions: z
    .array(z.object({ id: z.string().min(1).max(64), type: z.enum(QUESTION_TYPES), stem: z.string().min(1).max(3000), options: z.array(z.object({ label: z.string().max(4), text: z.string().max(800) })).max(6) }))
    .min(1)
    .max(20),
});
export type KnowledgeRequest = z.infer<typeof knowledgeRequestSchema>;

export const knowledgeOutputSchema = z.object({
  items: z.array(z.object({ id: str(64), knowledgePoints: z.array(str(40)).max(8).default([]) })).max(20),
});
export type KnowledgeOutput = z.infer<typeof knowledgeOutputSchema>;

/** 上传图片 AI 识别提取题目入库 */
export const bankExtractRequestSchema = z.object({
  requestId: z.string().min(8).max(64).regex(/^[A-Za-z0-9_-]+$/),
  image: dataUrl,
  allowLocalOcr: z.boolean().optional().default(false),
  hints: z
    .object({
      subject: z.string().max(20).optional(),
      grade: z.string().max(20).optional(),
      difficulty: z.enum(DIFFICULTIES).optional(),
    })
    .optional(),
});
export type BankExtractRequest = z.infer<typeof bankExtractRequestSchema>;

const optionalFigureBox = z.preprocess(
  (v) => {
    if (!Array.isArray(v) || v.length !== 4) return null;
    const nums = v.map((n) => Number(n));
    return nums.every((n) => Number.isFinite(n)) ? nums : null;
  },
  z.tuple([z.number(), z.number(), z.number(), z.number()]).nullable().default(null),
);

export const bankExtractOutputSchema = z.object({
  items: z
    .array(
      z.object({
        type: z.enum(QUESTION_TYPES).default('单选'),
        stem: str(3000).min(1),
        options: z.array(z.object({ label: str(4).min(1), text: str(800).min(1) })).max(6).default([]),
        answer: str(1500).default(''),
        answerFromImage: z.boolean().default(false),
        explanation: str(4000).default(''),
        knowledgePoints: z.array(str(40)).max(6).default([]),
        difficulty: z.enum(DIFFICULTIES).default('中等'),
        grade: str(20).default(''),
        needsFigure: z.boolean().default(false),
        figureBox: optionalFigureBox,
        checks: z.array(z.object({ kind: z.enum(CHECK_KINDS), message: str(300) })).max(6).default([]),
      }),
    )
    .max(25)
    .default([]),
  personalInfoSuspected: z.boolean().default(false),
  personalInfoNote: str(300).default(''),
});
export type BankExtractOutput = z.infer<typeof bankExtractOutputSchema>;

export const questionOutputSchema = z.object({
  type: z.enum(QUESTION_TYPES),
  stem: str(3000).min(1),
  options: z.array(z.object({ label: str(4).min(1), text: str(800).min(1) })).max(6).default([]),
  answer: str(1500).min(1),
  explanation: str(4000).min(1),
  sourceRegionIds: z.array(str(16)).max(40).default([]),
  checks: z.array(z.object({ kind: z.enum(CHECK_KINDS), message: str(300) })).max(8).default([]),
  knowledgePoints: z.array(str(40)).max(6).default([]),
  /** 题意是否依赖图（「如图」类）。模型只给判断，不给任何图片/SVG/坐标数据 */
  needsFigure: z.boolean().default(false),
});
export type QuestionOutput = z.infer<typeof questionOutputSchema>;

/** 题型一致性校验；返回错误信息数组（空表示合格）。会就地规范化部分字段。 */
/**
 * ctx.subject 给出时追加学科校验；ctx.soft = true（最后一次尝试）时，学科问题不再要求重写，而是写进 checks 提醒老师
 * （单位、配平这类问题不应让整道题被丢弃）。结构问题始终是错误。
 */
export function checkQuestionShape(q: QuestionOutput, expectedType: (typeof QUESTION_TYPES)[number], ctx: { subject?: string; g?: GValue; soft?: boolean } = {}): string[] {
  const errs: string[] = [];
  if (q.type !== expectedType) errs.push(`type 必须为「${expectedType}」，实际为「${q.type}」`);
  if (q.type === '单选' || q.type === '多选') {
    if (q.options.length < 3) errs.push('选择题至少需要 3 个选项');
    const labels = q.options.map((o) => o.label.trim().toUpperCase().replace(/[.．、]/g, ''));
    if (new Set(labels).size !== labels.length) errs.push('选项标签不能重复');
    q.options = q.options.map((o, i) => ({ ...o, label: labels[i] }));
    const ans = q.answer.toUpperCase().replace(/[^A-F]/g, '');
    if (!ans) errs.push('选择题 answer 必须是选项字母');
    else if ([...ans].some((c) => !labels.includes(c))) errs.push('answer 中的字母必须出现在选项标签中');
    else if (q.type === '单选' && ans.length !== 1) errs.push('单选题 answer 只能是一个字母');
    else q.answer = [...new Set(ans)].sort().join('');
  } else {
    q.options = [];
  }
  // 知识点：1–4 个，规范化（去重、去标点、拆开「A、B」）
  errs.push(...knowledgePointErrors(q.knowledgePoints));
  q.knowledgePoints = normalizeKnowledgePoints(q.knowledgePoints);
  if (q.type === '判断') {
    const a = q.answer.trim();
    if (/^(对|正确|√|true|T)$/i.test(a)) q.answer = '正确';
    else if (/^(错|错误|×|false|F)$/i.test(a)) q.answer = '错误';
    else errs.push('判断题 answer 必须为「正确」或「错误」');
  }
  const sub = ctx.subject !== undefined ? subjectIssues(q, ctx) : [];
  if (ctx.soft) {
    for (const m of sub) if (q.checks.length < 8) q.checks.push({ kind: 'other', message: `学科校验：${m}` });
  } else errs.push(...sub);
  return errs;
}

/**
 * 学科校验（shared/subjects、units、chem）：
 * - 分步给分题型（数学解答、物理/化学计算）：explanation 至少 2 处「（n分）」；
 * - 物理计算题 / 实验题：答案数值带单位（缺单位 → 让模型修正）；有效数字偏差、题干 g 与参数不符 → 修正或提醒；
 * - 化学：\ce{} 中的方程式必须配平、元素符号存在；计算题题干要给出相对原子质量。
 * 只作提醒的问题写进 q.checks（kind other），不阻塞。
 */
export function subjectIssues(q: QuestionOutput, ctx: { subject?: string; g?: GValue }): string[] {
  const id = subjectOf(ctx.subject);
  const cfg = SUBJECTS[id];
  const errs: string[] = [];
  if (id === 'chemistry') {
    // 裸写的化学式 / 方程式包成 $\ce{…}$ 再检查（显示与配平校验用同一份文字）
    q.stem = normalizeGenerated(id, q.stem);
    q.answer = normalizeGenerated(id, q.answer);
    q.explanation = normalizeGenerated(id, q.explanation);
    q.options = q.options.map((o) => ({ ...o, text: normalizeGenerated(id, o.text) }));
  }
  const warn = (message: string) => {
    if (q.checks.length < 8 && !q.checks.some((c) => c.message === message)) q.checks.push({ kind: 'other', message });
  };
  if (cfg.stepScored.includes(q.type) && stepScores(q.explanation).length < 2) {
    errs.push(`${q.type}题的 explanation 要按评分标准分步书写，每个关键步骤末尾写「（n分）」（至少 2 步，分值之和为本题满分）`);
  }
  if (id === 'physics') {
    if (q.type === '计算' || q.type === '实验') {
      for (const i of physicsAnswerIssues(q.stem, q.answer)) (i.severity === 'error' ? errs.push(i.message) : warn(i.message));
    }
    const gm = gMismatch(q.stem, ctx.g);
    if (gm) errs.push(gm);
  }
  if (id === 'chemistry') {
    errs.push(...chemTextIssues([q.stem, ...q.options.map((o) => o.text), q.answer, q.explanation].join('\n')));
    if (q.type === '计算' && findCe(q.stem + q.explanation).length && !/相对原子质量/.test(q.stem)) {
      errs.push('化学计算题题干末尾要写「可能用到的相对原子质量：H-1 C-12 O-16 …」（只列用到的元素）');
    }
  }
  return errs;
}

export const selfCheckOutputSchema = z.object({
  answer: str(1500),
  agrees: z.boolean(),
  note: str(400).default(''),
});

// ===================== AI 生图（绘图描述，不是位图） =====================

/** 老师「调整要求」的长度上限（与前端一致） */
export const FIGURE_INSTRUCTION_MAX = 200;

export const figureRequestSchema = z.object({
  /** 以同题的规则题图为底稿，模型只返回解析图新增的点和图元。 */
  extendStem: z.boolean().optional(),
  /** 调整时提供上一版的增补部分，底稿仍是 previous。 */
  previousAnnotations: z.unknown().optional(),
  parentSpec: z.unknown().optional(),
  referenceImage: dataUrl.optional(),
  referenceKind: z.literal('parent').optional(),
  requestId: z.string().min(8).max(64).regex(/^[A-Za-z0-9_-]+$/),
  /** stem：题图（学生版可见，只能画题干给出的条件）；explanation：解析图（仅教师版，可画辅助线与推导结果） */
  target: z.enum(['stem', 'explanation']),
  question: z.object({
    type: z.enum(QUESTION_TYPES),
    stem: z.string().min(1).max(3000),
    options: z.array(z.object({ label: z.string().max(4), text: z.string().max(800) })).max(6),
    answer: z.string().max(1500),
    explanation: z.string().max(4000),
    knowledgePoints: z.array(z.string().max(40)).max(6),
  }),
  subject: z.string().max(20).optional().default(''),
  grade: z.string().max(20).optional().default(''),
  /** 老师确认过的图形条件（文字），可为空 */
  figureConditions: z.string().max(800).optional().default(''),
  /** 老师的简短调整要求（只影响画法，不能改变规则与结构） */
  instruction: z.string().max(FIGURE_INSTRUCTION_MAX, `调整要求不能超过 ${FIGURE_INSTRUCTION_MAX} 字`).optional().default(''),
  /** 多小问题：只针对其中一问生成解析图 */
  part: z.object({
    key: z.string().min(1).max(8).regex(/^[A-Za-z0-9]+$/),
    label: z.string().min(1).max(20),
    text: z.string().min(1).max(1200),
  }).optional(),
  /** 规则矢量图单次思考强度；不传则用服务端默认（快速模式） */
  effort: z.enum(REASONING_EFFORTS).optional(),
  /** 上一版绘图描述（调整时在它的基础上修改）；路由里再用 parseFigureSpec 校验 */
  previous: z.unknown().optional(),
});
export type FigureRequest = z.infer<typeof figureRequestSchema>;

/** 专用生图模型直出配图请求 */
export const imageFigureRequestSchema = z.object({
  referenceImage: dataUrl.optional(),
  referenceKind: z.literal('parent').optional(),
  requestId: z.string().min(8).max(64).regex(/^[A-Za-z0-9_-]+$/),
  target: z.enum(['stem', 'explanation']),
  question: z.object({
    type: z.enum(QUESTION_TYPES),
    stem: z.string().min(1).max(3000),
    options: z.array(z.object({ label: z.string().max(4), text: z.string().max(800) })).max(6),
    answer: z.string().max(1500),
    explanation: z.string().max(4000),
    knowledgePoints: z.array(z.string().max(40)).max(6),
  }),
  subject: z.string().max(20).optional().default(''),
  grade: z.string().max(20).optional().default(''),
  figureConditions: z.string().max(800).optional().default(''),
  instruction: z.string().max(FIGURE_INSTRUCTION_MAX, `调整要求不能超过 ${FIGURE_INSTRUCTION_MAX} 字`).optional().default(''),
  aspect: z.enum(['4:3', '1:1', '16:9']).optional().default('4:3'),
});
export type ImageFigureRequest = z.infer<typeof imageFigureRequestSchema>;

/** 手绘转图：随附老师圈选的草图快照（只含选中的笔迹），以及图旁的文字。 */
export const sketchRequestSchema = z.object({
  requestId: z.string().min(8).max(64).regex(/^[A-Za-z0-9_-]+$/),
  image: dataUrl,
  /** 草图旁的文字（选区内或附近的文字元素、已识别的题干），用于读懂字母与标注 */
  nearbyText: z.string().max(1500).optional().default(''),
  subject: z.string().max(20).optional().default(''),
  grade: z.string().max(20).optional().default(''),
  instruction: z.string().max(FIGURE_INSTRUCTION_MAX, `调整要求不能超过 ${FIGURE_INSTRUCTION_MAX} 字`).optional().default(''),
  previous: z.unknown().optional(),
});
export type SketchRequest = z.infer<typeof sketchRequestSchema>;

export const figureOutputSchema = z.object({
  /** 无法用绘图描述语言表达（实物照片、复杂曲面、地图等）时为 true，并在 reason 说明 */
  cannotDraw: z.boolean().default(false),
  reason: str(300).default(''),
  /** 一句话说明画了什么 */
  summary: str(300).default(''),
  /** 作图时自己做的取舍（如「AB 取 4 个单位，仅示意」「题干未给出 ∠B，图中不作特殊角」） */
  assumptions: z.array(str(200)).max(8).default([]),
  spec: z.unknown().optional(),
});
export type FigureOutput = z.infer<typeof figureOutputSchema>;
