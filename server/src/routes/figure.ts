// AI 生图：模型输出受约束的绘图描述（FigureSpec，JSON），不是位图、不是代码。
// 后端做结构校验 + 几何求解 + 一致性检查；不合格时把具体错误反馈给模型修复一次（沿用 chatJson 的修复重试）。
// 额度、速率、用量、超时、取消、幂等与识别/出题完全相同。
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { identify } from '../auth.js';
import { aiRouteTimeoutMs, config } from '../config.js';
import { ApiError } from '../errors.js';
import { analyzeFigure, canExtendStem, figureAdditions, localFigure, parseFigureSpec, type FigureSpec, type FigureTiming } from '../figure/index.js';
import { cancelJob, createJob, findByKey, finish, type Job } from '../jobs.js';
import { generateFigureWithImageModel } from '../imageGen.js';
import { describeVisionCapability } from '../harness/modelRouter.js';
import { chatJson, type LlmCtx } from '../llm.js';
import { figureSystem, figureUserText, sketchSystem, sketchUserText } from '../prompts.js';
import { figureOutputSchema, figureRequestSchema, imageFigureRequestSchema, sketchRequestSchema, type FigureOutput, type FigureRequest, type SketchRequest } from '../schemas.js';
import { hitRate } from '../usage.js';
import { checkImageSize, ensureModelConfigured, parseBody } from './common.js';

export interface FigureResult {
  cannotDraw: boolean;
  reason: string;
  summary: string;
  assumptions: string[];
  spec?: FigureSpec;
  timing?: FigureTiming;
  /** 一致性提醒（前端会用同一套代码重新计算） */
  issues: { level: 'strict' | 'info'; message: string }[];
}

function waitForJob(job: Job): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const tick = setInterval(() => {
      if (job.status === 'running') return;
      clearInterval(tick);
      if (job.status === 'done') resolve(job.result);
      else reject(new ApiError('JOB_CANCELLED', '该生图请求已结束，请重新生成。', 409));
    }, 300);
  });
}

/** 同题解析图只增补点和图元。底图坐标、视窗、已有图元始终由服务端保留。 */
function extendFigure(base: FigureSpec, delta: unknown): unknown {
  if (!delta || typeof delta !== 'object') return delta;
  const { points = [], items } = delta as Record<string, unknown>;
  if (!Array.isArray(points) || !Array.isArray(items) || !items.length) return null;
  const ids = new Set(base.points.map(p => p.id));
  const added = points.filter(p => !ids.has(p?.id));
  return { ...base, points: [...base.points, ...added], items: [...base.items, ...items] };
}

export function makeFigureValidator(body?: FigureRequest) {
  const base = body?.extendStem ? parseFigureSpec(body.previous).spec : undefined;
  return (out: FigureOutput, attempt: number): string[] => {
    if (out.cannotDraw) return out.reason.trim() ? [] : ['cannotDraw 为 true 时必须在 reason 中说明原因'];
    if (out.spec === undefined) return ['缺少 spec（或把 cannotDraw 设为 true 并说明原因）'];
    if (base) {
      out.spec = extendFigure(base, out.spec);
      if (!out.spec) return ['请在 spec.items 中给出解析新增的辅助线或标注'];
    }
    const a = analyzeFigure(out.spec, { target: body?.target ?? 'explanation', givenText: body?.question.stem });
    if (a.errors.length) return a.errors.map(e => 'spec.' + e);
    if (base && a.spec && !figureAdditions(base, a.spec))
      return ['请只返回新增的辅助线、箭头、角或文字标注，不能重复原图元、重画装置或用填充遮挡题图。'];
    if (attempt === 0) return a.issues.filter(i => i.level === 'strict').map(i => '图与记号矛盾：' + i.message + '（请修正坐标或构造）');
    return [];
  };
}

// 草图上的标注本身就是条件，不做题干比对。
export function makeSketchValidator() {
  return makeFigureValidator();
}

export async function generateRuleFigure(ctx: LlmCtx, body: FigureRequest | SketchRequest): Promise<FigureResult> {
  const sketch = 'image' in body;
  const image = sketch ? body.image : body.referenceImage;
  const system = sketch ? sketchSystem(body.subject) : figureSystem(body.subject);
  const effort = 'image' in body ? undefined : (body.effort ?? config.ai.figureEffort);
  const out = await chatJson(ctx, {
    role: image ? 'vision' : 'reasoning',
    effort,
    image,
    system,
    userText: sketch ? sketchUserText(body) : figureUserText(body),
    schema: figureOutputSchema,
    schemaName: 'figure_spec',
    validate: sketch ? makeSketchValidator() : makeFigureValidator(body),
  });
  const { cannotDraw, reason, summary, assumptions } = out;
  if (cannotDraw) return { cannotDraw, reason, summary, assumptions, issues: [] };
  const a = analyzeFigure(out.spec, sketch ? { target: 'explanation' } : { target: body.target, givenText: body.question.stem });
  return { cannotDraw, reason: '', summary, assumptions, spec: a.spec, issues: a.issues };
}

async function runFigure(req: FastifyRequest, reply: FastifyReply, body: FigureRequest | SketchRequest, identity: string) {
  const sketch = 'image' in body;
  const key = sketch ? 'sk_' + body.requestId : body.requestId;
  const existing = findByKey(identity, 'figure', key);
  if (existing) return waitForJob(existing);
  if (body.previous !== undefined) {
    const prev = parseFigureSpec(body.previous).spec;
    if (!prev) throw new ApiError('BAD_REQUEST', '上一版绘图描述无效，请直接重新生成。', 400);
    if (!sketch && body.extendStem) {
      if (!canExtendStem(prev)) throw new ApiError('BAD_REQUEST', '数轴和统计图暂不支持在原图上添加解析标注。', 400);
      if (body.previousAnnotations !== undefined) {
        const last = parseFigureSpec(extendFigure(prev, body.previousAnnotations)).spec;
        const additions = last && figureAdditions(prev, last);
        if (!additions) throw new ApiError('BAD_REQUEST', '原解析标注与题图不匹配，请重新生成。', 400);
        body.previousAnnotations = additions;
      }
    }
    body.previous = prev;
  }
  const reference = sketch ? body.image : body.referenceImage;
  checkImageSize(reference);
  const local = !sketch && localFigure(body);
  if (!local) ensureModelConfigured(reference ? 'vision' : 'reasoning');
  if (reference && !describeVisionCapability().supportsVision)
    throw new ApiError('BAD_REQUEST', '当前识图模型无法读取参考图。请改用支持识图的模型，或取消使用参考图。', 400);
  hitRate(identity);
  const job = createJob(identity, 'figure', key, sketch ? key : 'fig_' + key);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    cancelJob(job);
  }, aiRouteTimeoutMs());
  const res = reply.raw;
  const stream = req.headers.accept?.includes('text/event-stream');
  if (stream) {
    reply.hijack();
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no' });
  }
  const ping = stream ? setInterval(() => { if (!res.destroyed) res.write(': ping\n\n'); }, 15000) : undefined;
  res.once('close', () => {
    if (!res.writableFinished) cancelJob(job);
    clearInterval(ping);
  });
  const send = (event: string, data: unknown) => {
    if (stream && !res.destroyed) res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n');
  };
  const timing: FigureTiming = { modelMs: 0, repairMs: 0, checkMs: 0, calls: 0 };
  let bucket: 'modelMs' | 'repairMs' | 'checkMs' = 'checkMs';
  let start = performance.now();
  const measure = () => {
    const now = performance.now();
    timing[bucket] += now - start;
    start = now;
  };
  const onPhase: LlmCtx['onPhase'] = phase => {
    measure();
    if (phase === 'waiting' || phase === 'repairing' || phase === 'retrying') timing.calls++;
    if (phase === 'checking') bucket = 'checkMs';
    if (phase === 'waiting') bucket = 'modelMs';
    if (phase === 'repairing') bucket = 'repairMs';
    send('progress', { phase, repairing: bucket === 'repairMs' });
  };
  try {
    const result: FigureResult = local || await generateRuleFigure({ identity, signal: job.controller.signal, onPhase }, body);
    if (job.controller.signal.aborted) throw new ApiError('JOB_CANCELLED', '已停止绘图。', 499);
    measure();
    result.timing = timing;
    job.result = result;
    finish(job, 'done');
    if (!stream) return result;
    send('done', result);
  } catch (e) {
    measure();
    finish(job, 'failed');
    const err = timedOut ? new ApiError('JOB_TIMEOUT', '规则绘图超时，请重试。', 504) : e;
    if (!stream) throw err;
    const failure = err instanceof ApiError ? err : new ApiError('INTERNAL', '规则绘图失败。', 500);
    send('error', { code: failure.code, message: failure.message, status: failure.status });
  } finally {
    clearInterval(ping);
    clearTimeout(timer);
    if (stream && !res.destroyed) res.end();
    req.log.info({ timing, status: job.status }, 'figure timing');
  }
}

export function registerFigure(app: FastifyInstance) {
  app.post('/api/figure/sketch', async (req, reply) => {
    const identity = identify(req);
    return runFigure(req, reply, parseBody(sketchRequestSchema, req.body), identity);
  });

  app.post('/api/figure', async (req, reply) => {
    const identity = identify(req);
    const body = parseBody(figureRequestSchema, req.body);
    if (body.parentSpec !== undefined) {
      const spec = parseFigureSpec(body.parentSpec).spec;
      if (!spec || body.referenceKind !== 'parent' || body.referenceImage)
        throw new ApiError('BAD_REQUEST', '父图绘图描述无效，请重新选择父图。', 400);
      body.parentSpec = spec;
    }
    if (body.referenceKind === 'parent' && !body.referenceImage && !body.parentSpec)
      throw new ApiError('BAD_REQUEST', '未收到父图，请重新选择。', 400);
    if (body.extendStem && (body.target !== 'explanation' || !body.previous || body.referenceImage || body.parentSpec))
      throw new ApiError('BAD_REQUEST', '只能在同题的规则题图上补充解析。', 400);
    if (!body.extendStem && body.previousAnnotations !== undefined)
      throw new ApiError('BAD_REQUEST', '调整解析标注需要本题的规则题图。', 400);
    return runFigure(req, reply, body, identity);
  });

  app.post('/api/figure/image', async (req, reply) => {
    const identity = identify(req);
    const body = parseBody(imageFigureRequestSchema, req.body);
    if (body.referenceKind === 'parent' && !body.referenceImage)
      throw new ApiError('BAD_REQUEST', '未收到父图，请重新选择。', 400);
    checkImageSize(body.referenceImage);
    const existing = findByKey(identity, 'figure', `img_${body.requestId}`);
    if (existing) return waitForJob(existing);

    hitRate(identity);
    const job = createJob(identity, 'figure', `img_${body.requestId}`, `img_${body.requestId}`);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      cancelJob(job);
    }, Math.max(aiRouteTimeoutMs(), 90_000));
    reply.raw.on('close', () => {
      if (!reply.raw.writableFinished) cancelJob(job);
    });

    try {
      const result = await generateFigureWithImageModel({ identity, signal: job.controller.signal }, body);
      job.result = result;
      finish(job, 'done');
      return result;
    } catch (e) {
      finish(job, 'failed');
      if (timedOut) throw new ApiError('JOB_TIMEOUT', '生图模型响应超时，请重试。', 504);
      throw e;
    } finally {
      clearTimeout(timer);
    }
  });
}
