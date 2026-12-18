import type { FigureRef, Question } from '../ai/types';
import type { FigureSpec } from './ai/dsl';
import { FigureImage } from './FigureImage';
import { explanationFiguresOf } from './model';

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
export function ExplanationFigureView({ fig, maxH = 200, stemSpec, clickToZoom = false, label = '解析图' }: { fig?: FigureRef; maxH?: number; stemSpec?: FigureSpec; clickToZoom?: boolean; label?: string }) {
  if (!fig) return null;
  return <FigureImage className="q-figure" assetId={fig.assetId} width={fig.width} height={fig.height} maxH={maxH} scale={fig.scale} label={label} ai={fig.ai} stemSpec={stemSpec} clickToZoom={clickToZoom} />;
}

/** 全部解析图：整题图 + 按小问图；只给教师版与题卡答案区。 */
export function ExplanationFiguresView({ q, maxH = 200, clickToZoom = false }: { q: Question; maxH?: number; clickToZoom?: boolean }) {
  const items = explanationFiguresOf(q);
  if (!items.length) return null;
  const stemSpec = q.figure?.image?.ai?.spec;
  return (
    <>
      {items.map((it) => (
        <div key={it.key} className="q-expl-fig">
          {it.label && <div className="q-expl-fig-label">{it.label}</div>}
          <ExplanationFigureView fig={it.figure} maxH={maxH} stemSpec={stemSpec} clickToZoom={clickToZoom} label={it.label ? `${it.label}解析图` : '解析图'} />
        </div>
      ))}
    </>
  );
}
