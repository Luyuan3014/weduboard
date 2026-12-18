// 前端 → 自家后端 /api。前端不持有任何模型密钥；只可能携带老师输入的体验码。
import { store } from '../board/store';
import type { ConfirmedUnderstanding, GenParams, HealthInfo, Question, Recognition, UsageInfo } from './types';
import type { FigureSpec, FigureTiming, QuestionPart } from '../figures/ai/dsl';
import type { ReasoningEffort } from '../harness/api';

export class ApiFailure extends Error {
  code: string;
  status: number;
  constructor(code: string, message: string, status = 0) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const CODE_KEY = 'wb:accessCode';
export function getAccessCode() {
  try {
    return localStorage.getItem(CODE_KEY) ?? '';
  } catch {
    return '';
  }
}
export function setAccessCode(code: string) {
  try {
    if (code) localStorage.setItem(CODE_KEY, code);
    else localStorage.removeItem(CODE_KEY);
  } catch {
    /* ignore */
  }
}

/** 演示教程白板上一律禁止识别/出题/生图请求（双保险：教程逻辑本身也不会调用）。 */
function assertNotTutorial() {
  if (store.board.tutorial) throw new ApiFailure('TUTORIAL', '演示教程中不会发送任何识别/出题请求。');
}

function headers(): Record<string, string> {
  const h: Record<string, string> = { 'Content-Type': 'application/json' };
  const code = getAccessCode();
  if (code) h['X-Access-Code'] = code;
  return h;
}

function networkFailure(e: unknown): ApiFailure {
  if (e instanceof DOMException && e.name === 'AbortError') return new ApiFailure('ABORTED', '已取消');
  if (e instanceof ApiFailure) return e;
  if (!navigator.onLine) return new ApiFailure('OFFLINE', '当前处于离线状态，AI 出题需要网络。白板可继续正常使用。');
  return new ApiFailure('NETWORK', '无法连接 AI 服务（后端未启动或网络中断）。白板可继续正常使用。');
}

async function readError(res: Response): Promise<ApiFailure> {
  try {
    const j = await res.json();
    if (j?.error?.code) return new ApiFailure(j.error.code, j.error.message ?? '请求失败', res.status);
  } catch {
    /* ignore */
  }
  if (res.status === 502 || res.status === 504 || res.status === 503)
    return new ApiFailure('NETWORK', `AI 服务暂不可用（HTTP ${res.status}）。`, res.status);
  return new ApiFailure('HTTP_' + res.status, `请求失败（HTTP ${res.status}）`, res.status);
}

export async function getHealth(): Promise<HealthInfo> {
  try {
    const res = await fetch('/api/health', { signal: AbortSignal.timeout(5000), cache: 'no-store' });
    if (!res.ok) throw await readError(res);
    const j = (await res.json()) as HealthInfo;
    if (typeof j?.modelConfigured !== 'boolean') throw new ApiFailure('NETWORK', '无法连接 AI 服务（响应异常）。');
    return j;
  } catch (e) {
    throw networkFailure(e);
  }
}

export interface LatestVersionInfo {
  ok: boolean;
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
  releaseUrl: string;
}

export async function checkLatestVersion(): Promise<LatestVersionInfo | null> {
  try {
    const res = await fetch('/api/version/latest', { signal: AbortSignal.timeout(5000), cache: 'no-store' });
    if (!res.ok) return null;
    return (await res.json()) as LatestVersionInfo;
  } catch {
    return null;
  }
}

export async function getUsage(): Promise<UsageInfo> {
  try {
    const res = await fetch('/api/usage', { headers: headers(), cache: 'no-store' });
    if (!res.ok) throw await readError(res);
    return res.json();
  } catch (e) {
    throw networkFailure(e);
  }
}

export interface RecognizeInput {
  requestId: string;
  image: string;
  snapshot: { width: number; height: number };
  regions: { id: string; bbox: [number, number, number, number]; elementCount: number }[];
  hints?: { subject?: string; grade?: string };
}

export async function recognize(input: RecognizeInput, signal: AbortSignal): Promise<Recognition> {
  assertNotTutorial();
  try {
    const res = await fetch('/api/recognize', { method: 'POST', headers: headers(), body: JSON.stringify(input), signal });
    if (!res.ok) throw await readError(res);
    return (await res.json()) as Recognition;
  } catch (e) {
    throw networkFailure(e);
  }
}

export async function cancelJob(jobId: string) {
  try {
    await fetch(`/api/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST', headers: headers(), body: '{}' });
  } catch {
    /* 断开连接本身也会让后端停止调用 */
  }
}

export interface GenerateInput {
  idempotencyKey: string;
  recognitionId?: string;
  image?: string;
  /** 从板书出题 */
  confirmed?: ConfirmedUnderstanding;
  /** 基于已有题继续出题（与 confirmed 二选一） */
  branch?: BranchRequest;
  /** 按知识点出题 / 综合题 */
  compose?: import('./compose').ComposeRequest;
  /** 从题库出题 */
  bank?: { ids: string[]; mode: 'variant' | 'synthesis' | 'style' };
  /** 附带的题库母题参考 */
  bankRefs?: { ids?: string[]; autoMatch?: boolean };
  params: GenParams;
  avoidStems?: string[];
}

export interface BranchRequest {
  question: { type: Question['type']; stem: string; options: Question['options']; knowledgePoints: string[] };
  figureConditions: string;
  adoptedAssumptions: string[];
  rejectedAssumptions: string[];
  depth: number;
}

export type GenEvent =
  | { event: 'job'; data: { jobId: string } }
  | { event: 'progress'; data: { stage: string; index: number; total: number; message: string } }
  | { event: 'question'; data: { index: number; question: Question; autoFigure?: FigureResponse } }
  | { event: 'warning'; data: { index?: number; message: string } }
  | { event: 'done'; data: { count: number; repaired?: number; figured?: number } }
  | { event: 'error'; data: { code: string; message: string } };

/** POST + SSE。逐个回调事件；流结束时 resolve。服务端 error 事件会以 ApiFailure 抛出。 */
export async function generateStream(input: GenerateInput, signal: AbortSignal, onEvent: (e: GenEvent) => void): Promise<void> {
  assertNotTutorial();
  let res: Response;
  try {
    res = await fetch('/api/generate', { method: 'POST', headers: headers(), body: JSON.stringify(input), signal });
  } catch (e) {
    throw networkFailure(e);
  }
  if (!res.ok || !res.body) throw await readError(res);
  return readEvents(res.body, onEvent, '连接中断，已保留已生成的完整题目。');
}

async function readEvents<T>(body: ReadableStream<Uint8Array>, onEvent: (e: T) => void, interrupted: string) {
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let finished = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const chunk = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        let ev = 'message';
        const data: string[] = [];
        for (const line of chunk.split('\n')) {
          if (line.startsWith('event:')) ev = line.slice(6).trim();
          else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
        }
        if (!data.length) continue;
        const parsed = JSON.parse(data.join('\n'));
        if (ev === 'error') {
          finished = true;
          throw new ApiFailure(parsed.code ?? 'ERROR', parsed.message ?? '请求失败', parsed.status);
        }
        if (ev === 'done') finished = true;
        onEvent({ event: ev, data: parsed } as T);
      }
    }
  } catch (e) {
    throw networkFailure(e);
  }
  if (!finished) throw new ApiFailure('NETWORK', interrupted);
}

export interface FigureRequestInput {
  extendStem?: boolean;
  previousAnnotations?: Pick<FigureSpec, 'points' | 'items'>;
  parentSpec?: FigureSpec;
  part?: QuestionPart;
  effort?: ReasoningEffort;
  referenceImage?: string;
  referenceKind?: 'parent';
  requestId: string;
  target: 'stem' | 'explanation';
  question: { type: Question['type']; stem: string; options: Question['options']; answer: string; explanation: string; knowledgePoints: string[] };
  subject: string;
  grade: string;
  figureConditions: string;
  instruction: string;
  /** 上一版绘图描述（调整时） */
  previous?: FigureSpec;
}

export interface FigureResponse {
  cannotDraw: boolean;
  reason: string;
  summary: string;
  assumptions: string[];
  spec?: unknown;
  timing?: FigureTiming;
  issues: { level: 'strict' | 'info'; message: string }[];
}

const figurePhases = {
  waiting: '正在等待模型响应…',
  receiving: '正在接收模型输出…',
  checking: '正在校验绘图描述和题目条件…',
  repairing: '首次校验未通过，正在请求模型修正…',
  retrying: '正在重试模型请求…',
};
type FigureEvent =
  | { event: 'progress'; data: { phase: keyof typeof figurePhases; repairing: boolean } }
  | { event: 'done'; data: FigureResponse };

async function requestRuleFigure(url: string, input: unknown, signal: AbortSignal, progress?: (message: string) => void): Promise<FigureResponse> {
  assertNotTutorial();
  try {
    const res = await fetch(url, { method: 'POST', headers: { ...headers(), Accept: 'text/event-stream' }, body: JSON.stringify(input), signal });
    if (!res.ok || !res.body) throw await readError(res);
    // 兼容旧服务端及幂等请求返回的 JSON。
    if (!res.headers.get('content-type')?.includes('text/event-stream')) return await res.json();
    let result: FigureResponse | undefined;
    await readEvents<FigureEvent>(res.body, e => {
      if (e.event === 'done') result = e.data;
      if (e.event === 'progress' && !signal.aborted) {
        progress?.(e.data.repairing && e.data.phase === 'receiving' ? '正在接收修正后的模型输出…' : figurePhases[e.data.phase]);
      }
    }, '绘图连接中断，请重新生成。');
    if (!result) throw new ApiFailure('NETWORK', '未收到完整的绘图结果。');
    return result;
  } catch (e) {
    throw networkFailure(e);
  }
}

export function generateFigure(input: FigureRequestInput, signal: AbortSignal, progress?: (message: string) => void) {
  const question = input.target === 'stem' ? { ...input.question, answer: '', explanation: '' } : input.question;
  return requestRuleFigure('/api/figure', { ...input, question }, signal, progress);
}

export type ImageFigureAspect = '4:3' | '1:1' | '16:9';

export interface ImageFigureRequestInput {
  referenceImage?: string;
  referenceKind?: 'parent';
  requestId: string;
  target: 'stem' | 'explanation';
  question: { type: Question['type']; stem: string; options: Question['options']; answer: string; explanation: string; knowledgePoints: string[] };
  subject: string;
  grade: string;
  figureConditions: string;
  instruction: string;
  aspect?: ImageFigureAspect;
}

export interface ImageFigureResponse {
  imageDataUrl: string;
  prompt: string;
  model: string;
  summary: string;
}

/** AI 生图（生图模型）：调用已配置的图像生成模型，直接返回高清配图。 */
export async function generateImageFigure(input: ImageFigureRequestInput, signal: AbortSignal): Promise<ImageFigureResponse> {
  assertNotTutorial();
  try {
    const res = await fetch('/api/figure/image', { method: 'POST', headers: headers(), body: JSON.stringify(input), signal });
    if (!res.ok) throw await readError(res);
    return (await res.json()) as ImageFigureResponse;
  } catch (e) {
    throw networkFailure(e);
  }
}

/** 手绘转图：发送草图快照与图旁文字，返回绘图描述（同 AI 生图的校验与渲染）。 */
export function generateSketchFigure(input: import('../figures/ai/boardFigure').SketchRequestInput, signal: AbortSignal, progress?: (message: string) => void) {
  return requestRuleFigure('/api/figure/sketch', input, signal, progress);
}

/** 补全知识点：为没有知识点的题目推断 1–4 个（只发题干与选项）。 */
export async function inferKnowledge(
  input: { requestId: string; subject: string; grade: string; known: string[]; questions: { id: string; type: Question['type']; stem: string; options: Question['options'] }[] },
  signal: AbortSignal,
): Promise<{ id: string; knowledgePoints: string[] }[]> {
  assertNotTutorial();
  try {
    const res = await fetch('/api/knowledge', { method: 'POST', headers: headers(), body: JSON.stringify(input), signal });
    if (!res.ok) throw await readError(res);
    return ((await res.json()) as { items: { id: string; knowledgePoints: string[] }[] }).items;
  } catch (e) {
    throw networkFailure(e);
  }
}

/** 把错误码翻译为对老师友好的提示（服务端 message 已是中文，这里只补充操作建议）。 */
export function friendlyHint(code: string): string {
  switch (code) {
    case 'MODEL_NOT_CONFIGURED':
      return '这是部署配置问题，白板功能不受影响。';
    case 'ACCESS_CODE_REQUIRED':
    case 'ACCESS_CODE_INVALID':
      return '请在下方输入体验码。';
    case 'QUOTA_EXCEEDED':
    case 'RATE_LIMITED':
      return '可稍后再试。';
    case 'SCHEMA_INVALID':
      return '可直接重试，或补充说明后再生成。';
    case 'MODEL_TIMEOUT':
    case 'MODEL_IDLE_TIMEOUT':
    case 'JOB_TIMEOUT':
      return '模型太慢：可以重试，或请管理员调大超时（WEDUBOARD_MODEL_TIMEOUT_MS / WEDUBOARD_MODEL_IDLE_TIMEOUT_MS）、换用更快的模型。';
    case 'MODEL_UPSTREAM_CANCELED':
      return '这不是你取消的，是模型网关中断了请求。可以重试；经常出现时请管理员调大网关超时或换用更快的模型。';
    case 'MODEL_OUTPUT_TRUNCATED':
    case 'MODEL_EMPTY_OUTPUT':
      return '模型的输出上限不够（推理模型的思考也计入）：可以重试，或请管理员调大 WEDUBOARD_AI_MAX_TOKENS / WEDUBOARD_AI_REASONING_HEADROOM。';
    default:
      return '';
  }
}
