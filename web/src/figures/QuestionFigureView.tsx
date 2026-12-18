import type { FigureRef, Question } from '../ai/types';
import type { FigureSpec } from './ai/dsl';
import { FigureImage } from './FigureImage';

/** 题干下方的题图；需要图但没有时显示醒目的「待补图」占位（不静默缺图）。 */
export function QuestionFigureView({ q, maxH = 240, clickToZoom = false }: { q: Question; maxH?: number; clickToZoom?: boolean }) {
  const img = q.figure?.image;
  if (img) return <FigureImage className="q-figure" assetId={img.assetId} width={img.width} height={img.height} maxH={maxH} scale={img.scale} ai={img.ai} clickToZoom={clickToZoom} />;
  if (q.figure?.required)
    return (
      <div className="figure-box is-pending" role="note">
        待补图：本题需要配图，尚未挂图
      </div>
    );
  return null;
}

/** 解析图：只在答案区（教师视角）出现。 */
export function ExplanationFigureView({ fig, maxH = 200, stemSpec, clickToZoom = false }: { fig?: FigureRef; maxH?: number; stemSpec?: FigureSpec; clickToZoom?: boolean }) {
  if (!fig) return null;
  return <FigureImage className="q-figure" assetId={fig.assetId} width={fig.width} height={fig.height} maxH={maxH} scale={fig.scale} label="解析图" ai={fig.ai} stemSpec={stemSpec} clickToZoom={clickToZoom} />;
}
