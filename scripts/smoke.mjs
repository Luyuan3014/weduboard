// 本地接口 smoke：不调用任何收费模型、不发送用户数据。
// 用法：先启动后端（npm run dev:server 或 npm start），再运行 npm run smoke [-- http://127.0.0.1:8787]
const base = process.argv[2] ?? process.env.SMOKE_BASE ?? 'http://127.0.0.1:8787';
// 1×1 白色 PNG（非用户数据）
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';

let failed = 0;
async function check(name, fn) {
  try {
    const msg = await fn();
    console.log(`✔ ${name}${msg ? ` — ${msg}` : ''}`);
  } catch (e) {
    failed++;
    console.log(`✘ ${name} — ${e.message}`);
  }
}
const j = async (path, init) => {
  const r = await fetch(base + path, init);
  const text = await r.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, body, headers: r.headers };
};
const post = (path, data) => j(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });

const health = (await j('/api/health')).body;
const configured = health?.modelConfigured === true;

await check('GET /api/data/status（只读，不写任何数据）', async () => {
  const r = await j('/api/data/status');
  if (r.status === 401) return '需要体验码（已开启校验）';
  if (r.status !== 200 || typeof r.body?.schemaVersion !== 'number') throw new Error(`${r.status} ${JSON.stringify(r.body)}`);
  return `数据库结构 v${r.body.schemaVersion}，${r.body.boards} 块板书`;
});

await check('GET /api/health', async () => {
  if (health?.ok !== true) throw new Error(JSON.stringify(health));
  return `modelConfigured=${health.modelConfigured} authRequired=${health.authRequired} missingEnv=[${health.missingEnv}]`;
});

if (configured) {
  console.log('ℹ 模型已配置：为避免产生费用，smoke 不调用 recognize/generate。');
} else {
  await check('POST /api/recognize（未配置模型 → 503 MODEL_NOT_CONFIGURED）', async () => {
    const r = await post('/api/recognize', { requestId: 'smoke_req_0001', image: PNG, snapshot: { width: 1, height: 1 }, regions: [] });
    if (r.status !== 503 || r.body?.error?.code !== 'MODEL_NOT_CONFIGURED') throw new Error(`${r.status} ${JSON.stringify(r.body)}`);
    return r.body.error.message;
  });
  await check('POST /api/generate（未配置模型 → 503 MODEL_NOT_CONFIGURED）', async () => {
    const r = await post('/api/generate', {
      idempotencyKey: 'smoke_key_0001',
      confirmed: { regions: [{ id: 'r1', kind: 'formula', content: '$y=2x+1$' }], adoptedAssumptions: [], rejectedAssumptions: [], topics: [], teacherNote: '', manual: false },
      params: { grade: '八年级', subject: '数学', type: '单选', difficulty: '中等', count: 1, goal: '' },
    });
    if (r.status !== 503 || r.body?.error?.code !== 'MODEL_NOT_CONFIGURED') throw new Error(`${r.status} ${JSON.stringify(r.body)}`);
    return `content-type=${r.headers.get('content-type')}`;
  });
}

if (!configured) {
  await check('POST /api/generate 继续出题 + 额外要求（未配置模型 → 503，不伪造结果）', async () => {
    const r = await post('/api/generate', {
      idempotencyKey: 'smoke_key_branch_01',
      branch: { question: { type: '解答', stem: '已知 $y=2x+1$，求其与 x 轴交点', options: [], knowledgePoints: [] }, figureConditions: '', adoptedAssumptions: [], rejectedAssumptions: [], depth: 1 },
      params: { grade: '八年级', subject: '数学', type: '填空', difficulty: '中等', count: 1, goal: '', extra: '结合生活情境' },
    });
    if (r.status !== 503 || r.body?.error?.code !== 'MODEL_NOT_CONFIGURED') throw new Error(`${r.status} ${JSON.stringify(r.body)}`);
    return r.body.error.code;
  });
  await check('POST /api/figure 本机绘制（未配置模型也可构造直角三角形）', async () => {
    const r = await post('/api/figure', {
      requestId: 'smoke_local_01', target: 'stem', subject: '数学',
      question: { type: '解答', stem: '如图，在 Rt△ABC 中，∠C=90°，AC=3，BC=4，求 AB。', options: [], answer: '5', explanation: '勾股定理', knowledgePoints: [] },
    });
    if (r.status !== 200 || r.body?.timing?.calls !== 0 || r.body.spec?.kind !== 'geometry') throw new Error(`${r.status} ${JSON.stringify(r.body)}`);
  });
  await check('POST /api/figure 复杂题（未配置模型 → 503）', async () => {
    const r = await post('/api/figure', {
      requestId: 'smoke_fig_01',
      target: 'stem',
      question: { type: '解答', stem: '如图，在 Rt△ABC 中，∠C=90°，AC=3，BC=4，作内切圆，求半径。', options: [], answer: '1', explanation: '', knowledgePoints: [] },
      subject: '数学',
      grade: '八年级',
      instruction: '',
    });
    if (r.status !== 503 || r.body?.error?.code !== 'MODEL_NOT_CONFIGURED') throw new Error(`${r.status} ${JSON.stringify(r.body)}`);
    return r.body.error.code;
  });
}

await check('GET /api/usage', async () => {
  const r = await j('/api/usage');
  if (health.authRequired) {
    if (r.status !== 401) throw new Error(`${r.status}`);
    return '需要体验码（401）';
  }
  if (r.status !== 200 || typeof r.body?.remainingModelCalls !== 'number') throw new Error(`${r.status} ${JSON.stringify(r.body)}`);
  return `identity=${r.body.identity} modelCalls=${r.body.used.modelCalls}`;
});

await check('POST /api/jobs/{id}/cancel（不存在 → 404）', async () => {
  const r = await post('/api/jobs/job_doesnotexist/cancel', {});
  const expect = health.authRequired ? 401 : 404;
  if (r.status !== expect) throw new Error(`${r.status} ${JSON.stringify(r.body)}`);
  return r.body?.error?.code;
});

await check('未知接口 → 404 JSON', async () => {
  const r = await j('/api/nope');
  if (r.status !== 404) throw new Error(String(r.status));
});

console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
process.exitCode = failed ? 1 : 0;
