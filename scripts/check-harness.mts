// 桌面教研工作台（Harness）全链路验证：
// 覆盖：AES-256-GCM 凭据加密与掩码隔离、三槽位模型路由（Vision / Reasoning / Fast）、Ollama 模型列表扫描与连通性探测、
// 教学进度护栏（Teaching Context）确定性超纲拦截、Verifier 盲算冲突自动回炉修题闭环、出题自动串联确定性几何配图、
// ⌘K 跨模块备课编排器（题库复用 + 新题审校 + 100 分组卷 Staging 预览不污染正式表）与运行轨迹持久化。
// 全程使用临时 SQLite 与本机假服务，不联网、不触碰 data/。用法：npm run check:harness
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmp = mkdtempSync(join(tmpdir(), 'wb-harness-'));
process.env.WEDUBOARD_DB_PATH = join(tmp, 'harness.sqlite');
process.env.WEDUBOARD_ACCESS_CODES = '';
process.env.WEDUBOARD_AI_BASE_URL = '';
process.env.WEDUBOARD_AI_API_KEY = '';
process.env.WEDUBOARD_AI_MODEL = '';
process.env.LOG_LEVEL = 'silent';

const srv = (p: string) => new URL(`../server/src/${p}`, import.meta.url).href;
let stepNo = 0;
const ok = (name: string) => console.log(`✔ ${++stepNo}. ${name}`);

const { decryptSecret, encryptSecret, maskApiKey, resolveMasterKey } = await import(srv('harness/crypto.ts'));
const { openDatabase } = await import(srv('storage/sqlite.ts'));
const { Repo } = await import(srv('storage/repo.ts'));
const { buildApp } = await import(srv('app.ts'));
const { generateFigureWithImageModel } = await import(srv('imageGen.ts'));

// ---------------- 本机假多模型网关 + 假 Ollama ----------------
const modelHits: { model: string; auth: string; system: string; user: string; reasoningEffort?: unknown }[] = [];
const imageHits: { path: string; body: Record<string, unknown> }[] = [];
const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
let genAttempt = 0;

function writeJson(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

function chatReply(res: ServerResponse, contentObj: unknown) {
  const text = typeof contentObj === 'string' ? contentObj : JSON.stringify(contentObj);
  writeJson(res, 200, {
    choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 20, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 12 } },
  });
}

const mockServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  const url = req.url ?? '/';
  if (req.method === 'GET' && url === '/api/tags') {
    return writeJson(res, 200, {
      models: [{ name: 'qwen2.5vl:7b' }, { name: 'deepseek-r1:8b' }],
    });
  }
  if (req.method === 'GET' && url === '/v1/models') {
    return writeJson(res, 200, {
      data: [{ id: 'vis-model' }, { id: 'reason-model' }, { id: 'fast-verifier' }],
    });
  }
  if (req.method === 'GET' && url === '/api/v3/models') {
    return writeJson(res, 200, {
      data: [{ id: 'doubao-seedream-5-5-261028' }],
    });
  }
  if (req.method === 'GET' && url === '/mock-qwen.png') {
    res.writeHead(200, { 'Content-Type': 'image/png' });
    res.end(Buffer.from(TINY_PNG_B64, 'base64'));
    return;
  }
  if (req.method === 'POST' && url === '/api/v1/services/aigc/multimodal-generation/generation') {
    let raw = '';
    for await (const c of req) raw += c;
    const body = JSON.parse(raw) as Record<string, unknown>;
    imageHits.push({ path: url, body });
    return writeJson(res, 200, {
      output: {
        choices: [
          {
            finish_reason: 'stop',
            message: {
              role: 'assistant',
              content: [{ image: `http://127.0.0.1:${port}/mock-qwen.png` }],
            },
          },
        ],
      },
    });
  }
  if (req.method === 'POST' && url === '/v1/images/edits') {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const form = await new Response(Buffer.concat(chunks), { headers: { 'Content-Type': req.headers['content-type']! } }).formData();
    const file = form.get('image') as Blob;
    imageHits.push({ path: url, body: { model: form.get('model'), type: file.type, image: Buffer.from(await file.arrayBuffer()).toString('base64') } });
    return writeJson(res, 200, { data: [{ b64_json: TINY_PNG_B64 }] });
  }
  if (req.method === 'POST' && url === '/api/v3/images/generations') {
    let raw = '';
    for await (const c of req) raw += c;
    const body = JSON.parse(raw) as Record<string, unknown>;
    imageHits.push({ path: url, body });
    return writeJson(res, 200, {
      data: [{ b64_json: TINY_PNG_B64 }],
      usage: { input_tokens: 11, output_tokens: 60, total_tokens: 71 },
    });
  }
  if (req.method === 'POST' && url === '/v1/images/generations') {
    let raw = '';
    for await (const c of req) raw += c;
    const body = JSON.parse(raw) as Record<string, unknown>;
    imageHits.push({ path: url, body });
    if ('watermark' in body) {
      return writeJson(res, 400, {
        error: { message: 'unsupported image field "watermark"; only text-to-image is implemented', type: 'invalid_request_error' },
      });
    }
    if (body.response_format !== 'url') {
      return writeJson(res, 400, {
        error: { message: 'specify response_format=url; base64 conversion is not supported', type: 'invalid_request_error' },
      });
    }
    if (String(body.prompt).includes('PERMISSION_DENIED_TEST')) {
      return writeJson(res, 406, {
        error: { message: 'Loomy image request rejected', type: 'invalid_request_error' },
      });
    }
    return writeJson(res, 200, { data: [{ url: `http://127.0.0.1:${port}/mock-qwen.png` }] });
  }
  if (req.method === 'POST' && url === '/v1/chat/completions') {
    let raw = '';
    for await (const c of req) raw += c;
    const body = JSON.parse(raw) as {
      model: string;
      messages: { role: string; content: unknown }[];
      reasoning_effort?: unknown;
    };
    const sys = String(body.messages.find((m) => m.role === 'system')?.content ?? '');
    const usrRaw = body.messages[body.messages.length - 1]?.content;
    const usr = typeof usrRaw === 'string' ? usrRaw : JSON.stringify(usrRaw);
    modelHits.push({
      model: body.model,
      auth: String(req.headers.authorization ?? ''),
      system: sys,
      user: usr,
      reasoningEffort: body.reasoning_effort,
    });

    // 1. 连通性探测
    if (usr.includes('请只回复 OK')) {
      return chatReply(res, 'OK');
    }

    // 2. 板书识别（Vision 槽位）
    if (body.model === 'vis-model' && !sys.includes('【spec 结构】')) {
      return chatReply(res, {
        regions: [{ id: 'r1', kind: 'text', content: 'Rt△ABC 中，∠C=90°，AC=3，BC=4', confidence: 'high', reason: '', question: '', candidates: [] }],
        pendingAssumptions: [],
        topics: ['勾股定理'],
        grade: '八年级',
        subject: '数学',
        summary: '直角三角形已知两直角边',
        personalInfoSuspected: false,
        personalInfoNote: '',
      });
    }

    // 3. 编排器规划（Orchestrator Plan）
    if (sys.includes('任务编排器') || usr.includes('<workspace_context>')) {
      return chatReply(res, {
        mode: 'paper_blueprint',
        title: '八下勾股定理随堂小测',
        durationMinutes: 45,
        points: ['勾股定理'],
        bankPickCount: 1,
        generateSpecs: [{ type: '填空', difficulty: '中等', score: 50, focus: '勾股定理求斜边' }],
        rationale: '题库挑1题 + 新出1题凑100分',
      });
    }

    // 4. 独立盲算审校（Fast 槽位）
    if (usr.includes('<verify_input>')) {
      // 如果原答案选了错误的 A ($7$)，盲算器算出斜边 10 应选 B，返回 agrees: false 驱动回炉
      if (usr.includes('"reference_answer":"A"')) {
        return chatReply(res, {
          blindSteps: '两直角边 6 和 8，斜边 sqrt(36+64)=10，对应选项 B',
          blindAnswer: 'B',
          wellPosed: true,
          agrees: false,
          scopeClean: false,
          diagnosis: '斜边长度应为 10（选项 B），原答案 A (7) 计算错误且使用了超纲 sin',
        });
      }
      return chatReply(res, {
        blindSteps: '计算正确且仅使用勾股定理',
        blindAnswer: '10',
        wellPosed: true,
        agrees: true,
        scopeClean: true,
        diagnosis: '',
      });
    }

    // 5. 自动几何配图（Figure DSL）
    if (sys.includes('【spec 结构】')) {
      return chatReply(res, {
        cannotDraw: false,
        reason: '',
        summary: '直角三角形 ABC，∠C=90°',
        assumptions: [],
        spec: {
          version: 1,
          kind: 'geometry',
          points: [
            { id: 'C', at: [0, 0] },
            { id: 'B', at: [8, 0] },
            { id: 'A', at: [0, 6] },
          ],
          items: [
            { type: 'polygon', points: ['A', 'B', 'C'] },
            { type: 'angle', vertex: 'C', from: 'B', to: 'A', right: true },
            { type: 'segment', from: 'A', to: 'C', label: '6' },
            { type: 'segment', from: 'C', to: 'B', label: '8' },
          ],
        },
      });
    }

    // 6. 命题与回炉修题（Reasoning 槽位）
    if (usr.includes('<draft_question>')) {
      // 回炉修题：移除超纲 sin，修正答案为 10，并带「如图」触发自动配图
      return chatReply(res, {
        type: usr.includes('填空') ? '填空' : '单选',
        stem: '如图，在 $\\text{Rt}\\triangle ABC$ 中，$\\angle C=90^\\circ$，$AC=6$，$BC=8$，则斜边 $AB$ 的长为____。',
        options: usr.includes('填空')
          ? []
          : [
              { label: 'A', text: '$8$' },
              { label: 'B', text: '$10$' },
              { label: 'C', text: '$12$' },
              { label: 'D', text: '$14$' },
            ],
        answer: usr.includes('填空') ? '$10$' : 'B',
        explanation: '由勾股定理得 $AB = \\sqrt{AC^2 + BC^2} = \\sqrt{6^2 + 8^2} = 10$。',
        sourceRegionIds: ['r1'],
        checks: [],
        knowledgePoints: ['勾股定理'],
        needsFigure: true,
      });
    }

    genAttempt++;
    if (genAttempt === 1) {
      // 首轮故意同时制造「超纲（\sin）」与「错解（7）」，验证确定性超纲拦截 + 盲算自修闭环！
      return chatReply(res, {
        type: '单选',
        stem: '如图，在 $\\text{Rt}\\triangle ABC$ 中，$\\angle C=90^\\circ$，$AC=6$，$BC=8$，求 $AB$。',
        options: [
          { label: 'A', text: '$7$' },
          { label: 'B', text: '$10$' },
          { label: 'C', text: '$12$' },
          { label: 'D', text: '$14$' },
        ],
        answer: 'A',
        explanation: '利用锐角三角函数 $\\sin A$ 估算得 $7$，故选 A。',
        sourceRegionIds: ['r1'],
        checks: [],
        knowledgePoints: ['勾股定理'],
        needsFigure: true,
      });
    }

    return chatReply(res, {
      type: '填空',
      stem: '在 $\\text{Rt}\\triangle ABC$ 中，$\\angle C=90^\\circ$，$AC=6$，$BC=8$，则 $AB=$ ____。',
      options: [],
      answer: '$10$',
      explanation: '由勾股定理得 $AB = \\sqrt{6^2+8^2} = 10$。',
      sourceRegionIds: [],
      checks: [],
      knowledgePoints: ['勾股定理'],
      needsFigure: false,
    });
  }
  writeJson(res, 404, { error: 'not found' });
});

await new Promise<void>((r) => mockServer.listen(0, '127.0.0.1', r));
const port = (mockServer.address() as AddressInfo).port;
const baseV1 = `http://127.0.0.1:${port}/v1`;

const dbPath = join(tmp, 'harness.sqlite');
const sqlite = openDatabase(dbPath);
const repo = new Repo(sqlite, { dbPath });
const app = await buildApp(repo, { logger: false, serveWeb: false });

try {
  // 1. 凭据加密与掩码
  {
    const key = resolveMasterKey(dbPath);
    const enc = encryptSecret('sk-secret-value-9988', key);
    assert.notEqual(enc, 'sk-secret-value-9988');
    assert.equal(decryptSecret(enc, key), 'sk-secret-value-9988');
    assert.equal(maskApiKey('sk-secret-value-9988'), 'sk-••••9988');
    ok('AES-256-GCM 主密钥加解密与掩码脱敏正确');
  }

  // 2. 供应商增删改、掩码隔离、三槽位路由、模型扫描与连通性探测
  {
    const h0 = await app.inject({ method: 'GET', url: '/api/health' });
    assert.equal(h0.json().modelConfigured, false, '初始无 .env 也无客户端模型时未就绪');

    const putProv = await app.inject({
      method: 'PUT',
      url: '/api/settings/models/providers',
      payload: {
        id: 'prov_test',
        name: '本地测试网关',
        baseUrl: baseV1,
        apiKey: 'sk-live-abcdef1234',
        models: ['reason-model', 'vis-model', 'fast-verifier'],
      },
    });
    assert.equal(putProv.statusCode, 200);
    const provBody = putProv.json();
    assert.equal(provBody.provider.apiKeyMask, 'sk-••••1234');
    assert.equal('apiKey' in provBody.provider, false, '绝不向客户端回传明文 apiKey');
    assert.equal('api_key_enc' in provBody.provider, false);
    assert.deepEqual(provBody.routing.defaultSlot, { providerId: 'prov_test', model: 'reason-model' }, '首个供应商自动挂载默认槽位');

    // 编辑供应商时不传 apiKey，保持原密钥不丢
    const updateNoKey = await app.inject({
      method: 'PUT',
      url: '/api/settings/models/providers',
      payload: {
        id: 'prov_test',
        name: '本地测试网关(已改名)',
        baseUrl: baseV1,
        models: ['reason-model', 'vis-model', 'fast-verifier'],
      },
    });
    assert.equal(updateNoKey.json().provider.hasKey, true);

    // 配置三槽位路由分工
    const setRoute = await app.inject({
      method: 'PUT',
      url: '/api/settings/models/routing',
      payload: {
        defaultSlot: { providerId: 'prov_test', model: 'reason-model' },
        visionSlot: { providerId: 'prov_test', model: 'vis-model' },
        reasoningSlot: { providerId: 'prov_test', model: 'reason-model' },
        fastSlot: { providerId: 'prov_test', model: 'fast-verifier' },
        selfCheck: true,
      },
    });
    assert.equal(setRoute.statusCode, 200);

    const probeRes = await app.inject({
      method: 'POST',
      url: '/api/settings/models/test',
      payload: { providerId: 'prov_test', model: 'fast-verifier' },
    });
    assert.equal(probeRes.json().ok, true);

    const scanRes = await app.inject({
      method: 'POST',
      url: '/api/settings/models/scan',
      payload: { providerId: 'prov_test', baseUrl: baseV1 },
    });
    assert.deepEqual(scanRes.json().models, ['vis-model', 'reason-model', 'fast-verifier']);

    // 清空用户板书数据不会冲掉模型凭据
    repo.clearAll();
    const hAfterClear = await app.inject({ method: 'GET', url: '/api/health' });
    assert.equal(hAfterClear.json().modelConfigured, true, '清空板书数据后模型配置依然保留');
    ok('模型供应商掩码隔离、免重填密钥更新、三槽位路由、模型扫描与连通性探测通过');
  }

  // 3. Vision 槽位路由验证
  {
    modelHits.length = 0;
    const recRes = await app.inject({
      method: 'POST',
      url: '/api/recognize',
      payload: {
        requestId: 'req_vis_001',
        image: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        snapshot: { width: 100, height: 100 },
        regions: [{ id: 'r1', bbox: [0, 0, 50, 50], elementCount: 2 }],
        hints: { subject: '数学', grade: '八年级' },
      },
    });
    assert.equal(recRes.statusCode, 200);
    assert.equal(modelHits[0]?.model, 'vis-model', '识别请求精准走 Vision 槽位模型');
    assert.equal(modelHits[0]?.auth, 'Bearer sk-live-abcdef1234', '解密后的真实密钥正确送达上游');
    ok('板书识别自动路由至 Vision 槽位并携带解密密钥');
  }

  // 3.5 思考强度：角色覆盖（含显式 auto）→ 供应商默认 → 环境变量；请求体按角色携带 reasoning_effort
  {
    const { z } = await import('zod');
    const { chatJson } = await import(srv('llm.ts'));
    const { resolveModelEndpoint } = await import(srv('harness/modelRouter.ts'));
    const putExtra = await app.inject({
      method: 'PUT',
      url: '/api/settings/models/providers',
      payload: { id: 'prov_test', name: '本地测试网关(已改名)', baseUrl: baseV1, models: ['reason-model', 'vis-model', 'fast-verifier'], extra: { reasoningEffort: 'low' } },
    });
    assert.equal(putExtra.statusCode, 200);
    assert.equal(resolveModelEndpoint('default')?.reasoningEffort, 'low', '供应商默认生效');
    const putRole = await app.inject({
      method: 'PUT',
      url: '/api/settings/models/routing',
      payload: {
        defaultSlot: { providerId: 'prov_test', model: 'reason-model' },
        visionSlot: { providerId: 'prov_test', model: 'vis-model' },
        reasoningSlot: { providerId: 'prov_test', model: 'reason-model' },
        fastSlot: { providerId: 'prov_test', model: 'fast-verifier' },
        roleEffort: { reasoning: 'high', fast: 'auto' },
        selfCheck: true,
      },
    });
    assert.equal(putRole.statusCode, 200);
    const ms = (await app.inject({ method: 'GET', url: '/api/settings/models' })).json();
    assert.equal(ms.resolved.reasoning.reasoningEffort, 'high', '角色覆盖优先于供应商默认');
    assert.equal(ms.resolved.fast.reasoningEffort, 'auto', '角色显式 auto 覆盖供应商默认');
    assert.equal(ms.resolved.vision.reasoningEffort, 'low', '未覆盖角色沿用供应商默认');
    assert.equal(ms.resolved.default.reasoningEffort, 'low');

    const ctx = { identity: 'harness-test', signal: AbortSignal.timeout(5000) };
    const schema = z.object({}).passthrough();
    modelHits.length = 0;
    await chatJson(ctx, { role: 'reasoning', system: '【spec 结构】', userText: '画图', schema, schemaName: 't' });
    assert.equal(modelHits.at(-1)?.reasoningEffort, 'high', 'reasoning 角色请求带 reasoning_effort=high');
    assert.equal(modelHits.at(-1)?.model, 'reason-model');
    await chatJson(ctx, { role: 'fast', system: 's', userText: '<verify_input>', schema, schemaName: 't' });
    assert.equal(modelHits.at(-1)?.reasoningEffort, undefined, 'fast 角色显式 auto：不发送 reasoning_effort');
    assert.equal(modelHits.at(-1)?.model, 'fast-verifier');
    await chatJson(ctx, { role: 'vision', system: '【spec 结构】', userText: '画图', schema, schemaName: 't' });
    assert.equal(modelHits.at(-1)?.reasoningEffort, 'low', 'vision 角色沿用供应商默认 low');

    // 清空角色覆盖回到供应商默认；恢复默认强度配置，避免影响后续用例
    await app.inject({ method: 'PUT', url: '/api/settings/models/routing', payload: { ...putRole.json().routing, roleEffort: {} } });
    assert.equal(resolveModelEndpoint('reasoning')?.reasoningEffort, 'low');
    await app.inject({ method: 'PUT', url: '/api/settings/models/providers', payload: { id: 'prov_test', name: '本地测试网关(已改名)', baseUrl: baseV1, models: ['reason-model', 'vis-model', 'fast-verifier'], extra: {} } });
    assert.equal(resolveModelEndpoint('reasoning')?.reasoningEffort, 'auto');
    ok('思考强度：供应商默认、角色覆盖（含显式 auto 不发送）与请求体 reasoning_effort 均按优先级生效');
  }

  const referenceImage = `data:image/png;base64,${TINY_PNG_B64}`;
  const sketchPayload = {
    requestId: 'req_fig_ref_001', target: 'stem', referenceImage,
    question: { type: '解答', stem: '直角三角形 ABC，AC=6，BC=8，求 AB。', options: [], answer: '', explanation: '', knowledgePoints: [] },
  };
  {
    const response = await app.inject({ method: 'POST', url: '/api/figure', payload: sketchPayload });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().spec.kind, 'geometry');
    const hit = modelHits.at(-1)!;
    assert.equal(hit.model, 'vis-model');
    assert.ok(hit.user.includes(referenceImage) && hit.user.includes('精修') && hit.user.includes('AC=6'));
    const invalid = await app.inject({ method: 'POST', url: '/api/figure/image', payload: { ...sketchPayload, referenceImage: 'invalid' } });
    assert.equal(invalid.statusCode, 400);
    ok('题图草图和题目一起送至识图模型，并校验参考图格式');
    const parent = { ...sketchPayload, requestId: 'req_parent_001', referenceKind: 'parent' };
    const raster = await app.inject({ method: 'POST', url: '/api/figure', payload: parent });
    assert.equal(raster.statusCode, 200, raster.body);
    const vision = modelHits.at(-1)!;
    assert.equal(vision.model, 'vis-model');
    assert.ok(vision.user.includes(referenceImage) && vision.user.includes('参考父图') && !vision.user.includes('手绘草图'));
    const vector = await app.inject({ method: 'POST', url: '/api/figure', payload: {
      ...parent, requestId: 'req_parent_002', referenceImage: undefined, parentSpec: response.json().spec,
    } });
    assert.equal(vector.statusCode, 200, vector.body);
    const reasoning = modelHits.at(-1)!;
    assert.ok(reasoning.model !== 'vis-model' && reasoning.user.includes('parent_figure') && !reasoning.user.includes(referenceImage));
    for (const url of ['/api/figure', '/api/figure/image']) {
      const missing = await app.inject({ method: 'POST', url, payload: { ...parent, referenceImage: undefined } });
      assert.equal(missing.statusCode, 400);
    }
    ok('父图按图片或绘图描述分别发送给识图或推理模型，缺图时不发起生成');
  }

  // 4. 教学进度护栏 + Verifier 超纲/错题自动回炉自修 + 自动几何配图
  {
    const putCtx = await app.inject({
      method: 'PUT',
      url: '/api/settings/contexts',
      payload: {
        name: '八下·勾股定理（禁三角函数）',
        subject: 'math',
        grade: '八年级',
        textbook: '人教版八下第17章',
        allowedScope: '全等三角形、勾股定理',
        forbiddenPoints: ['锐角三角函数', '相似三角形'],
        styleRules: '严格用勾股定理求解',
        autoFigure: true,
        maxRepairs: 2,
        isActive: true,
      },
    });
    assert.equal(putCtx.statusCode, 200);

    modelHits.length = 0;
    genAttempt = 0;
    const genRes = await app.inject({
      method: 'POST',
      url: '/api/generate',
      payload: {
        idempotencyKey: 'gen_harness_001',
        confirmed: {
          regions: [{ id: 'r1', kind: 'text', content: 'Rt△ABC，∠C=90°，AC=3，BC=4' }],
          adoptedAssumptions: [],
          rejectedAssumptions: [],
          topics: ['勾股定理'],
          teacherNote: '',
          manual: false,
        },
        params: {
          grade: '八年级',
          subject: '数学',
          type: '单选',
          difficulty: '中等',
          count: 1,
          goal: '',
          extra: '',
        },
      },
    });
    assert.equal(genRes.statusCode, 200);
    const sseText = genRes.body;
    assert.match(sseText, /触发 Verifier/, '首轮超纲与错解被 Verifier 捕获并发出自动回炉事件');
    assert.match(sseText, /自动构建并校验确定性题图/, '自动触发几何配图阶段');

    // 解析 SSE 事件验证最终产出的题目已修好且带合法 autoFigure
    const qLines = sseText
      .split('\n\n')
      .filter((blk) => blk.includes('event: question'))
      .map((blk) => JSON.parse(blk.split('\ndata: ')[1]));
    assert.equal(qLines.length, 1);
    const finalQ = qLines[0].question;
    assert.equal(finalQ.answer, 'B', '错误答案 7 已被自动修正为正确选项 B (10)');
    assert.equal(/\\sin/.test(finalQ.explanation), false, '超纲的 \\sin 解法已被彻底清除');
    assert.equal(finalQ.checks.length, 0, '修题复核通过后不留残余错误警告');
    assert.equal(qLines[0].autoFigure?.spec?.kind, 'geometry', '随题返回经几何一致性校验通过的 FigureSpec');
    assert.ok(modelHits.some((h) => h.model === 'fast-verifier'), '盲算审校路由至 Fast 槽位');
    ok('教学进度护栏拦截超纲 + 独立盲算捕获错解 + 自动回炉修题 + 自动配图全链路通过');
  }

  // 5. ⌘K 备课任务编排器与 Staging 隔离验证
  {
    // 先往题库放一道已核对勾股定理母题
    repo.putBankQuestion({
      id: 'bq_pyth_1',
      origin: 'own',
      subject: 'math',
      grade: '八年级',
      type: '单选',
      difficulty: '基础',
      reviewed: true,
      tags: ['经典母题'],
      source: { origin: 'manual' },
      question: {
        type: '单选',
        stem: '直角三角形两直角边分别为 3 和 4，则斜边长为（ ）',
        options: [
          { label: 'A', text: '5' },
          { label: 'B', text: '6' },
          { label: 'C', text: '7' },
          { label: 'D', text: '25' },
        ],
        answer: 'A',
        explanation: '3^2+4^2=5^2，斜边为 5。',
        sourceRegionIds: [],
        checks: [],
        knowledgePoints: ['勾股定理'],
      },
    });

    // 保存一个自定义教研技能
    const putSkill = await app.inject({
      method: 'PUT',
      url: '/api/harness/skills',
      payload: {
        id: 'cskill_test',
        name: '勾股定理随堂精练',
        subject: 'math',
        description: '精选母题+填空变式组小测',
        promptRules: '步骤清晰，严禁超纲',
      },
    });
    assert.equal(putSkill.statusCode, 200);

    const papersBefore = repo.listPapers().length;
    const orchRes = await app.inject({
      method: 'POST',
      url: '/api/harness/orchestrate',
      payload: {
        idempotencyKey: 'orch_test_001',
        goal: '结合本地题库组一份 45 分钟 100 分勾股定理随堂小测',
        skillId: 'cskill_test',
        subject: 'math',
        grade: '八年级',
      },
    });
    assert.equal(orchRes.statusCode, 200);
    const propBlocks = orchRes.body
      .split('\n\n')
      .filter((blk) => blk.includes('event: proposal'))
      .map((blk) => JSON.parse(blk.split('\ndata: ')[1]));
    assert.equal(propBlocks.length, 1, `orchRes.body: ${orchRes.body}`);
    const prop = propBlocks[0];
    assert.equal(prop.kind, 'paper_blueprint');
    assert.equal(prop.paperDraft.items.length, 2, '1 道题库复用 + 1 道 Harness 新出审校');
    const totalScore = prop.paperDraft.items.reduce((s: number, it: { score: number }) => s + it.score, 0);
    assert.equal(totalScore, 100, '整卷分值自动归一化配平为 100 分');
    assert.equal(repo.listPapers().length, papersBefore, 'Staging 原则：老师点击采纳前绝不静默写入正式 papers 表');

    const catRes = await app.inject({ method: 'GET', url: '/api/harness/catalog?subject=math' });
    const cat = catRes.json();
    assert.ok(cat.skills.some((s: { id: string }) => s.id === 'cskill_test'));
    assert.ok(cat.recentRuns.length >= 2, '运行轨迹已持久化记录在 harness_runs 表中');
    ok('⌘K 跨模块备课编排器、题库联动组卷、自定义技能沉淀与 Staging 零污染隔离通过');
  }

  // 6. 内置 Qwen-Image 与 Seedream 生图预设、自动槽位绑定、连通性探测与双协议生图调用
  {
    const settingsRes = await app.inject({ method: 'GET', url: '/api/settings/models' });
    assert.equal(settingsRes.statusCode, 200);
    const presets = settingsRes.json().presets as {
      id: string;
      name: string;
      baseUrl: string;
      suggestedModels: string[];
      category?: string;
    }[];
    assert.equal(new Set(presets.map((p) => p.id)).size, presets.length, '下拉选项的预设 ID 必须唯一');
    for (const id of ['google', 'anthropic', 'amazon-bedrock', 'moonshotai-cn', 'volcengine', 'openrouter', 'opencode-go']) {
      const preset = presets.find((p) => p.id === id);
      assert.ok(preset && preset.category === 'chat' && preset.suggestedModels[0], id);
      assert.equal(new URL(preset.baseUrl).protocol, 'https:');
    }
    assert.equal(presets.find((p) => p.id === 'volcengine')?.baseUrl, presets.find((p) => p.id === 'seedream-image')?.baseUrl);
    const qwenPreset = presets.find((p) => p.id === 'qwen-image');
    const seedreamPreset = presets.find((p) => p.id === 'seedream-image');
    const sfImgPreset = presets.find((p) => p.id === 'siliconflow-image');
    assert.ok(qwenPreset && qwenPreset.category === 'image', '应内置通义千问 Qwen-Image 生图预设');
    assert.equal(qwenPreset.suggestedModels[0], 'qwen-image-3.0-pro', 'Qwen 默认生图模型应为最新 qwen-image-3.0-pro');
    assert.ok(seedreamPreset && seedreamPreset.category === 'image', '应内置豆包 Seedream 生图预设');
    assert.equal(seedreamPreset.suggestedModels[0], 'doubao-seedream-5-5-261028', 'Seedream 默认模型应为 doubao-seedream-5-5-261028');
    assert.ok(sfImgPreset?.suggestedModels.includes('Qwen/Qwen-Image'));

    // 保存 Qwen-Image 服务：自动挂载到 imageSlot 且不覆盖已有 defaultSlot
    const putQwenImg = await app.inject({
      method: 'PUT',
      url: '/api/settings/models/providers',
      payload: {
        id: 'prov_qwen_img',
        name: '通义千问 · 生图 (Qwen-Image)',
        baseUrl: `http://127.0.0.1:${port}/api/v1`,
        apiKey: 'sk-dashscope-img-test',
        models: ['qwen-image-3.0-pro'],
      },
    });
    assert.equal(putQwenImg.statusCode, 200);
    assert.deepEqual(putQwenImg.json().routing.defaultSlot, { providerId: 'prov_test', model: 'reason-model' });
    assert.deepEqual(putQwenImg.json().routing.imageSlot, { providerId: 'prov_qwen_img', model: 'qwen-image-3.0-pro' });

    const qwenProbe = await app.inject({
      method: 'POST',
      url: '/api/settings/models/test',
      payload: { providerId: 'prov_qwen_img', model: 'qwen-image-3.0-pro' },
    });
    assert.equal(qwenProbe.json().ok, true, 'Qwen-Image 连通性探测不应误调 /chat/completions');

    imageHits.length = 0;
    const qwenFig = await generateFigureWithImageModel(
      { identity: 'harness-test', signal: AbortSignal.timeout(5000) },
      {
        target: 'stem',
        subject: '物理',
        grade: '八年级',
        question: {
          type: '解答',
          stem: '斜面上放置一木块，请画出木块受力示意图。',
          options: [],
          answer: '',
          explanation: '',
        },
        figureConditions: '倾角 30 度光滑斜面',
        instruction: '',
        aspect: '4:3',
      },
    );
    assert.ok(qwenFig.imageDataUrl.startsWith('data:image/png;base64,'));
    assert.equal(imageHits.length, 1);
    assert.equal(imageHits[0].path, '/api/v1/services/aigc/multimodal-generation/generation');
    assert.equal((imageHits[0].body.parameters as { size?: string })?.size, '1472*1140');

    const refFig = await app.inject({ method: 'POST', url: '/api/figure/image', payload: sketchPayload });
    assert.equal(refFig.statusCode, 200, refFig.body);
    const content = (imageHits[1].body.input as { messages: { content: { image?: string; text?: string }[] }[] }).messages[0].content;
    assert.equal(content[0].image, referenceImage);
    assert.match(content[1].text!, /参考精修/);

    // 保存并切换至豆包 Seedream 5.5：验证 2K 尺寸与无水印参数
    const putSeedream = await app.inject({
      method: 'PUT',
      url: '/api/settings/models/providers',
      payload: {
        id: 'prov_seedream',
        name: '豆包 · 生图 (Seedream)',
        baseUrl: `http://127.0.0.1:${port}/api/v3`,
        apiKey: 'sk-ark-seedream-test',
        models: ['doubao-seedream-5-5-261028'],
      },
    });
    assert.equal(putSeedream.statusCode, 200);
    await app.inject({
      method: 'PUT',
      url: '/api/settings/models/routing',
      payload: {
        ...putSeedream.json().routing,
        imageSlot: { providerId: 'prov_seedream', model: 'doubao-seedream-5-5-261028' },
      },
    });

    const seedreamProbe = await app.inject({
      method: 'POST',
      url: '/api/settings/models/test',
      payload: { providerId: 'prov_seedream', model: 'doubao-seedream-5-5-261028' },
    });
    assert.equal(seedreamProbe.json().ok, true);
    assert.match(seedreamProbe.json().replyPreview, /doubao-seedream-5-5-261028/);

    imageHits.length = 0;
    const seedreamFig = await generateFigureWithImageModel(
      { identity: 'harness-test', signal: AbortSignal.timeout(5000) },
      {
        target: 'stem',
        referenceImage,
        referenceKind: 'parent',
        subject: '化学',
        grade: '九年级',
        question: {
          type: '解答',
          stem: '实验室用高锰酸钾制取氧气装置图。',
          options: [],
          answer: '',
          explanation: '',
        },
        figureConditions: '',
        instruction: '',
        aspect: '4:3',
      },
    );
    assert.ok(seedreamFig.imageDataUrl.startsWith('data:image/png;base64,'));
    assert.equal(imageHits.length, 1);
    assert.equal(imageHits[0].path, '/api/v3/images/generations');
    assert.equal(imageHits[0].body.size, '2304x1728');
    assert.equal(imageHits[0].body.response_format, 'url');
    assert.equal(imageHits[0].body.watermark, false);
    assert.equal(imageHits[0].body.image, referenceImage);
    assert.match(imageHits[0].body.prompt, /参考父图/);
    assert.doesNotMatch(imageHits[0].body.prompt, /手绘草图/);
    ok('内置 Qwen-Image 与 Seedream 预设、自动槽位绑定、探测与原生/2K 无水印生图调用通过');
  }

  {
    const usage = async (days: number) => {
      const result = await app.inject({ method: 'GET', url: '/api/settings/models/usage?days=' + days });
      assert.equal(result.statusCode, 200, result.body);
      assert.ok(!result.body.includes('sk-live-') && !result.body.includes('apiKey'));
      return result.json().rows;
    };
    const today = await usage(1);
    const vision = today.find((r) => r.model === 'vis-model');
    assert.equal(vision.providerId, 'prov_test');
    assert.equal(vision.inputTokens, vision.calls * 20);
    assert.equal(vision.cachedInputTokens, vision.calls * 12);
    assert.equal(vision.outputTokens, vision.calls * 30);
    assert.equal(vision.totalTokens, vision.calls * 50);
    assert.equal(today.find((r) => r.model.startsWith('doubao-seedream')).totalTokens, 71);
    assert.equal(today.find((r) => r.model.startsWith('qwen-image')).unreported, 2);
    sqlite.exec(`INSERT INTO ai_token_usage (day, provider_id, provider_name, model, calls, unreported, input_tokens, output_tokens, total_tokens, cached_input_tokens)
      SELECT date(day, '-7 days'), provider_id, provider_name, model, 1, 0, 3, 4, 7, 2
      FROM ai_token_usage WHERE model = 'vis-model'`);
    assert.deepEqual(await usage(7), today);
    const month = await usage(30);
    assert.equal(month.find((r) => r.model === 'vis-model').totalTokens, vision.totalTokens + 7);
    assert.equal(month.find((r) => r.model === 'vis-model').cachedInputTokens, vision.cachedInputTokens + 2);
    assert.deepEqual(await usage(0), month);
    const reopened = openDatabase(dbPath);
    assert.equal(reopened.prepare("SELECT SUM(total_tokens) AS total FROM ai_token_usage WHERE model='vis-model'").get().total, vision.totalTokens + 7);
    assert.equal(reopened.prepare("SELECT SUM(cached_input_tokens) AS cached FROM ai_token_usage WHERE model='vis-model'").get().cached, vision.cachedInputTokens + 2);
    reopened.close();
    const { trackTokenUsage } = await import('../server/src/harness/modelRouter.ts');
    assert.equal(trackTokenUsage({ providerId: 'prov_cache_test', providerName: 'DeepSeek', model: 'deepseek-chat' }, { prompt_tokens: 100, completion_tokens: 20, prompt_cache_hit_tokens: 80 }).cachedInput, 80);
    assert.equal(trackTokenUsage({ providerId: 'prov_cache_test', providerName: 'DeepSeek', model: 'deepseek-chat' }, { prompt_tokens: 50, completion_tokens: 10, cache_read_input_tokens: 99 }).cachedInput, 50);
    sqlite.exec("DELETE FROM ai_token_usage WHERE provider_id = 'prov_cache_test'");
    ok('Token 用量按服务与模型累计、缓存命中统计、跨日筛选、生图缺报、持久化与凭据隔离');

    const { formatTokens, estimate } = await import('../web/src/harness/tokenUsage.ts');
    for (const [unit, factor] of Object.entries({ K: 1e3, M: 1e6, B: 1e9, 千: 1e3, 万: 1e4, 百万: 1e6, 亿: 1e8 })) {
      assert.equal(formatTokens(1.5 * factor, unit), '1.5 ' + unit);
    }
    assert.equal(formatTokens(1, 'B'), '<0.001 B');
    assert.equal(estimate(vision), null, '自定义网关不能套用其他服务商的单价');
    const updatePrice = (price: unknown) => app.inject({
      method: 'PUT', url: '/api/settings/models/usage/price',
      payload: { providerId: vision.providerId, model: vision.model, price },
    });
    assert.equal((await updatePrice({ currency: 'USD', input: -1, output: 1 })).statusCode, 400);
    const price = { currency: 'CNY', input: 2, output: 8 };
    assert.equal((await updatePrice(price)).statusCode, 200);
    const priced = (await usage(1)).find((r) => r.model === vision.model);
    assert.deepEqual(priced.customPrice, price);
    assert.deepEqual(estimate({ ...priced, inputTokens: 1e6, outputTokens: 2e6, totalTokens: 3e6 }),
      { currency: 'CNY', cost: 18, partial: false });
    assert.equal(estimate({ ...priced, inputTokens: 0, outputTokens: 0 }), null);
    assert.equal((await updatePrice(null)).statusCode, 200);
    assert.deepEqual(await usage(1), today);
    ok('Token 单位、分模型单价保存与恢复、未上报明细和费用计算');

  }

  {
    const providerId = 'prov_lm_seedream';
    const put = await app.inject({
      method: 'PUT', url: '/api/settings/models/providers',
      payload: {
        id: providerId, name: 'EasyCLIProxyAPI', baseUrl: baseV1, apiKey: 'sk-test',
        models: ['lm/doubao-seedream-5-lite', 'doubao-seedream-5-0-pro'],
      },
    });
    assert.equal(put.statusCode, 200);
    await app.inject({
      method: 'PUT', url: '/api/settings/models/routing',
      payload: { ...put.json().routing, imageSlot: { providerId, model: 'lm/doubao-seedream-5-lite' } },
    });
    imageHits.length = 0;
    await assert.rejects(
      generateFigureWithImageModel(
        { identity: 'harness-test', signal: AbortSignal.timeout(5000) },
        {
          target: 'stem',
          referenceImage,
          referenceKind: 'parent',
          subject: '物理',
          grade: '八年级',
          question: { type: '解答', stem: '画出斜面上木块受力示意图。', options: [], answer: '', explanation: '' },
          figureConditions: '',
          instruction: '',
          aspect: '4:3',
        },
      ),
      /不支持参考图/,
    );
    assert.equal(imageHits.length, 0);

    const fig = await generateFigureWithImageModel(
      { identity: 'harness-test', signal: AbortSignal.timeout(5000) },
      {
        target: 'stem',
        subject: '物理',
        grade: '八年级',
        question: { type: '解答', stem: '画出斜面上木块受力示意图。', options: [], answer: '', explanation: '' },
        figureConditions: '',
        instruction: '',
        aspect: '4:3',
      },
    );
    assert.ok(fig.imageDataUrl.startsWith('data:image/png;base64,'));
    assert.equal(imageHits.length, 1);
    assert.equal(imageHits[0].path, '/v1/images/generations');
    assert.equal(imageHits[0].body.response_format, 'url');
    assert.equal(imageHits[0].body.size, '2304x1728');
    assert.equal('watermark' in imageHits[0].body, false);
    ok('Loomy 代理的 Seedream 模型直接以原尺寸、response_format=url 且不带 watermark 发起文生图并下载远程图片');

    await assert.rejects(
      generateFigureWithImageModel(
        { identity: 'harness-test', signal: AbortSignal.timeout(5000) },
        {
          target: 'stem',
          subject: '物理',
          grade: '八年级',
          question: { type: '解答', stem: '画出斜面上木块受力示意图。', options: [], answer: '', explanation: '' },
          figureConditions: '',
          instruction: 'PERMISSION_DENIED_TEST',
          aspect: '4:3',
        },
      ),
      /当前 Loomy 账号暂不支持图片生成/,
    );
    ok('Loomy 代理的 406 账号权限错误转为明确可操作提示');

    await app.inject({
      method: 'PUT', url: '/api/settings/models/routing',
      payload: { ...put.json().routing, imageSlot: { providerId, model: 'doubao-seedream-5-0-pro' } },
    });
    imageHits.length = 0;
    const proxyFig = await generateFigureWithImageModel(
      { identity: 'harness-test', signal: AbortSignal.timeout(5000) },
      {
        target: 'stem',
        subject: '物理',
        grade: '八年级',
        question: { type: '解答', stem: '画出斜面上木块受力示意图。', options: [], answer: '', explanation: '' },
        figureConditions: '',
        instruction: '',
        aspect: '4:3',
      },
    );
    assert.ok(proxyFig.imageDataUrl.startsWith('data:image/png;base64,'));
    assert.equal(imageHits.length, 2);
    assert.equal('watermark' in imageHits[0].body, true);
    assert.equal('watermark' in imageHits[1].body, false);
    assert.equal(imageHits[1].body.response_format, 'url');
    assert.equal(imageHits[1].body.size, '2304x1728');
    ok('其他 Seedream 兼容代理拒绝 watermark 时，保留原尺寸和 response_format=url 重试');
  }

  {
    const providerId = 'prov_edit';
    const provider = await app.inject({
      method: 'PUT', url: '/api/settings/models/providers',
      payload: { id: providerId, name: 'Mock', baseUrl: baseV1, apiKey: 'sk-test', models: ['gpt-image-1', 'dall-e-3'] },
    });
    for (const model of ['gpt-image-1', 'dall-e-3']) {
      const route = await app.inject({
        method: 'PUT', url: '/api/settings/models/routing',
        payload: { ...provider.json().routing, imageSlot: { providerId, model } },
      });
      assert.equal(route.statusCode, 200);
      imageHits.length = 0;
      const res = await app.inject({
        method: 'POST', url: '/api/figure/image',
        payload: { ...sketchPayload, requestId: 'ref_' + model, target: 'explanation' },
      });
      if (model === 'gpt-image-1') {
        assert.equal(res.statusCode, 200, res.body);
        assert.deepEqual(imageHits, [{ path: '/v1/images/edits', body: { model, type: 'image/png', image: TINY_PNG_B64 } }]);
      } else {
        assert.equal(res.statusCode, 400);
        assert.match(res.body, /不支持参考图/);
        assert.equal(imageHits.length, 0);
      }
    }
    ok('GPT Image 以文件提交草图，不支持参考图的模型不发起生图请求');
  }

  console.log(`\n全部 ${stepNo} 项 Harness 专项检查通过`);
} finally {
  await app.close();
  sqlite.close();
  mockServer.close();
  rmSync(tmp, { recursive: true, force: true });
}
