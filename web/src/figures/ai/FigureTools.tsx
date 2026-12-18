import { useState } from 'react';
import { downloadBlob, stamp } from '../../export/download';
import { analyzeFigure, DIRS, LINE_STYLES, type CheckContext, type FigureIssue, type FigureSpec } from './dsl';
import { renderFigureCanvas, type StemLayer } from './render';
import { renderFigureSvg } from './svg';

const positions = { auto: '自动', N: '上', NE: '右上', E: '右', SE: '右下', S: '下', SW: '左下', W: '左', NW: '左上' };
const strokes = { solid: '实线', dashed: '虚线', dotted: '点线' };

export function FigureTools({ spec, stem, context, disabled, existing, onChange }: {
  spec: FigureSpec;
  stem?: StemLayer;
  context: CheckContext;
  disabled: boolean;
  existing?: boolean;
  onChange: (spec: FigureSpec, canvas: HTMLCanvasElement, issues: FigureIssue[]) => void;
}) {
  const [selection, setSelection] = useState('');
  const [error, setError] = useState('');
  const choices = [
    ...spec.points.flatMap((p, i) => p.label === '' || i < (stem?.spec.points.length ?? 0) ? [] : [{ key: 'p' + i, title: '点名 ' + (p.label || p.id) }]),
    ...spec.items.flatMap((s, i) => s.type === 'segment' && i >= (stem?.spec.items.length ?? 0) ? [{ key: 's' + i, title: '线段 ' + s.from + s.to }] : []),
  ];
  const key = choices.find(c => c.key === selection)?.key ?? choices[0]?.key;
  const index = Number(key?.slice(1));
  const point = key?.startsWith('p') ? spec.points[index] : undefined;
  const segment = spec.items[index];

  const apply = (next: FigureSpec, download = false) => {
    setError('');
    try {
      const a = analyzeFigure(next, context);
      if (!a.spec || a.errors.length) return setError(a.errors.join('；'));
      if (download) {
        const svg = renderFigureSvg(a.spec, undefined, stem?.spec);
        const name = context.target === 'stem' ? '题图' : '解析图';
        downloadBlob(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }), name + '-' + stamp() + '.svg');
      } else onChange(a.spec, renderFigureCanvas(a.spec, undefined, stem), a.issues);
    } catch (e) {
      setError(e instanceof Error ? e.message : '绘图失败');
    }
  };
  return (
    <div className="fig-local-tools">
      {existing ? (
        <button type="button" className="btn-plain btn-sm" disabled={disabled} onClick={() => apply(spec)}>本机编辑已有图</button>
      ) : key && (
        <>
          <select className="field" aria-label="选择图元" value={key} disabled={disabled} onChange={e => setSelection(e.target.value)}>
            {choices.map(c => <option key={c.key} value={c.key}>{c.title}</option>)}
          </select>
          {point ? (
            <select className="field" aria-label="点名方位" value={point.pos ?? 'auto'} disabled={disabled} onChange={e => {
              const pos = DIRS.find(d => d === e.target.value);
              apply({ ...spec, points: spec.points.map((p, i) => i === index ? { ...p, pos } : p) });
            }}>
              {DIRS.map(d => <option key={d} value={d}>{positions[d]}</option>)}
            </select>
          ) : segment?.type === 'segment' && (
            <select className="field" aria-label="线型" value={segment.style ?? 'solid'} disabled={disabled} onChange={e => {
              const style = LINE_STYLES.find(d => d === e.target.value);
              apply({ ...spec, items: spec.items.map((s, i) => i === index ? { ...segment, style } : s) });
            }}>
              {LINE_STYLES.map(d => <option key={d} value={d}>{strokes[d]}</option>)}
            </select>
          )}
        </>
      )}
      <button type="button" className="btn-plain btn-sm" disabled={disabled} onClick={() => apply(spec, true)}>导出 SVG</button>
      {error && <div className="notice error small" role="alert">{error}</div>}
    </div>
  );
}
