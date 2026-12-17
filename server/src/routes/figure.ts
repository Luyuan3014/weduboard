// AI 生图：模型输出受约束的绘图描述（FigureSpec，JSON），不是位图、不是代码。
// 后端做结构校验 + 几何求解 + 一致性检查；不合格时把具体错误反馈给模型修复一次（沿用 chatJson 的修复重试）。
// 额度、速率、用量、超时、取消、幂等与识别/出题完全相同。
import type { FastifyInstance } from 'fastify';
import { identify } from '../auth.js';
import { aiRouteTimeoutMs, config } from '../config.js';
import { ApiError } from '../errors.js';
import { analyzeFigure, parseFigureSpec, type FigureSpec } from '../figure/index.js';
import { cancelJob, createJob, findByKey, finish, type Job } from '../jobs.js';
import { generateFigureWithImageModel } from '../imageGen.js';
import { describeVisionCapability } from '../harness/modelRouter.js';
import { chatJson } from '../llm.js';
import { figureSystem, figureUserText, sketchSystem, sketchUserText } from '../prompts.js';
import { figureOutputSchema, figureRequestSchema, imageFigureRequestSchema, sketchRequestSchema, type FigureOutput, type FigureRequest } from '../schemas.js';
import { hitRate } from '../usage.js';
import { checkImageSize, ensureModelConfigured, parseBody } from './common.js';

export interface FigureResult {
  cannotDraw: boolean;
  reason: string;
  summary: string;
  assumptions: string[];
  spec?: FigureSpec;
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

export function givenTextOf(q: FigureRequest['question']): string {
  return q.stem;
}

/**
 * 模型输出的业务校验（attempt 由 chatJson 传入，与 JSON 是否解析成功无关）。第一次：结构/几何错误与「记号与几何矛盾」都反馈给模型修正；
 * 第二次：只拦结构/几何错误，矛盾降级为提醒交给老师（避免为细节丢弃整张图）。
 */
export function makeFigureValidator(body: FigureRequest) {
  return (out: FigureOutput, attempt: number): string[] => {
    if (out.cannotDraw) return out.reason.trim() ? [] : ['cannotDraw 为 true 时必须在 reason 中说明原因'];
    if (out.spec === undefined) return ['缺少 spec（或把 cannotDraw 设为 true 并说明原因）'];
    const a = analyzeFigure(out.spec, { target: body.target, givenText: givenTextOf(body.question) });
    if (a.errors.length) return a.errors.map((e) => `spec.${e}`);
    if (attempt === 0) {
      const strict = a.issues.filter((i) => i.level === 'strict').map((i) => `图与记号矛盾：${i.message}（请修正坐标或构造，使记号真正成立）`);
      if (strict.length) return strict;
    }
    return [];
  };
}

/**
 * 手绘转图的校验：结构 / 几何错误一律反馈给模型修正；记号与几何矛盾（如直角符号处不是 90°）第一次也要求修正。
 * 没有「题干」可比对数值（草图上的标注本身就是条件），所以按解析图规则检查（不查「题图出现题干没有的数值」）。
 */
export function makeSketchValidator() {
  return (out: FigureOutput, attempt: number): string[] => {
    if (out.cannotDraw) return out.reason.trim() ? [] : ['cannotDraw 为 true 时必须在 reason 中说明原因'];
    if (out.spec === undefined) return ['缺少 spec（或把 cannotDraw 设为 true 并说明原因）'];
    const a = analyzeFigure(out.spec, { target: 'explanation' });
    if (a.errors.length) return a.errors.map((e) => `spec.${e}`);
    if (attempt === 0) {
      const strict = a.issues.filter((i) => i.level === 'strict').map((i) => `图与记号矛盾：${i.message}（草图上画了这个记号，请修正坐标使它真正成立）`);
      if (strict.length) return strict;
    }
    return [];
  };
}

export function registerFigure(app: FastifyInstance) {
  app.post('/api/figure/sketch', async (req, reply) => {
    ensureModelConfigured('vision');
    const identity = identify(req);
    const body = parseBody(sketchRequestSchema, req.body);
    checkImageSize(body.image);
    if (body.previous !== undefined && !parseFigureSpec(body.previous).spec)
      throw new ApiError('BAD_REQUEST', '上一版绘图描述无效，请直接重新生成。', 400);
    const existing = findByKey(identity, 'figure', `sk_${body.requestId}`);
    if (existing) return waitForJob(existing);
    hitRate(identity);
    const job = createJob(identity, 'figure', `sk_${body.requestId}`, `sk_${body.requestId}`);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      cancelJob(job);
    }, aiRouteTimeoutMs());
    reply.raw.on('close', () => {
      if (!reply.raw.writableFinished) cancelJob(job);
    });
    try {
      const out = await chatJson(
        { identity, signal: job.controller.signal },
        { role: 'vision', system: sketchSystem(body.subject), userText: sketchUserText(body), image: body.image, schema: figureOutputSchema, schemaName: 'figure_spec', validate: makeSketchValidator() },
      );
      let result: FigureResult;
      if (out.cannotDraw) result = { cannotDraw: true, reason: out.reason, summary: out.summary, assumptions: out.assumptions, issues: [] };
      else {
        const a = analyzeFigure(out.spec, { target: 'explanation' });
        result = { cannotDraw: false, reason: '', summary: out.summary, assumptions: out.assumptions, spec: a.spec, issues: a.issues };
      }
      job.result = result;
      finish(job, 'done');
      return result;
    } catch (e) {
      finish(job, 'failed');
      if (timedOut) throw new ApiError('JOB_TIMEOUT', '手绘转图超时，请重试。', 504);
      throw e;
    } finally {
      clearTimeout(timer);
    }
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
    const role = body.referenceImage ? 'vision' : 'reasoning';
    ensureModelConfigured(role);
    checkImageSize(body.referenceImage);
    if (body.referenceImage && !describeVisionCapability().supportsVision)
      throw new ApiError('BAD_REQUEST', '当前识图模型无法读取参考图。请改用支持识图的模型，或取消使用参考图。', 400);
    if (body.previous !== undefined && !parseFigureSpec(body.previous).spec)
      throw new ApiError('BAD_REQUEST', '上一版绘图描述无效，请直接重新生成。', 400);

    const existing = findByKey(identity, 'figure', body.requestId);
    if (existing) return waitForJob(existing);

    hitRate(identity);
    const job = createJob(identity, 'figure', body.requestId, `fig_${body.requestId}`);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      cancelJob(job);
    }, aiRouteTimeoutMs());
    reply.raw.on('close', () => {
      if (!reply.raw.writableFinished) cancelJob(job);
    });

    try {
      const out = await chatJson(
        { identity, signal: job.controller.signal },
        { role, image: body.referenceImage, system: figureSystem(body.subject), userText: figureUserText(body), schema: figureOutputSchema, schemaName: 'figure_spec', validate: makeFigureValidator(body) },
      );
      let result: FigureResult;
      if (out.cannotDraw) result = { cannotDraw: true, reason: out.reason, summary: out.summary, assumptions: out.assumptions, issues: [] };
      else {
        const a = analyzeFigure(out.spec, { target: body.target, givenText: givenTextOf(body.question) });
        result = { cannotDraw: false, reason: '', summary: out.summary, assumptions: out.assumptions, spec: a.spec, issues: a.issues };
      }
      job.result = result;
      finish(job, 'done');
      return result;
    } catch (e) {
      finish(job, 'failed');
      if (timedOut) throw new ApiError('JOB_TIMEOUT', '生图超时，请重试。', 504);
      throw e;
    } finally {
      clearTimeout(timer);
    }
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
