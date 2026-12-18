// 复用 drawFigure 的排版和图元路径。SVG 只接受固定的绘制操作，文字仅作 XML 文本。
import { analyzeFigure, type FigureSpec } from './dsl';
import { annotationLayer, drawFigure, type Ctx } from './render';

const escapeXml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
function n(v: number) {
  if (!Number.isFinite(v)) throw new Error('绘图坐标无效');
  return Number(v.toFixed(3));
}

export function renderFigureSvg(spec: FigureSpec, measure: Pick<Ctx, 'measureText' | 'font'> | null = document.createElement('canvas').getContext('2d'), stem?: FigureSpec) {
  if (!measure) throw new Error('浏览器无法测量文字');
  const a = analyzeFigure(spec, { target: 'explanation' });
  if (!a.spec || a.errors.length) throw new Error(a.errors.join('；'));
  const defs: string[] = [], parts: string[] = [];
  const stack: (() => void)[] = [];
  let path = '', dash = '', clips = 0;
  const pair = (x: number, y: number) => n(x) + ' ' + n(y);
  const rect = (x: number, y: number, w: number, h: number) => 'M' + pair(x, y) + 'h' + n(w) + 'v' + n(h) + 'h' + n(-w) + 'Z';
  const ctx: Ctx = {
    lineWidth: 1, lineCap: 'butt', lineJoin: 'miter', strokeStyle: '#000', fillStyle: '#000',
    textAlign: 'left', textBaseline: 'middle', font: '10px serif',
    save() {
      const { lineWidth, lineCap, lineJoin, strokeStyle, fillStyle, font, textAlign, textBaseline } = ctx;
      const prevDash = dash, depth = clips;
      stack.push(() => {
        Object.assign(ctx, { lineWidth, lineCap, lineJoin, strokeStyle, fillStyle, font, textAlign, textBaseline });
        dash = prevDash;
        parts.push('</g>'.repeat(clips - depth));
        clips = depth;
      });
    },
    restore() { stack.pop()?.(); },
    beginPath() { path = ''; },
    closePath() { path += 'Z'; },
    moveTo(x, y) { path += 'M' + pair(x, y); },
    lineTo(x, y) { path += 'L' + pair(x, y); },
    quadraticCurveTo(x1, y1, x, y) { path += 'Q' + pair(x1, y1) + ' ' + pair(x, y); },
    rect(x, y, w, h) { path += rect(x, y, w, h); },
    arc(x, y, r, start, end, ccw) { ctx.ellipse(x, y, r, r, 0, start, end, ccw); },
    ellipse(x, y, rx, ry, rotation, start, end, ccw) {
      const cos = Math.cos(rotation), sin = Math.sin(rotation);
      const at = (t: number) => pair(x + rx * Math.cos(t) * cos - ry * Math.sin(t) * sin, y + ry * Math.sin(t) * cos + rx * Math.cos(t) * sin);
      const turn = Math.PI * 2;
      const delta = (end - start) * (ccw ? -1 : 1);
      const sweep = delta >= turn ? turn : ((delta % turn) + turn) % turn;
      const arc = (t: number, large: number) => 'A' + pair(rx, ry) + ' ' + n(rotation * 180 / Math.PI) + ' ' + large + ' ' + (ccw ? 0 : 1) + ' ' + at(t);
      path += (path ? 'L' : 'M') + at(start);
      // 同起止点的 SVG 弧为空。整圆分成两段。
      if (sweep >= turn - 1e-10) path += arc(start + Math.PI, 0) + arc(start, 0);
      else if (sweep) path += arc(end, sweep > Math.PI ? 1 : 0);
    },
    setLineDash(values) {
      const pattern = Array.from(values, n).join(' ');
      dash = pattern ? ' stroke-dasharray="' + pattern + '"' : '';
    },
    stroke() {
      parts.push(`<path d="${path}" fill="none" stroke="${ctx.strokeStyle}" stroke-width="${n(ctx.lineWidth)}" stroke-linecap="${ctx.lineCap}" stroke-linejoin="${ctx.lineJoin}"${dash}/>`);
    },
    clip() {
      const id = 'clip' + defs.length;
      defs.push(`<clipPath id="${id}"><path d="${path}"/></clipPath>`);
      parts.push(`<g clip-path="url(#${id})">`);
      clips++;
    },
    fill() { parts.push(`<path d="${path}" fill="${ctx.fillStyle}"/>`); },
    fillRect(x, y, w, h) { parts.push(`<path d="${rect(x, y, w, h)}" fill="${ctx.fillStyle}"/>`); },
    measureText(text) {
      measure.font = ctx.font;
      return measure.measureText(text);
    },
    fillText(text, x, y) {
      parts.push(`<text x="${n(x)}" y="${n(y)}" fill="${ctx.fillStyle}" style="font: ${escapeXml(ctx.font)}" dominant-baseline="central" xml:space="preserve">${escapeXml(text)}</text>`);
    },
  };
  const layer = stem && annotationLayer(stem, a.spec);
  if (layer) {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, layer.width, layer.height);
    parts.push(`<g transform="translate(${layer.left} ${layer.top})">`);
  }
  const base = drawFigure(ctx, stem ?? a.spec);
  if (layer) {
    parts.push('</g>');
    layer.draw(ctx);
  }
  const { width, height } = layer ?? base;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><defs>${defs.join('')}</defs>${parts.join('')}</svg>`;
}
