// 将后端 Verifier Loop 自动构建并校验通过的 FigureSpec 在本机浏览器端确定性渲染为 PNG 资源，并挂到草稿题上。
// 遵循不存内联 Base64 的架构约定：图片本体存入 assets 库，题目上只存 FigureRef（assetId + sha + ai.spec）。
import type { FigureResponse } from '../../ai/api';
import type { Question } from '../../ai/types';
import { createFigureAsset } from '../figureAssets';
import { candidateFromResponse, makeAiMeta } from './aiFigure';
import { renderFigureCanvas } from './render';

export async function materializeAutoFigure(question: Question, autoFigure?: FigureResponse): Promise<Question> {
  if (!autoFigure || typeof document === 'undefined') return question;
  const cand = candidateFromResponse(autoFigure, question, 'stem');
  if (!cand.ok || cand.issues.length) return question;
  try {
    const canvas = renderFigureCanvas(cand.spec);
    const now = Date.now();
    const ref = await createFigureAsset(canvas, { origin: 'ai' });
    const aiMeta = makeAiMeta(cand, 'stem', '出题自动配图', now, now);
    return {
      ...question,
      figure: {
        required: true,
        image: {
          ...ref,
          ai: aiMeta,
        },
      },
    };
  } catch {
    return question;
  }
}
