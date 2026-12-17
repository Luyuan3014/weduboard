// 教研 Harness 核心命题闭环（Generator -> Verifier -> Self-Repair -> Auto-Figure）。
import { analyzeFigure } from '../figure/index.js';
import type { LlmCtx } from '../llm.js';
import { chatJson } from '../llm.js';
import {
  BANK_SYSTEM,
  BRANCH_SYSTEM,
  COMPOSE_SYSTEM,
  GENERATE_SYSTEM,
  bankUserText,
  branchUserText,
  composeUserText,
  figureSystem,
  figureUserText,
  generateUserText,
  withSubjectGenerate,
  type BankRefPromptItem,
} from '../prompts.js';
import { givenTextOf, makeFigureValidator, type FigureResult } from '../routes/figure.js';
import {
  checkQuestionShape,
  figureOutputSchema,
  questionOutputSchema,
  type FigureRequest,
  type GenerateRequest,
  type QuestionOutput,
} from '../schemas.js';
import { effectiveSelfCheck } from './modelRouter.js';
import type { HarnessStore, TeachingContextRecord } from './store.js';
import { checkDuplicateStem, checkScopeViolations, runBlindSolverVerifier, type VerifierIssue } from './verifiers.js';

const STEM_NEEDS_FIGURE_RE = /如图|图中|下图|上图|如右图|如左图|坐标系中|函数图象如图|电路如图|装置如图/;

export function assembleTeachingContextBlock(ctx: TeachingContextRecord | null): string {
  if (!ctx) return '';
  const lines: string[] = [`【当前教学进度护栏：${ctx.name}】`];
  if (ctx.grade || ctx.textbook) {
    lines.push(`- 适用学段与教材进度：${[ctx.grade, ctx.textbook].filter(Boolean).join(' · ')}`);
  }
  if (ctx.allowedScope) {
    lines.push(`- 已学可用前置知识：${ctx.allowedScope}`);
  }
  if (ctx.forbiddenPoints.length) {
    lines.push(
      `- 严禁超纲红线（题干、选项、答案与解析均不得出现或依赖）：${ctx.forbiddenPoints.join('、')}`,
    );
  }
  if (ctx.styleRules) {
    lines.push(`- 命题与给分规范：${ctx.styleRules}`);
  }
  return `\n\n${lines.join('\n')}`;
}

export function extractFigureConditionsFromRequest(body: GenerateRequest): string {
  if (body.branch?.figureConditions) return body.branch.figureConditions.slice(0, 800);
  if (body.confirmed) {
    const figs = body.confirmed.regions
      .filter((r) => r.kind === 'figure' || r.kind === 'graph')
      .map((r) => r.content);
    const parts = [
      ...(figs.length ? [`原板书图形：${figs.join('；')}`] : []),
      ...(body.confirmed.adoptedAssumptions.length
        ? [`已确认条件：${body.confirmed.adoptedAssumptions.join('；')}`]
        : []),
    ];
    return parts.join('\n').slice(0, 800);
  }
  if (body.compose) {
    const figs = body.compose.sources.map((s) => s.figure).filter(Boolean);
    return figs.join('；').slice(0, 800);
  }
  return '';
}

export async function synthesizeAutoFigureForQuestion(
  llmCtx: LlmCtx,
  q: QuestionOutput,
  opts: { subject: string; grade: string; figureConditions?: string },
): Promise<FigureResult | undefined> {
  const figReq: FigureRequest = {
    requestId: `autofig_${Date.now().toString(36)}`,
    target: 'stem',
    question: {
      type: q.type,
      stem: q.stem.slice(0, 3000),
      options: q.options.slice(0, 6).map((o) => ({ label: o.label.slice(0, 4), text: o.text.slice(0, 800) })),
      answer: q.answer.slice(0, 1500),
      explanation: q.explanation.slice(0, 4000),
      knowledgePoints: q.knowledgePoints.slice(0, 6),
    },
    subject: opts.subject.slice(0, 20),
    grade: opts.grade.slice(0, 20),
    figureConditions: (opts.figureConditions ?? '').slice(0, 800),
    instruction: '',
  };

  try {
    const out = await chatJson(llmCtx, {
      role: 'reasoning',
      system: figureSystem(opts.subject),
      userText: figureUserText(figReq),
      schema: figureOutputSchema,
      schemaName: 'figure_spec',
      validate: makeFigureValidator(figReq),
    });
    if (out.cannotDraw || !out.spec) return undefined;
    const analyzed = analyzeFigure(out.spec, { target: 'stem', givenText: givenTextOf(figReq.question) });
    if (analyzed.errors.length || analyzed.issues.length) return undefined;
    return {
      cannotDraw: false,
      reason: '',
      summary: out.summary,
      assumptions: out.assumptions,
      spec: analyzed.spec,
      issues: analyzed.issues,
    };
  } catch {
    // 自动配图失败绝不中断题目本身产出，降级为常规「待补图」状态
    return undefined;
  }
}

export interface VerifiedQuestion extends Omit<QuestionOutput, 'checks'> {
  checks: { kind: string; message: string }[];
}

export interface SingleQuestionLoopResult {
  question: VerifiedQuestion;
  autoFigure?: FigureResult;
  repairedRounds: number;
}

export async function generateVerifiedQuestion(opts: {
  llmCtx: LlmCtx;
  body: GenerateRequest;
  index: number;
  total: number;
  expectedType: QuestionOutput['type'];
  avoidStems: string[];
  bankSources: BankRefPromptItem[];
  bankRefs: BankRefPromptItem[];
  teachingCtx: TeachingContextRecord | null;
  harnessStore: HarnessStore | null;
  customSkillRules?: string;
  onProgress?: (stage: string, message: string) => void;
}): Promise<SingleQuestionLoopResult> {
  const { llmCtx, body, index, total, expectedType, avoidStems, bankSources, bankRefs, teachingCtx, harnessStore } = opts;

  const baseSystem = withSubjectGenerate(
    body.bank ? BANK_SYSTEM : body.branch ? BRANCH_SYSTEM : body.compose ? COMPOSE_SYSTEM : GENERATE_SYSTEM,
    { ...body.params, type: expectedType, types: [expectedType] },
  );
  const ctxBlock = assembleTeachingContextBlock(teachingCtx);
  const skillBlock = opts.customSkillRules ? `\n\n【专项教研技能规范】\n${opts.customSkillRules}` : '';
  const systemPrompt = `${baseSystem}${ctxBlock}${skillBlock}`;

  const baseUserText = body.bank
    ? bankUserText(bankSources, body.bank.mode, body.params, index, total, avoidStems)
    : body.branch
      ? branchUserText(body.branch, body.params, index, total, avoidStems)
      : body.compose
        ? composeUserText(body.compose, body.params, index, total, avoidStems, bankRefs)
        : generateUserText(body.confirmed!, body.params, index, total, avoidStems, bankRefs);

  const shapeValidate = (v: QuestionOutput, attempt: number) =>
    checkQuestionShape(v, expectedType, { subject: body.params.subject, g: body.params.g, soft: attempt >= 1 });

  let current = await chatJson(llmCtx, {
    role: 'reasoning',
    system: systemPrompt,
    userText: baseUserText,
    image: body.image,
    schema: questionOutputSchema,
    schemaName: 'question',
    validate: shapeValidate,
  });

  const doSelfCheck = effectiveSelfCheck(harnessStore);
  const maxRepairs = teachingCtx ? teachingCtx.maxRepairs : doSelfCheck ? 1 : 0;
  let repairedRounds = 0;
  let residualIssues: VerifierIssue[] = [];

  for (let round = 0; round <= maxRepairs; round++) {
    const issues: VerifierIssue[] = [];
    // 1. 确定性超纲与撞题检查
    issues.push(...checkScopeViolations(current, teachingCtx));
    const dup = checkDuplicateStem(current.stem, avoidStems);
    if (dup) issues.push(dup);

    // 2. 独立盲算审题
    if (doSelfCheck) {
      opts.onProgress?.(
        'checking',
        round === 0
          ? `正在独立盲算与护栏审校第 ${index + 1}/${total} 题…`
          : `正在复核第 ${index + 1}/${total} 题的修题结果（第 ${round} 轮）…`,
      );
      try {
        const blindIssues = await runBlindSolverVerifier(llmCtx, current, body.params.subject, teachingCtx);
        issues.push(...blindIssues);
      } catch (e) {
        if (llmCtx.signal.aborted) throw e;
        // 若盲算网络异常，不强制打回，仅记一条温和提醒
        if (round === maxRepairs) {
          current.checks.push({ kind: 'other', message: '独立盲算审校未完成，请仔细核对答案。' });
        }
      }
    }

    if (issues.length === 0) {
      residualIssues = [];
      break;
    }

    if (round === maxRepairs) {
      residualIssues = issues;
      break;
    }

    // 触发自动回炉修题
    repairedRounds++;
    const summaryReason = issues.map((x) => (x.kind === 'out_of_scope' ? '超纲拦截' : x.kind === 'self_check_mismatch' ? '答案验算分歧' : x.kind === 'insufficient' ? '条件缺陷' : '题干雷同'))[0];
    opts.onProgress?.(
      'repairing',
      `第 ${index + 1}/${total} 题触发 Verifier「${summaryReason}」，正在自动回炉修正（第 ${repairedRounds} 轮）…`,
    );

    const repairPrompt = `以下是你刚才生成的第 ${index + 1} 题初稿 JSON：
<draft_question>
${JSON.stringify(current)}
</draft_question>

审题校验器（Verifier）发现了以下必须修正的问题：
${issues.map((it, idx) => `${idx + 1}. ${it.repairInstruction}`).join('\n')}

请在保持题型为「${expectedType}」、难度为「${body.params.difficulty}」的前提下修正该题，确保题干条件严谨自洽、答案与分步解析完全一致且严格符合教学进度范围。只输出修正后的完整 JSON 对象。`;

    try {
      current = await chatJson(llmCtx, {
        role: 'reasoning',
        system: systemPrompt,
        userText: repairPrompt,
        schema: questionOutputSchema,
        schemaName: 'question_repair',
        validate: shapeValidate,
      });
    } catch (e) {
      if (llmCtx.signal.aborted) throw e;
      residualIssues = issues;
      break;
    }
  }

  // 若重修上限后仍有未消除分歧，如实写入题卡警示
  const mergedChecks: { kind: string; message: string }[] = [...current.checks];
  for (const issue of residualIssues) {
    const mappedKind =
      issue.kind === 'out_of_scope'
        ? 'out_of_scope'
        : issue.kind === 'self_check_mismatch'
          ? 'self_check_mismatch'
          : issue.kind === 'insufficient'
            ? 'insufficient'
            : 'other';
    mergedChecks.push({ kind: mappedKind, message: issue.teacherWarning });
  }

  // 3. 按需自动串联确定性题图合成（FigureSpec + 几何求解一致性检查）
  const shouldAutoFigure =
    (teachingCtx ? teachingCtx.autoFigure : true) &&
    (Boolean(current.needsFigure) || STEM_NEEDS_FIGURE_RE.test(current.stem));

  let autoFigure: FigureResult | undefined;
  if (shouldAutoFigure) {
    opts.onProgress?.('figuring', `正在为第 ${index + 1}/${total} 题自动构建并校验确定性题图…`);
    autoFigure = await synthesizeAutoFigureForQuestion(llmCtx, current, {
      subject: body.params.subject,
      grade: body.params.grade,
      figureConditions: extractFigureConditionsFromRequest(body),
    });
  }

  return { question: { ...current, checks: mergedChecks }, autoFigure, repairedRounds };
}
