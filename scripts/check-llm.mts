// 模型调用适配器（server/src/llm.ts）的验证：本机起一个假的 OpenAI 兼容服务，不调用任何真实模型、不联网。
// 覆盖：流式解析（分段数组、思考增量、<think>）、空闲超时与重试、首字慢但在限度内成功、499/5xx/Retry-After 重试、
// 我们自己取消时不重试且上游连接被关闭、finish_reason = length 放大重试与截断提示、空输出、400 参数回退并记住、
// 非流式与「网关忽略 stream」、网络中断重试。用法：npm run check:llm
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';

const srv = (p: string) => new URL(`../server/src/${p}`, import.meta.url).href;
let n = 0;
const ok = (name: string) => console.log(`✔ ${++n}. ${name}`);

const { config, parseTemperature, parseReasoningEffort, aiRouteTimeoutMs } = await import(srv('config.ts'));
const L = await import(srv('llm.ts'));

// ---------------- 假服务 ----------------
type Body = Record<string, unknown> & { model: string; stream?: boolean; max_tokens?: number; temperature?: number };
const seen: { model: string; body: Body; closedEarly: boolean }[] = [];
const count = new Map<string, number>();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sse = (res: ServerResponse) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  return {
    chunk: (delta: Record<string, unknown>, finish: string | null = null) => res.write(`data: ${JSON.stringify({ object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`),
    raw: (s: string) => res.write(s),
    end: (usage = true) => {
      if (usage) res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    },
  };
};
const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
};
const full = (res: ServerResponse, content: unknown, finish = 'stop', extra: Record<string, unknown> = {}) =>
  json(res, 200, { choices: [{ index: 0, message: { role: 'assistant', content, ...extra }, finish_reason: finish }], usage: { prompt_tokens: 3, completion_tokens: 4 } });

async function handle(req: IncomingMessage, res: ServerResponse) {
  let raw = '';
  for await (const c of req) raw += c;
  const body = JSON.parse(raw) as Body;
  const rec = { model: body.model, body, closedEarly: false };
  seen.push(rec);
  res.on('close', () => {
    if (!res.writableFinished) rec.closedEarly = true;
  });
  const k = (count.get(body.model) ?? 0) + 1;
  count.set(body.model, k);
  const ok = (v: unknown = { a: 1 }) => {
    if (body.stream) {
      const s = sse(res);
      s.chunk({ role: 'assistant', content: '' });
      s.chunk({ content: JSON.stringify(v) }, 'stop');
      s.end();
    } else full(res, JSON.stringify(v));
  };
  switch (body.model) {
    case 'rule-figure':
      return ok({ spec: { version: 1, kind: 'geometry', points: [{ id:'A', at:[0,0] }, { id:'B', at:[5,0] }],
        items: [{ type:'segment', from:'A', to:'B', label: k === 1 ? '5' : '?' }] } });
    case 'projectile':
      return ok({ spec: { points: [{ id:'QA', at: k === 2 ? [5,0] : [2,1], dot:'solid' }],
        items: [{ type:'segment', from:'F', to:'QA', label:'x_A', arrow:'end' }] } });
    case 'stream-basic': {
      const s = sse(res);
      s.raw(': keep-alive\n\n');
      s.chunk({ role: 'assistant', reasoning_content: '先想一想……' });
      s.chunk({ reasoning: '再想一想' });
      s.chunk({ content: [{ type: 'thinking', thinking: '不能出现在结果里' }, { type: 'text', text: '{"a":' }] });
      s.raw(`event: message\nid: 7\ndata: ${JSON.stringify({ choices: [{ delta: { content: '1, "s": "多行\\n' } }] })}\n\n`);
      s.chunk({ content: '中文"}' }, 'stop');
      return s.end();
    }
    case 'think-inline': {
      const s = sse(res);
      s.chunk({ content: '<think>推理过程 {"wrong":true}</think>' });
      s.chunk({ content: '{"a":3}' }, 'stop');
      return s.end(false);
    }
    case 'slow-first': {
      // 首字很慢（思考 + 心跳），但每次间隔都小于空闲上限 → 成功
      await sleep(250);
      const s = sse(res);
      for (let i = 0; i < 6; i++) {
        await sleep(200);
        s.chunk(i % 2 ? { reasoning_content: '…' } : {});
        if (i === 3) s.raw(': ping\n\n');
      }
      s.chunk({ content: '{"a":4}' }, 'stop');
      return s.end();
    }
    case 'idle-once': {
      const s = sse(res);
      s.chunk({ content: '{"a":' });
      if (k === 1) return; // 卡住不动（空闲超时 → 重试）
      s.chunk({ content: '5}' }, 'stop');
      return s.end();
    }
    case 'idle-always': {
      sse(res).chunk({ content: '{' });
      return;
    }
    case '499-once':
      if (k === 1) return json(res, 499, { error: { message: 'the agent canceled the request' } });
      return ok({ a: 6 });
    case '499-always':
      return json(res, 499, { error: { message: 'the agent canceled the request' } });
    case '503-retry-after':
      if (k === 1) return json(res, 503, { error: { message: 'overloaded' } }, { 'Retry-After': '0' });
      return ok({ a: 7 });
    case '404':
      return json(res, 404, { error: { message: 'model not found' } });
    case 'slow-forever': {
      const s = sse(res);
      const t = setInterval(() => s.chunk({ reasoning_content: '…' }), 50);
      res.on('close', () => clearInterval(t));
      return;
    }
    case 'length-once': {
      const s = sse(res);
      if (k === 1) {
        s.chunk({ content: '{"a": "很长' }, 'length');
        return s.end();
      }
      s.chunk({ content: '{"a":8}' }, 'stop');
      return s.end();
    }
    case 'length-ok': {
      const s = sse(res);
      s.chunk({ content: '{"a":9}' }, 'length');
      return s.end();
    }
    case 'length-always': {
      const s = sse(res);
      s.chunk({ reasoning_content: '一直在想' });
      s.chunk({ content: '{"a": "' }, 'length');
      return s.end();
    }
    case 'empty-once': {
      if (k === 1) {
        const s = sse(res);
        s.chunk({ reasoning_content: '只想不说' });
        s.chunk({ content: '' }, 'stop');
        return s.end();
      }
      return ok({ a: 10 });
    }
    case 'empty-always': {
      const s = sse(res);
      s.chunk({ content: '' }, 'stop');
      return s.end();
    }
    case 'reject-temperature':
      if (body.temperature !== undefined) return json(res, 400, { error: { message: "Unsupported parameter: 'temperature' is not supported with this model." } });
      return ok({ a: 11 });
    case 'reject-stream-options':
      if (body.stream_options) return json(res, 400, { error: { message: 'Unknown field stream_options' } });
      return ok({ a: 12 });
    case 'reject-response-format':
      if (body.response_format) return json(res, 400, { error: { message: 'response_format json_object is not supported' } });
      return ok({ a: 13 });
    case 'reject-max-tokens':
      if (body.max_tokens !== undefined) return json(res, 400, { error: { message: "Unsupported parameter: 'max_tokens'. Use 'max_completion_tokens' instead." } });
      return ok({ a: 14 });
    case 'reject-stream':
      if (body.stream) return json(res, 400, { error: { message: 'stream mode is not supported for this model' } });
      return ok({ a: 15 });
    case 'reject-reasoning-effort':
      if (body.reasoning_effort !== undefined) return json(res, 400, { error: { message: "Unsupported parameter: 'reasoning_effort' is not supported with this model." } });
      return ok({ a: 20 });
    case 'reject-prompt-cache-key':
      if (body.prompt_cache_key !== undefined) return json(res, 400, { error: { message: "Unsupported parameter: 'prompt_cache_key' is not supported with this model." } });
      return ok({ a: 23 });
    case 'effort-up-to-high':
      if (typeof body.reasoning_effort === 'string' && ['xhigh', 'max', 'ultra'].includes(body.reasoning_effort))
        return json(res, 400, { error: { message: `Invalid value: '${body.reasoning_effort}'. Supported values are: 'low', 'medium', 'high', 'none'.` } });
      return ok({ a: 21 });
    case 'effort-invalid-value-only':
      if (body.reasoning_effort !== undefined)
        return json(res, 400, { error: { message: `Invalid value: '${String(body.reasoning_effort)}'. Supported values are: 'low', 'medium', 'high'.` } });
      return ok({ a: 22 });
    case 'ignore-stream':
      return full(res, [{ type: 'reasoning', text: '想' }, { type: 'text', text: '{"a":16}' }], 'stop', { reasoning_content: '…' });
    case 'nonstream-typed':
      return full(res, [{ type: 'thinking', thinking: 'x' }, { type: 'output_text', text: '{"a":17}' }], 'stop', { reasoning_content: '思考' });
    case 'reset-once':
      if (k === 1) {
        const s = sse(res);
        s.chunk({ content: '{"a"' });
        await sleep(30);
        req.socket.destroy();
        return;
      }
      return ok({ a: 18 });
    case 'sse-error-once':
      if (k === 1) {
        const s = sse(res);
        s.raw(`data: ${JSON.stringify({ error: { message: 'upstream request canceled', code: 499 } })}\n\n`);
        return s.end(false);
      }
      return ok({ a: 19 });
    case 'bad-400':
      return json(res, 400, { error: { message: 'messages: invalid' } });
    default:
      return ok();
  }
}

const server = createServer((req, res) => void handle(req, res).catch((e) => (console.error(e), res.destroy())));
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const port = (server.address() as AddressInfo).port;

// 小时间尺度的配置（真实默认值见 config.ts）
Object.assign(config.ai, {
  baseUrl: `http://127.0.0.1:${port}/v1`,
  apiKey: 'test-key',
  stream: true,
  streamUsage: true,
  responseFormat: 'json_object',
  temperature: 0.4,
  maxTokensParam: 'max_tokens',
  modelTimeoutMs: 3000,
  idleTimeoutMs: 500,
  retries: 2,
  retryBaseMs: 10,
  maxTokens: 1000,
  minTokens: 500,
  reasoningHeadroom: 0,
  reasoningEffort: 'auto',
  maxTokensCap: 8000,
});
Object.assign(config.limits, { modelCallsPerCodeDaily: 1e6, modelCallsGlobalDaily: 1e6, tokensGlobalDaily: 1e9, requestsPerMinute: 1e6 });
const schema = z.object({ a: z.number() }).passthrough();
const call = (model: string, signal = new AbortController().signal, maxTokens?: number) => {
  config.ai.model = model;
  return L.chatJson({ identity: 'check-llm', signal }, { system: 's', userText: 'u', schema, schemaName: 't', maxTokens });
};
const fails = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e as { code: string; message: string; status: number };
  }
  throw new Error('应当失败');
};
const reqs = (model: string) => seen.filter((s) => s.model === model);

try {
  {
    const { probeModelEndpoint, PROVIDER_PRESETS } = await import(srv('harness/modelRouter.ts'));
    const { baseUrl } = PROVIDER_PRESETS.find((p: { id: string }) => p.id === 'opencode-go');
    const originalFetch = globalThis.fetch;
    const originalBase = config.ai.baseUrl;
    const sessions: (string | null)[] = [];
    const probe = { baseUrl, apiKey: 'test-key', model: 'glm-5.3' };
    try {
      config.ai.baseUrl = baseUrl;
      globalThis.fetch = async (_url, init) => {
        const headers = new Headers(init?.headers);
        sessions.push(headers.get('x-opencode-session'));
        if (sessions.length === 5) {
          return Response.json({ error: { message: 'Every provider serving this model trains on request data.' } }, { status: 400 });
        }
        if (sessions.length === 2) return Response.json({}, { status: 503 });
        const content = sessions.length === 3 ? '{}' : '{"a":1}';
        return Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }] });
      };
      assert.equal((await probeModelEndpoint(probe)).ok, true);
      assert.deepEqual(await call(probe.model), { a: 1 });
      assert.equal(sessions.length, 4);
      assert.ok(sessions.every(Boolean));
      assert.notEqual(sessions[0], sessions[1]);
      assert.equal(new Set(sessions.slice(1)).size, 1, '重试与 JSON 修复必须沿用会话 ID');
      assert.match((await probeModelEndpoint(probe)).error, /工作区隐私设置/);
      await probeModelEndpoint({ ...probe, baseUrl: originalBase });
      assert.equal(sessions.at(-1), null);
    } finally {
      globalThis.fetch = originalFetch;
      config.ai.baseUrl = originalBase;
    }
    ok('OpenCode Go 探测与推理会话隔离、重试复用、隐私限制提示及其他网关隔离');
  }
  {
    const { startModelActivity, subscribeModelActivity } = await import(srv('modelActivity.ts'));
    const snapshots: { model: string; concurrent: number; phase: string; speed: number | null; estimated: boolean }[] = [];
    const unsubscribe = subscribeModelActivity('check-llm', (event) => {
      if (event) snapshots.push({ ...event });
    });
    const other = startModelActivity('other', 'private-model');
    other.finish(true);
    assert.equal(snapshots.length, 0);
    const first = startModelActivity('check-llm', 'vision');
    first.delta('private-content');
    await sleep(550);
    assert.equal(snapshots.at(-1)?.estimated, true);
    assert.ok((snapshots.at(-1)?.speed ?? 0) > 0);
    const second = startModelActivity('check-llm', 'image', true);
    assert.equal(snapshots.at(-1)?.concurrent, 2);
    assert.equal(snapshots.at(-1)?.model, 'image');
    second.finish(false);
    assert.equal(snapshots.at(-1)?.model, 'vision');
    assert.equal(snapshots.at(-1)?.concurrent, 1);
    first.usage({ completion_tokens: 50 });
    first.finish(true);
    assert.equal(snapshots.at(-1)?.estimated, false);
    assert.equal(snapshots.at(-1)?.phase, 'done');
    assert.equal(snapshots.at(-1)?.concurrent, 0);
    assert.ok(!JSON.stringify(snapshots).includes('private-content'));
    await call('activity-check');
    assert.equal(snapshots.at(-1)?.model, 'activity-check');
    assert.equal(snapshots.at(-1)?.phase, 'done');
    assert.equal(snapshots.at(-1)?.estimated, false);
    assert.ok((snapshots.at(-1)?.speed ?? 0) > 0);
    unsubscribe();
    ok('实时模型状态、身份隔离、并发回切、流式速度估算与最终用量校准');
  }
  // ====================== 流式解析 ======================
  {
    L.resetLlmCompat();
    const r = await call('stream-basic');
    assert.deepEqual(r, { a: 1, s: '多行\n中文' }, '分段数组只取文本段，思考段与 reasoning 增量不进结果；多字段事件');
    const b = reqs('stream-basic')[0].body;
    assert.equal(b.stream, true);
    assert.deepEqual(b.stream_options, { include_usage: true });
    assert.equal(b.max_tokens, 1000);
    assert.deepEqual(b.response_format, { type: 'json_object' });
    assert.deepEqual(await call('think-inline'), { a: 3 }, '正文里的 <think>…</think> 被去掉');
    assert.equal(L.contentText([{ type: 'thinking', thinking: 'x' }, { type: 'text', text: 'A' }, 'B', { text: 'C' }, { type: 'image_url' }]), 'ABC');
    assert.equal(L.contentText(null), '');
    assert.equal(L.stripThinking('<thinking>a</thinking> {"x":1}'), '{"x":1}');
    ok('流式解析：chat.completion.chunk、心跳注释与 event/id 字段、思考增量（reasoning_content / reasoning / thinking 段）不进结果、分段数组拼文本、<think> 去掉；请求带 stream 与 stream_options.include_usage');
  }

  // ====================== 首字慢 / 空闲超时 ======================
  {
    const t0 = Date.now();
    assert.deepEqual(await call('slow-first'), { a: 4 });
    assert.ok(Date.now() - t0 > 900, '总耗时超过空闲上限，但每段间隔都在限度内 → 成功');
    assert.equal(reqs('slow-first').length, 1, '不重试');
    assert.deepEqual(await call('idle-once'), { a: 5 });
    assert.equal(reqs('idle-once').length, 2, '卡住 → 空闲超时 → 重试成功');
    assert.ok(reqs('idle-once')[0].closedEarly, '卡住的那次连接被我们关闭（不泄漏）');
    const e = await fails(call('idle-always'));
    assert.equal(e.code, 'MODEL_IDLE_TIMEOUT');
    assert.match(e.message, /WEDUBOARD_MODEL_IDLE_TIMEOUT_MS/);
    assert.match(e.message, /重试 2 次/);
    assert.equal(reqs('idle-always').length, 3, '首次 + 2 次重试');
    // 总时长上限：一直有思考输出但始终不完成
    config.ai.modelTimeoutMs = 600;
    const e2 = await fails(call('slow-forever'));
    assert.equal(e2.code, 'MODEL_TIMEOUT', '总时长到了：我们主动停止');
    assert.match(e2.message, /主动停止.*WEDUBOARD_MODEL_TIMEOUT_MS/);
    assert.equal(reqs('slow-forever').length, 1, '总时长超时不重试（重试只会更久）');
    config.ai.modelTimeoutMs = 3000;
    ok('超时：首字慢（思考 / 心跳持续到达）在限度内成功；卡住触发空闲超时并重试、旧连接被关闭；一直不完成触发总时长上限（不重试）；错误信息指明对应的环境变量');
  }

  // ====================== 上游错误重试 ======================
  {
    assert.deepEqual(await call('499-once'), { a: 6 });
    assert.equal(reqs('499-once').length, 2, '499 可重试');
    const e = await fails(call('499-always'));
    assert.equal(e.code, 'MODEL_UPSTREAM_CANCELED');
    assert.match(e.message, /模型网关取消了请求（HTTP 499：the agent canceled the request）/);
    assert.match(e.message, /这不是你取消的/);
    assert.equal(reqs('499-always').length, 3);
    const t0 = Date.now();
    assert.deepEqual(await call('503-retry-after'), { a: 7 });
    assert.ok(Date.now() - t0 < 1000, 'Retry-After: 0 立即重试');
    const e404 = await fails(call('404'));
    assert.equal(reqs('404').length, 1, '404 不重试');
    assert.match(e404.message, /HTTP 404.*model not found/);
    assert.deepEqual(await call('reset-once'), { a: 18 });
    assert.equal(reqs('reset-once').length, 2, '连接被重置（流未完成）→ 重试');
    assert.deepEqual(await call('sse-error-once'), { a: 19 });
    assert.equal(reqs('sse-error-once').length, 2, '流里的 error 事件（canceled）→ 重试');
    const eb = await fails(call('bad-400'));
    assert.equal(reqs('bad-400').length, 1, '无法识别的 400 不重试');
    assert.match(eb.message, /HTTP 400/);
    assert.equal(L.parseRetryAfter('3'), 3000);
    assert.equal(L.parseRetryAfter('999'), 30_000, '最多等 30 秒');
    assert.equal(L.parseRetryAfter(new Date(Date.now() + 5000).toUTCString()) !== null, true);
    assert.equal(L.parseRetryAfter('soon'), null);
    ok('重试：上游 499（「the agent canceled the request」）、503 + Retry-After、连接重置、流内 error 事件都退避重试（有上限）；404 与无法识别的 400 不重试；最终错误区分「网关取消」与其他错误');
  }

  // ====================== 我们自己取消 ======================
  {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 150);
    const t0 = Date.now();
    const e = await fails(call('slow-forever', ac.signal));
    assert.equal(e.code, 'JOB_CANCELLED');
    assert.match(e.message, /已取消/);
    assert.ok(Date.now() - t0 < 1000, '立即结束');
    await sleep(50);
    const r = reqs('slow-forever');
    assert.equal(r.length, 2, '没有重试（之前 1 次 + 这次 1 次）');
    assert.ok(r[1].closedEarly, '上游连接被关闭（不泄漏）');
    const pre = new AbortController();
    pre.abort();
    assert.equal((await fails(call('stream-basic', pre.signal))).code, 'JOB_CANCELLED');
    assert.equal(reqs('stream-basic').length, 1, '已取消时不发请求');
    // 重试等待中被取消
    const ac2 = new AbortController();
    config.ai.retryBaseMs = 2000;
    setTimeout(() => ac2.abort(), 100);
    const e3 = await fails(call('499-always', ac2.signal));
    assert.equal(e3.code, 'JOB_CANCELLED', '退避等待中取消 → 不再重试');
    config.ai.retryBaseMs = 10;
    ok('我们自己取消（用户取消、断开、任务超时）：立即停止、绝不重试、上游连接被关闭、错误码 JOB_CANCELLED 与上游取消区分；退避等待中取消同样生效');
  }

  // ====================== 截断与空输出 ======================
  {
    assert.deepEqual(await call('length-once', undefined, 600), { a: 8 });
    const lr = reqs('length-once');
    assert.equal(lr.length, 2);
    assert.equal(lr[1].body.max_tokens, (lr[0].body.max_tokens as number) * 2, '截断 → 放大 max_tokens 重试');
    assert.deepEqual(await call('length-ok'), { a: 9 }, 'finish_reason = length 但 JSON 已完整：照用');
    assert.equal(reqs('length-ok').length, 1);
    const e = await fails(call('length-always'));
    assert.equal(e.code, 'MODEL_OUTPUT_TRUNCATED');
    assert.match(e.message, /WEDUBOARD_AI_MAX_TOKENS/);
    assert.match(e.message, /思考/);
    assert.deepEqual(await call('empty-once'), { a: 10 });
    assert.equal(reqs('empty-once').length, 2);
    assert.equal((await fails(call('empty-always'))).code, 'MODEL_EMPTY_OUTPUT');
    // 上限：下限抬高、思考余量、天花板
    assert.equal(L.effectiveMaxTokens(100), 500, '小于下限 → 抬到 WEDUBOARD_AI_MIN_TOKENS');
    assert.equal(L.effectiveMaxTokens(undefined), 1000);
    config.ai.reasoningHeadroom = 4000;
    assert.equal(L.effectiveMaxTokens(1500), 5500, '加思考余量');
    assert.equal(L.effectiveMaxTokens(6000), 8000, '不超过天花板');
    config.ai.reasoningHeadroom = 0;
    ok('输出上限：finish_reason = length 时 JSON 完整照用、否则放大一次重试、仍截断给出明确提示（含思考占用）；空输出重试一次再报错；下限、思考余量与天花板');
  }

  // ====================== 400 参数回退 ======================
  {
    for (const [model, key, field] of [
      ['reject-temperature', 'temperature', 'temperature'],
      ['reject-stream-options', 'streamOptions', 'stream_options'],
      ['reject-response-format', 'responseFormat', 'response_format'],
    ] as const) {
      L.resetLlmCompat();
      assert.ok((await call(model)).a > 10, model);
      const r = reqs(model);
      assert.equal(r.length, 2, `${model}：去掉参数立即重试`);
      assert.ok(field in r[0].body && !(field in r[1].body));
      assert.equal(L.llmCompat()[key], false, '记住（本进程）');
      await call('default-ok');
      assert.ok(!(field in seen.at(-1)!.body), '之后的调用不再发送');
    }
    L.resetLlmCompat();
    await call('reject-max-tokens');
    const mt = reqs('reject-max-tokens');
    assert.ok(mt[1].body.max_completion_tokens === mt[0].body.max_tokens && !('max_tokens' in mt[1].body), 'max_tokens → max_completion_tokens');
    L.resetLlmCompat();
    assert.deepEqual(await call('reject-stream'), { a: 15 });
    assert.equal(reqs('reject-stream')[1].body.stream, undefined, '不支持流式 → 改非流式');
    assert.equal(L.llmCompat().stream, false);
    L.resetLlmCompat();
    // 配置：不发送 temperature
    assert.equal(parseTemperature('none'), null);
    assert.equal(parseTemperature('omit'), null);
    assert.equal(parseTemperature(''), 0.4);
    assert.equal(parseTemperature('0'), 0, '0 是合法温度');
    assert.equal(parseTemperature('abc'), 0.4);
    config.ai.temperature = null;
    L.resetLlmCompat();
    await call('default-ok');
    assert.ok(!('temperature' in seen.at(-1)!.body), 'WEDUBOARD_AI_TEMPERATURE=none → 不发送');
    config.ai.temperature = 0.4;
    L.resetLlmCompat();
    assert.equal(L.rejectedParam('something else', { temperature: 1 }), null);
    const callWithKey = (model: string) => {
      config.ai.model = model;
      return L.chatJson({ identity: 'check-llm', signal: new AbortController().signal }, { system: 's', userText: 'u', schema, schemaName: 't', sessionKey: 'fig_stable_key' });
    };
    L.resetLlmCompat();
    assert.deepEqual(await callWithKey('default-ok'), { a: 1 });
    assert.equal(seen.at(-1)!.body.prompt_cache_key, 'fig_stable_key', '稳定会话键作为 prompt_cache_key 发送，供代理复用会话与前缀缓存');
    assert.deepEqual(await callWithKey('reject-prompt-cache-key'), { a: 23 });
    const pk = reqs('reject-prompt-cache-key');
    assert.equal(pk.length, 2);
    assert.equal(pk[0].body.prompt_cache_key, 'fig_stable_key');
    assert.ok(!('prompt_cache_key' in pk[1].body), '上游不支持 prompt_cache_key → 去掉后立即重试');
    assert.equal(L.llmCompat().promptCacheKey, false, '记住（本进程）');
    L.resetLlmCompat();
    ok('参数回退：上游 400 拒绝 temperature / stream_options / response_format / max_tokens / stream 时去掉或换写法立即重试并记住；WEDUBOARD_AI_TEMPERATURE=none 不发送（0 仍合法）');
  }

  // ====================== 思考强度（reasoning_effort） ======================
  {
    assert.equal(parseReasoningEffort(' HIGH '), 'high');
    assert.equal(parseReasoningEffort('none'), 'none');
    assert.equal(parseReasoningEffort('xhigh'), 'xhigh');
    assert.equal(parseReasoningEffort('max'), 'max');
    assert.equal(parseReasoningEffort('ultra'), 'ultra');
    assert.equal(parseReasoningEffort(''), 'auto');
    assert.equal(parseReasoningEffort('bogus'), 'auto', '非法取值回退为 auto');
    assert.equal(L.resolveEffort('ultra', []), 'ultra');
    assert.equal(L.resolveEffort('ultra', ['ultra', 'max']), 'xhigh', '被拒档位向下一档降级');
    assert.equal(L.resolveEffort('medium', ['ultra']), 'medium', '未被拒的低档位不受影响');
    assert.equal(L.resolveEffort('low', ['low', 'none']), 'auto', '降到 auto 表示不发送');
    assert.equal(L.isEffortParamRejection("Unsupported parameter: 'reasoning_effort' is not supported with this model."), true);
    assert.equal(L.isEffortParamRejection("Invalid value: 'xhigh'. Supported values are: 'low', 'medium', 'high'."), false);
    assert.equal(L.rejectedParam("Invalid value: 'ultra'. Supported values are: 'low', 'medium', 'high'.", { reasoning_effort: 'ultra' }), 'reasoningEffort', '不点名参数的取值报错也能识别');
    config.ai.reasoningEffort = 'auto';
    L.resetLlmCompat();
    await call('default-ok');
    assert.ok(!('reasoning_effort' in seen.at(-1)!.body), 'auto：不发送 reasoning_effort');

    config.ai.reasoningEffort = 'high';
    L.resetLlmCompat();
    await call('default-ok');
    assert.equal(seen.at(-1)!.body.reasoning_effort, 'high', '非 auto：发送 reasoning_effort');
    await L.chatJson({ identity: 'check-llm', signal: new AbortController().signal }, { system: 's', userText: 'u', schema, schemaName: 't', effort: 'none' });
    assert.equal(seen.at(-1)!.body.reasoning_effort, 'none', '单次调用可覆盖思考强度（规则绘图走快速模式）');
    await call('default-ok');
    const defaultKey = seen.at(-1)!.body.prompt_cache_key;
    assert.ok(typeof defaultKey === 'string' && defaultKey.startsWith('wb_'), '未指定会话键时按系统提示词/角色/模型派生稳定 prompt_cache_key');
    await call('default-ok');
    assert.equal(seen.at(-1)!.body.prompt_cache_key, defaultKey, '同一系统提示词/角色/模型默认复用同一个会话键');

    config.ai.reasoningEffort = 'medium';
    L.resetLlmCompat();
    assert.deepEqual(await call('reject-reasoning-effort'), { a: 20 });
    const rr = reqs('reject-reasoning-effort');
    assert.equal(rr.length, 2, '上游拒绝 reasoning_effort → 去掉后立即重试');
    assert.equal(rr[0].body.reasoning_effort, 'medium');
    assert.ok(!('reasoning_effort' in rr[1].body));
    assert.equal(L.llmCompat().reasoningEffort, false, '记住（本进程）');
    config.ai.reasoningEffort = 'high';
    await call('default-ok');
    assert.ok(!('reasoning_effort' in seen.at(-1)!.body), '之后即使换强度也不再发送');
    assert.equal(L.rejectedParam('something else', { reasoning_effort: 'high' }), null);

    // 不支持高档位：ultra → max → xhigh → high 逐档降级，并记住被拒档位
    config.ai.reasoningEffort = 'ultra';
    L.resetLlmCompat();
    assert.deepEqual(await call('effort-up-to-high'), { a: 21 });
    const dh = reqs('effort-up-to-high');
    assert.deepEqual(dh.map((r) => r.body.reasoning_effort), ['ultra', 'max', 'xhigh', 'high'], '逐档降级直到被接受');
    assert.deepEqual(L.llmCompat().rejectedEfforts, ['ultra', 'max', 'xhigh']);
    const beforeHigh = dh.length;
    await call('effort-up-to-high');
    assert.equal(reqs('effort-up-to-high').length, beforeHigh + 1, '记住之后直接使用可接受的最高档，不再重复试错');
    assert.equal(reqs('effort-up-to-high').at(-1)!.body.reasoning_effort, 'high');
    config.ai.reasoningEffort = 'low';
    await call('effort-up-to-high');
    assert.equal(reqs('effort-up-to-high').at(-1)!.body.reasoning_effort, 'low', '低于已拒绝档位的请求不受影响');
    config.ai.reasoningEffort = 'xhigh';
    await call('effort-up-to-high');
    assert.equal(reqs('effort-up-to-high').at(-1)!.body.reasoning_effort, 'high', '被拒档位直接钳到下一档');

    // 所有档位都不支持：一路降到 auto（不发送参数）并成功；之后直接不发送
    config.ai.reasoningEffort = 'ultra';
    L.resetLlmCompat();
    assert.deepEqual(await call('effort-invalid-value-only'), { a: 22 });
    const all = reqs('effort-invalid-value-only');
    assert.deepEqual(all.map((r) => r.body.reasoning_effort), ['ultra', 'max', 'xhigh', 'high', 'medium', 'low', 'none', undefined]);
    assert.equal(L.resolveEffort('ultra', L.llmCompat().rejectedEfforts), 'auto');
    await call('effort-invalid-value-only');
    assert.equal(reqs('effort-invalid-value-only').length, all.length + 1);
    assert.ok(!('reasoning_effort' in reqs('effort-invalid-value-only').at(-1)!.body), '全部档位被拒后不再发送');

    config.ai.reasoningEffort = 'auto';
    L.resetLlmCompat();
    ok('思考强度：auto 不发送；low…ultra 逐档发送；参数被拒时整体停用并记住；取值被拒时按 ultra→max→xhigh→high→medium→low→none→auto 逐档降级并记住');
  }

  // ====================== 非流式 ======================
  {
    assert.deepEqual(await call('ignore-stream'), { a: 16 }, '要了流式但网关回 JSON：照常解析，思考段丢掉');
    config.ai.stream = false;
    L.resetLlmCompat();
    assert.deepEqual(await call('nonstream-typed'), { a: 17 }, '非流式：分段数组、output_text、reasoning_content 不进结果');
    const b = reqs('nonstream-typed')[0].body;
    assert.equal(b.stream, undefined);
    assert.equal(b.stream_options, undefined);
    assert.deepEqual(await call('499-once'), { a: 6 }, '非流式同样重试');
    config.ai.stream = true;
    L.resetLlmCompat();
    ok('非流式：WEDUBOARD_AI_STREAM=false 时一次性返回，分段数组与思考字段同样处理；网关忽略 stream 回 JSON 也能解析；重试规则相同');
  }

  {
    const { default: fastify } = await import('fastify');
    const { registerFigure } = await import(srv('routes/figure.ts'));
    const app = fastify({ forceCloseConnections: true });
    registerFigure(app);
    const url = await app.listen({ port: 0, host: '127.0.0.1' }) + '/api/figure';
    const input = {
      requestId: 'local_test01', subject: '数学', target: 'stem',
      question: { type: '解答', stem: '如图，在 Rt△ABC 中，∠C=90°，AC=3，BC=4，求 AB。', options: [{label:'A',text:'5'}], answer: '5', explanation: '仅限教师', knowledgePoints: [] },
    };
    const post = (data: unknown, stream = false, signal?: AbortSignal) => fetch(url, {
      method: 'POST', body: JSON.stringify(data), signal,
      headers: { 'content-type': 'application/json', accept: stream ? 'text/event-stream' : 'application/json', 'x-access-code': config.accessCodes[0] ?? '' },
    });
    try {
      config.ai.model = 'rule-figure';
      const local = await (await post(input)).json();
      assert.equal(local.timing.calls, 0);
      assert.equal(reqs('rule-figure').length, 0);
      const remote = { ...input, requestId: 'rule_test_02', instruction: '标出点名' };
      const stream = await post(remote, true);
      assert.match(stream.headers.get('content-type')!, /event-stream/);
      const text = await stream.text();
      assert.deepEqual([...text.matchAll(/"phase":"(\w+)"/g)].map(m => m[1]), ['waiting', 'receiving', 'checking', 'repairing', 'receiving', 'checking']);
      const result = JSON.parse(/event: done\ndata: (.+)/.exec(text)![1]);
      assert.equal(result.timing.calls, 2);
      assert.ok(result.timing.modelMs > 0 && result.timing.repairMs > 0 && result.timing.checkMs > 0);
      assert.equal(result.spec.items[0].label, '?');
      assert.ok(!JSON.stringify(reqs('rule-figure')[0].body).includes('仅限教师'));
      assert.deepEqual((await (await post(remote)).json()).spec, result.spec);
      assert.equal(reqs('rule-figure').length, 2);
      config.ai.model = 'projectile';
      const flight = {
        requestId: 'flight_local', subject: '物理', target: 'explanation', extendStem: true,
        question: { ...input.question, type: '实验', stem: '小球从平台右边缘水平飞出，距地面高度 h=2 m，落点水平距离 x_A=1 m。' },
        previous: { version: 1, kind: 'diagram',
          points: Object.entries({ O:[0,2], E:[4,2], L:[0,0], F:[4,0], R:[6,0] }).map(([id, at]) => ({ id, at })),
          items: [{ type:'surface', from:'O', to:'E' }, { type:'surface', from:'L', to:'R' }] },
      };
      assert.equal((await (await post(flight)).json()).timing.calls, 0);
      const adjust = { ...flight, requestId:'flight_repair', instruction:'请标出落点' };
      const corrected = await (await post(adjust)).json();
      assert.equal(corrected.timing.calls, 2);
      assert.match(JSON.stringify(reqs('projectile')[1].body), /右侧地面/);
      assert.deepEqual(corrected.spec.points.at(-1).at, [5,0]);
      const invalid = await (await post({ ...adjust, requestId:'flight_bad' }, true)).text();
      assert.match(invalid, /event: error[\s\S]*SCHEMA_INVALID/);
      assert.doesNotMatch(invalid, /event: done/);
      ok('平抛解析本机构造，调整时反馈实际落点错误，两次错误均不向前端返回图');
      config.ai.model = '404';
      const bad = await (await post({ ...remote, requestId:'rule_test_03' }, true)).text();
      assert.match(bad, /event: error/);
      assert.ok(!bad.includes('event: done'));
      config.ai.model = 'slow-forever';
      const stop = new AbortController();
      const pending = await post({ ...remote, requestId:'rule_test_04' }, true, stop.signal);
      const reader = pending.body!.getReader();
      let received = '';
      while (!received.includes('receiving')) {
        const part = await reader.read();
        assert.ok(!part.done);
        received += new TextDecoder().decode(part.value);
      }
      assert.ok(!received.includes('checking'));
      stop.abort();
      for (let i = 0; i < 50 && !reqs('slow-forever').at(-1)?.closedEarly; i++) await sleep(20);
      assert.ok(reqs('slow-forever').at(-1)?.closedEarly);
      ok('规则绘图接口：本地零调用，按真实请求进度修复泄题，分段计时、幂等 JSON、错误和取消上游');
    } finally {
      await app.close();
    }
  }

  // ====================== 路由时长与模型超时一致 ======================
  {
    const saved = { m: config.ai.modelTimeoutMs, j: config.ai.jobTimeoutMs };
    Object.assign(config.ai, { modelTimeoutMs: 300_000, jobTimeoutMs: 120_000 });
    assert.equal(aiRouteTimeoutMs(), 630_000, '任务上限设得太小时，按两次模型调用 + 余量执行（路由不会比模型超时更早砍断）');
    Object.assign(config.ai, { jobTimeoutMs: 900_000 });
    assert.equal(aiRouteTimeoutMs(), 900_000);
    Object.assign(config.ai, { modelTimeoutMs: saved.m, jobTimeoutMs: saved.j });
    const routes = ['recognize', 'figure', 'knowledge', 'generate'];
    const fs = await import('node:fs');
    for (const r of routes) {
      const s = fs.readFileSync(new URL(`../server/src/routes/${r}.ts`, import.meta.url), 'utf8');
      assert.ok(s.includes('aiRouteTimeoutMs()'), `${r}：路由时长用 aiRouteTimeoutMs`);
      assert.ok(!/modelTimeoutMs \* [23]/.test(s), `${r}：没有更短的硬编码上限`);
    }
    const web = fs.readFileSync(new URL('../web/src/ai/api.ts', import.meta.url), 'utf8');
    for (const ep of ['/api/generate', '/api/recognize', '/api/figure', '/api/knowledge']) {
      const line = web.split('\n').find((l) => l.includes(`'${ep}`));
      if (line) assert.ok(!/AbortSignal\.timeout/.test(line), `前端 ${ep} 不设更短的超时`);
    }
    ok('时长一致：路由 / 任务上限不短于两次模型调用；各 AI 路由不再硬编码更短的上限；前端 AI 请求不设自己的超时');
  }
} finally {
  server.closeAllConnections();
  server.close();
}

console.log(`\n全部 ${n} 项通过`);
