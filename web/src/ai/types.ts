// 与后端 /api 约定一致的结构（后端以 zod 校验，见 server/src/schemas.ts）。
import type { FigureSpec } from '../figures/ai/dsl';

export type Confidence = 'high' | 'low';
export type RegionKind = 'text' | 'formula' | 'figure' | 'graph' | 'annotation' | 'other';

export const REGION_KIND_LABEL: Record<RegionKind, string> = {
  text: '文字',
  formula: '公式',
  figure: '图形',
  graph: '坐标图',
  annotation: '标注',
  other: '其他',
};

export interface RecognizedRegion {
  id: string;
  kind: RegionKind;
  /** 识别内容，公式以 $...$ 包裹的 LaTeX 表示 */
  content: string;
  confidence: Confidence;
  /** 低置信的原因（高置信可为空） */
  reason: string;
  /** 需要老师确认的问题，例如「此处是 2 还是 z？」 */
  question: string;
  candidates: string[];
}

export interface PendingAssumption {
  id: string;
  /** 例如「∠C 是直角」 */
  statement: string;
  /** 例如「图中看似直角，但没有直角符号或文字标注」 */
  reason: string;
}

export interface Recognition {
  recognitionId: string;
  regions: RecognizedRegion[];
  pendingAssumptions: PendingAssumption[];
  topics: string[];
  grade: string;
  subject: string;
  summary: string;
  personalInfoSuspected: boolean;
  personalInfoNote: string;
}

export interface ConfirmedRegion {
  id: string;
  kind: RegionKind;
  content: string;
}

export interface ConfirmedUnderstanding {
  regions: ConfirmedRegion[];
  /** 老师明确采纳为已知条件的「待确认」项 */
  adoptedAssumptions: string[];
  /** 未采纳（不得作为题设）的项 */
  rejectedAssumptions: string[];
  topics: string[];
  teacherNote: string;
  /** true：老师跳过识别、手动输入描述 */
  manual: boolean;
}

// 题型清单与学科配置共用一份源码（server/src/shared/subjects.ts）
export { QUESTION_TYPES, type QuestionType } from '../../../server/src/shared/subjects.js';
import type { QuestionType } from '../../../server/src/shared/subjects.js';
export const DIFFICULTIES = ['基础', '中等', '提高'] as const;
export type Difficulty = (typeof DIFFICULTIES)[number];

export interface GenParams {
  grade: string;
  subject: string;
  /** 第一种选中的题型（旧参数只有它） */
  type: QuestionType;
  /** 选中的全部题型（多选；缺省 = [type]）。分配规则见 ai/typeMix.ts */
  types?: QuestionType[];
  /** 各题型精确数量映射（如 { '单选': 1, '解答': 2 }）；存在时优先生效且总和等于 count */
  typeMix?: Partial<Record<QuestionType, number>>;
  difficulty: Difficulty;
  count: number;
  goal: string;
  /**
   * 老师的额外出题要求（自然语言，≤ EXTRA_MAX 字）。只是出题偏好：不能改变题型、题数、输出结构与安全规则。
   * 旧数据没有该字段，按空串处理。
   */
  extra?: string;
  /** 物理：重力加速度取值（9.8 / 10）；其他学科没有 */
  g?: 9.8 | 10;
}

/** 额外要求长度上限（前后端一致） */
export const EXTRA_MAX = 300;

export type CheckKind = 'insufficient' | 'out_of_scope' | 'ambiguous' | 'self_check_mismatch' | 'other';

export interface QuestionCheck {
  kind: CheckKind;
  message: string;
}

export interface QuestionOption {
  label: string;
  text: string;
}

/**
 * 题图引用：图片本体在 IndexedDB assets 库，这里只存 id、内容摘要与裁剪信息（不含 base64）。
 * - source-selection：本题来源选区快照裁剪
 * - board-selection：白板上当前选中内容（如老师新画的图）截取
 * - board-image：白板已有插图（可裁剪）
 * - parent：从父题题图复用
 * - ai：AI 生图——模型输出绘图描述（FigureSpec），本机确定性渲染为 PNG，老师预览确认后挂上
 */
export type FigureOrigin = 'source-selection' | 'board-selection' | 'board-image' | 'parent' | 'ai';

/**
 * AI 生图的来源信息：保存校验过的绘图描述（不是图片、不是代码），用于「调整」与追溯。
 * 图片本体仍是 assets 库里的 PNG，题卡/PDF/PNG 一律只用图片。
 */
export interface AiFigureMeta {
  /** 生图方式：spec = 规则绘图描述（默认）；image = 专用生图模型直出 */
  engine?: 'spec' | 'image';
  /** 已通过 parseFigureSpec 校验的绘图描述（engine 为 spec 时存在） */
  spec?: FigureSpec;
  /** 生图模型模式：实际发送的画面描述 */
  prompt?: string;
  /** 生图模型模式：使用的供应商与模型名 */
  model?: string;
  /** 生成时的用途：题图 / 解析图 */
  target: 'stem' | 'explanation';
  /** 模型对图的一句话说明 */
  summary: string;
  /** 模型作图时的取舍（如「AB 取 4 个单位，仅示意」） */
  assumptions: string[];
  /** 最后一次调整要求（可空） */
  instruction?: string;
  /** 老师确认时仍存在的一致性提醒 */
  issues: string[];
  generatedAt: number;
  /** 老师在预览中勾选「已核对」并采用的时间 */
  checkedAt: number;
}

export interface FigureRef {
  assetId: string;
  /** 图片字节的 SHA-256 前 16 位（不可用时 FNV 兜底），用于判断内容是否变化 */
  sha: string;
  width: number;
  height: number;
  origin: FigureOrigin;
  /** 裁剪框（来源图像素坐标 [x, y, w, h]），仅用于追溯 */
  crop?: [number, number, number, number];
  /** 来源追溯：元素 id / 题卡 id */
  originRef?: string;
  attachedAt: number;
  /**
   * 复用确认：把原题图/父题图用于变式时老师的判定。
   * A：条件与原题一致（只改问法/拆小问）；B：图形结构不变，已逐项核对图上标注。
   * C（构造变了）不允许复用，因此不会出现在这里。
   */
  reuse?: { level: 'A' | 'B'; confirmedAt: number; fromCardId?: string };
  /** origin 为 ai 时：绘图描述与核对信息 */
  ai?: AiFigureMeta;
  /** 题图显示缩放比例（0.4–1.6，缺省 1.0 = 标准大小），同步作用于白板题卡、检查器与试卷导出 */
  scale?: number;
}

/** 题目图（学生版也显示）。与解析图（explanationFigure，仅教师版）在数据上分开。 */
export interface QuestionFigure {
  /** 题意依赖图（「如图」类题） */
  required: boolean;
  image?: FigureRef;
  /** 旧版预留字段（未使用）。AI 生图的绘图描述保存在 image.ai.spec，不在这里 */
  spec?: unknown;
}

/** 按小问分别生成的解析附图（只进教师版与题卡答案区）。 */
export interface ExplanationFigureEntry {
  key: string;
  label: string;
  figure: FigureRef;
}

export interface Question {
  type: QuestionType;
  stem: string;
  options: QuestionOption[];
  answer: string;
  explanation: string;
  sourceRegionIds: string[];
  checks: QuestionCheck[];
  knowledgePoints: string[];
  /** 题图（可选；旧数据没有） */
  figure?: QuestionFigure;
  /** 解析附图：只进教师版与题卡答案区，学生版绝不渲染 */
  explanationFigure?: FigureRef;
  /** 多小问的解析附图：每个小问一张，学生版绝不渲染 */
  explanationFigures?: ExplanationFigureEntry[];
  /** 模型判断本题是否需要配图（仅生成结果中出现，落地时转为 figure.required） */
  needsFigure?: boolean;
}

export interface ApiErrorBody {
  error: { code: string; message: string; detail?: unknown };
}

export interface VisionCapability {
  configured: boolean;
  supportsVision: boolean;
  localOcrAvailable: boolean;
  endpoint: { providerName: string; model: string; source: 'db' | 'env' } | null;
  reason: string;
}

export interface HealthInfo {
  ok: boolean;
  modelConfigured: boolean;
  imageModelConfigured?: boolean;
  authRequired: boolean;
  missingEnv: string[];
  selfCheck: boolean;
  activeModel?: { providerName: string; model: string; source: 'db' | 'env' } | null;
  slots?: { vision: string | null; reasoning: string | null; fast: string | null; image?: string | null };
  visionCapability?: VisionCapability;
  version: string;
}

export interface UsageInfo {
  identity: string;
  day: string;
  used: { requests: number; modelCalls: number; promptTokens: number; completionTokens: number };
  limits: { modelCallsPerCodeDaily: number; modelCallsGlobalDaily: number; tokensGlobalDaily: number; requestsPerMinute: number };
  remainingModelCalls: number;
}
