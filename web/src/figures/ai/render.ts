// AI 题图的确定性渲染：FigureSpec → Canvas 2D。
// 只读取已校验的绘图描述，不执行任何来自模型的代码；表达式由白名单解析器求值。
// 输出固定宽度的高分辨率位图（长边 ≈ 1200 px），存成 PNG 资源后与其他题图完全一样地用于题卡、PDF、PNG。
import { compileFn, dist, evalConst, figureAdditions, resolveFigure, type FigureSpec, type ItemSpec, type Num, type Resolved, type Vec } from './dsl';
import { chemRuns } from '../../subjects/chem';

export const FIGURE_RENDER_WIDTH = 1200;

/** 渲染所需的最小 Canvas 接口（便于在 Node 中用记录型假 ctx 验证） */
export type Ctx = Pick<
  CanvasRenderingContext2D,
  | 'save' | 'restore' | 'beginPath' | 'closePath' | 'moveTo' | 'lineTo' | 'arc' | 'ellipse' | 'rect' | 'quadraticCurveTo'
  | 'stroke' | 'fill' | 'clip' | 'fillRect' | 'fillText' | 'measureText' | 'setLineDash'
> & {
  lineWidth: number;
  strokeStyle: string | CanvasGradient | CanvasPattern;
  fillStyle: string | CanvasGradient | CanvasPattern;
  font: string;
  textAlign: CanvasTextAlign;
  textBaseline: CanvasTextBaseline;
  lineCap: CanvasLineCap;
  lineJoin: CanvasLineJoin;
};

const INK: Record<string, string> = { black: '#111111', gray: '#777777', blue: '#1f5fbf', red: '#c62828' };
const FILL: Record<string, string> = { light: '#ececec', gray: '#c4c4c4' };
const SERIF = '"Times New Roman", Times, "Songti SC", "SimSun", "Noto Serif CJK SC", serif';

type Box = { x: number; y: number; w: number; h: number };
type Seg = [Vec, Vec];

const norm = (v: Vec): Vec => {
  const l = Math.hypot(v.x, v.y);
  return l < 1e-12 ? { x: 0, y: 0 } : { x: v.x / l, y: v.y / l };
};
const boxesOverlap = (a: Box, b: Box) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

function segHitsBox(s: Seg, b: Box): boolean {
  const [p, q] = s;
  if (Math.max(p.x, q.x) < b.x || Math.min(p.x, q.x) > b.x + b.w ||
      Math.max(p.y, q.y) < b.y || Math.min(p.y, q.y) > b.y + b.h) return false;
  const inside = (v: Vec) => v.x >= b.x && v.x <= b.x + b.w && v.y >= b.y && v.y <= b.y + b.h;
  if (inside(p) || inside(q)) return true;
  const edges: Seg[] = [
    [{ x: b.x, y: b.y }, { x: b.x + b.w, y: b.y }],
    [{ x: b.x + b.w, y: b.y }, { x: b.x + b.w, y: b.y + b.h }],
    [{ x: b.x + b.w, y: b.y + b.h }, { x: b.x, y: b.y + b.h }],
    [{ x: b.x, y: b.y + b.h }, { x: b.x, y: b.y }],
  ];
  const cr = (a: Vec, b2: Vec, c: Vec) => (b2.x - a.x) * (c.y - a.y) - (b2.y - a.y) * (c.x - a.x);
  return edges.some(([c, d]) => cr(p, q, c) * cr(p, q, d) < 0 && cr(c, d, p) * cr(c, d, q) < 0);
}

// ---------------- 文字：下标 _x / _{..}、上标 ^x / ^{..}；字母变量斜体 ----------------

type Run = { text: string; kind: 'n' | 'sub' | 'sup'; italic: boolean };

export function richRuns(src: string, forceItalicLatin = false): Run[] {
  const raw: { text: string; kind: Run['kind'] }[] = [];
  let i = 0;
  let buf = '';
  const flush = () => {
    if (buf) raw.push({ text: buf, kind: 'n' });
    buf = '';
  };
  while (i < src.length) {
    const c = src[i];
    if ((c === '_' || c === '^') && i + 1 < src.length) {
      flush();
      let t: string;
      if (src[i + 1] === '{') {
        const end = src.indexOf('}', i + 2);
        t = end < 0 ? src.slice(i + 2) : src.slice(i + 2, end);
        i = end < 0 ? src.length : end + 1;
      } else {
        t = src[i + 1];
        i += 2;
      }
      raw.push({ text: t, kind: c === '_' ? 'sub' : 'sup' });
      continue;
    }
    buf += c;
    i++;
  }
  flush();
  // 拆出拉丁字母组决定斜体：单个字母（前面不是数字，排除单位「10 N」）、2–3 个大写字母（AB、ABC）
  const out: Run[] = [];
  for (const r of raw) {
    if (r.kind !== 'n') {
      out.push({ ...r, italic: forceItalicLatin ? /^[A-Za-z]+$/.test(r.text) : /^[a-z]$/.test(r.text) });
      continue;
    }
    const parts = r.text.split(/([A-Za-z]+)/).filter(Boolean);
    let prev = out.length ? out[out.length - 1].text : '';
    for (const p of parts) {
      let italic = false;
      if (/^[A-Za-z]+$/.test(p)) {
        const before = prev.replace(/\s+$/, '').slice(-1);
        const afterNumber = /[0-9.]/.test(before);
        italic = forceItalicLatin || (!afterNumber && (p.length === 1 || (p.length <= 3 && p === p.toUpperCase())));
      }
      out.push({ text: p, kind: 'n', italic });
      prev = p;
    }
  }
  return out;
}

function runFont(r: Run, size: number) {
  const s = r.kind === 'n' ? size : size * 0.68;
  return `${r.italic ? 'italic ' : ''}${Math.round(s)}px ${SERIF}`;
}

function measureRich(ctx: Ctx, runs: Run[], size: number): { w: number; h: number } {
  let w = 0;
  for (const r of runs) {
    ctx.font = runFont(r, size);
    w += ctx.measureText(r.text).width + (r.italic ? size * 0.04 : 0);
  }
  return { w, h: size * 1.15 };
}

function drawRich(ctx: Ctx, runs: Run[], cx: number, cy: number, size: number, color: string) {
  const { w } = measureRich(ctx, runs, size);
  let x = cx - w / 2;
  ctx.fillStyle = color;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  for (const r of runs) {
    ctx.font = runFont(r, size);
    const dy = r.kind === 'sub' ? size * 0.28 : r.kind === 'sup' ? -size * 0.32 : 0;
    ctx.fillText(r.text, x, cy + dy);
    x += ctx.measureText(r.text).width + (r.italic ? size * 0.04 : 0);
  }
}

// ---------------- 数值刻度 ----------------

export function niceStep(range: number, target = 8): number {
  const raw = range / target;
  const p = 10 ** Math.floor(Math.log10(raw));
  const m = raw / p;
  return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p;
}
export function fmtNum(v: number): string {
  const r = Math.round(v * 1000) / 1000;
  const s = Math.abs(r) < 1e-9 ? '0' : String(r);
  return s.replace('-', '−');
}

// ---------------- 主入口 ----------------

export interface RenderResult {
  width: number;
  height: number;
}

/** 计算画布尺寸（不绘制）。 */
export function figureSize(spec: FigureSpec, W = FIGURE_RENDER_WIDTH): RenderResult {
  if (spec.kind === 'numberline') return { width: W, height: numberLineHeight(spec, W) };
  if (spec.kind === 'chart') return { width: W, height: Math.round(W * (spec.chart?.type === 'pie' ? 0.72 : 0.66)) + (spec.caption ? Math.round(W * 0.06) : 0) };
  return sceneLayout(spec, resolveFigure(spec), W).size;
}

/** 在 ctx 上绘制（ctx 尺寸应为 figureSize 的结果）。 */
export function drawFigure(ctx: Ctx, spec: FigureSpec, W = FIGURE_RENDER_WIDTH): RenderResult {
  const size = figureSize(spec, W);
  ctx.save();
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, size.width, size.height);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  if (spec.kind === 'numberline') drawNumberLine(ctx, spec, W, size.height);
  else if (spec.kind === 'chart') drawChart(ctx, spec, W, size.height);
  else drawScene(ctx, spec, resolveFigure(spec), W);
  if (spec.caption) {
    const U = W / 400;
    drawRich(ctx, richRuns(spec.caption), W / 2, size.height - 9 * U, 12 * U, INK.black);
  }
  ctx.restore();
  return size;
}

/** 锁定底图比例和标签布局。示意图新增点超出画幅时只补白，不缩放或挪动图元。 */
export function annotationLayer(stem: FigureSpec, spec: FigureSpec, W = FIGURE_RENDER_WIDTH) {
  const additions = figureAdditions(stem, spec);
  if (!additions) throw new Error('解析图没有保留当前题图，已停止绘制。请重新生成解析标注。');
  const layout = sceneLayout(stem, resolveFigure(stem), W);
  const resolved = resolveFigure(spec);
  const { size, toPx, U, world, plot } = layout;
  let left = 0, right = 0, top = 0, bottom = 0;
  if (stem.kind === 'diagram') {
    // 高窄底图可能自带横向空白。即使不扩画布，也要让函数和裁剪范围包含新增点。
    const include = (p: Vec) => {
      world.minX = Math.min(world.minX, p.x);
      world.maxX = Math.max(world.maxX, p.x);
      world.minY = Math.min(world.minY, p.y);
      world.maxY = Math.max(world.maxY, p.y);
    };
    for (const point of additions.points) include(resolved.pts.get(point.id)!);
    for (const it of additions.items) {
      if (it.type === 'polyline') {
        for (const p of it.points) if (typeof p !== 'string') include({ x: evalConst(p[0]), y: evalConst(p[1]) });
      } else if (it.type === 'function' && it.domain) {
        const f = compileFn(it.expr);
        for (const x of it.domain.map(evalConst)) if (Number.isFinite(f(x))) include({ x, y: f(x) });
      }
    }
    const min = toPx({ x: world.minX, y: world.maxY });
    const max = toPx({ x: world.maxX, y: world.minY });
    left = Math.max(0, Math.round(16 * U - min.x));
    right = Math.max(0, Math.round(max.x + 16 * U - size.width));
    top = Math.max(0, Math.round(16 * U - min.y));
    bottom = Math.max(0, Math.round(max.y + (stem.caption ? 34 : 16) * U - size.height));
    plot.x = min.x + left;
    plot.y = min.y + top;
    plot.w = max.x - min.x;
    plot.h = max.y - min.y;
  }
  const width = size.width + left + right, height = size.height + top + bottom;
  if (!(width <= W * 2 && height <= W * 2)) throw new Error('解析标注超出可绘制范围，请缩短示意图的标注距离。');
  layout.size = { width, height };
  layout.toPx = v => {
    const p = toPx(v);
    return { x: p.x + left, y: p.y + top };
  };
  return {
    width, height, left, top, baseSize: size,
    draw(ctx: Ctx) {
      ctx.save();
      ctx.lineCap = ctx.lineJoin = 'round';
      drawScene(ctx, { ...spec, ...additions, axes: undefined }, resolved, width, layout);
      ctx.restore();
    },
  };
}

export type StemLayer = { spec: FigureSpec; image: CanvasImageSource & RenderResult };

/** 浏览器：锁定题图时在新画布上复制已核对的原图，不改动缓存中的题图。 */
export function renderFigureCanvas(spec: FigureSpec, W = FIGURE_RENDER_WIDTH, stem?: StemLayer): HTMLCanvasElement {
  const layer = stem && annotationLayer(stem.spec, spec, W);
  const { width, height } = layer ?? figureSize(spec, W);
  const c = document.createElement('canvas');
  c.width = width;
  c.height = height;
  const ctx = c.getContext('2d');
  if (!ctx) throw new Error('浏览器无法创建画布');
  if (stem && layer) {
    if (stem.image.width !== layer.baseSize.width || stem.image.height !== layer.baseSize.height)
      throw new Error('题图尺寸与绘图描述不符，无法对齐解析标注。请先核对题图。');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(stem.image, layer.left, layer.top);
    layer.draw(ctx);
  } else drawFigure(ctx, spec, W);
  return c;
}

// ---------------- 场景（几何 / 坐标 / 立体 / 示意） ----------------

interface Layout {
  size: RenderResult;
  toPx: (v: Vec) => Vec;
  sx: number;
  sy: number;
  /** 世界坐标范围 */
  world: { minX: number; maxX: number; minY: number; maxY: number };
  /** 绘图区（像素） */
  plot: Box;
  U: number;
}

function sampleFn(expr: string, x0: number, x1: number, n: number): Vec[] {
  const f = compileFn(expr);
  const out: Vec[] = [];
  for (let i = 0; i <= n; i++) {
    const x = x0 + ((x1 - x0) * i) / n;
    out.push({ x, y: f(x) });
  }
  return out;
}

function rectCorners(it: Extract<ItemSpec, { type: 'rect' }>, r: Resolved): Vec[] {
  const o = typeof it.at === 'string' ? r.pts.get(it.at)! : { x: evalConst(it.at[0]), y: evalConst(it.at[1]) };
  const w = evalConst(it.w);
  const h = evalConst(it.h);
  const a = ((it.angle !== undefined ? evalConst(it.angle) : 0) * Math.PI) / 180;
  const rot = (x: number, y: number) => ({ x: o.x + x * Math.cos(a) - y * Math.sin(a), y: o.y + x * Math.sin(a) + y * Math.cos(a) });
  return [rot(0, 0), rot(w, 0), rot(w, h), rot(0, h)];
}

function arcGeometry(it: Extract<ItemSpec, { type: 'arc' }>, r: Resolved) {
  const center = r.pts.get(it.center)!;
  const a = r.pts.get(it.from)!;
  const b = r.pts.get(it.to)!;
  const radius = dist(center, a);
  const start = Math.atan2(a.y - center.y, a.x - center.x);
  let end = Math.atan2(b.y - center.y, b.x - center.x);
  if (end < start) end += 2 * Math.PI;
  const at = (t: number) => ({ x: center.x + radius * Math.cos(t), y: center.y + radius * Math.sin(t) });
  return { center, radius, start, end, at };
}

function sceneLayout(spec: FigureSpec, r: Resolved, W: number): Layout {
  const U = W / 400;
  const hasAxes = !!spec.axes;
  const M = (hasAxes ? 20 : 16) * U;
  const capH = spec.caption ? 18 * U : 0;
  let minX: number, maxX: number, minY: number, maxY: number;
  if (spec.view) {
    [minX, maxX] = [evalConst(spec.view.x[0]), evalConst(spec.view.x[1])];
    [minY, maxY] = [evalConst(spec.view.y[0]), evalConst(spec.view.y[1])];
  } else {
    const vs: Vec[] = [...r.pts.values()];
    for (const it of spec.items) {
      if (it.type === 'circle') {
        const c = r.pts.get(it.center)!;
        const rad = it.radius !== undefined ? evalConst(it.radius) : dist(c, r.pts.get(it.through!)!);
        vs.push({ x: c.x - rad, y: c.y - rad }, { x: c.x + rad, y: c.y + rad });
      } else if (it.type === 'arc') {
        const { start, end, at } = arcGeometry(it, r);
        const quarter = Math.PI / 2;
        for (let k = Math.ceil(start / quarter); k * quarter <= end; k++) vs.push(at(k * quarter));
      } else if (it.type === 'rect') vs.push(...rectCorners(it, r));
      else if (SUBJECT_ITEMS.has(it.type)) vs.push(...subjectExtent(it, r));
      else if (it.type === 'text' && typeof it.at !== 'string') vs.push({ x: evalConst(it.at[0]), y: evalConst(it.at[1]) });
      else if (it.type === 'polyline') {
        for (const p of it.points) if (typeof p !== 'string') vs.push({ x: evalConst(p[0]), y: evalConst(p[1]) });
      } else if (it.type === 'function' || it.type === 'area') {
        const d = it.domain ?? [-5, 5];
        for (const v of sampleFn(it.expr, evalConst(d[0]), evalConst(d[1]), 60)) if (Number.isFinite(v.y) && Math.abs(v.y) < 1e6) vs.push(v);
      }
    }
    if (!vs.length) vs.push({ x: 0, y: 0 }, { x: 1, y: 1 });
    minX = Math.min(...vs.map((v) => v.x));
    maxX = Math.max(...vs.map((v) => v.x));
    minY = Math.min(...vs.map((v) => v.y));
    maxY = Math.max(...vs.map((v) => v.y));
    // 退化（全在一条水平/竖直线上）时补出合理范围
    const span = Math.max(maxX - minX, maxY - minY, 1e-6);
    if (maxX - minX < span * 0.15) {
      const c = (minX + maxX) / 2;
      minX = c - span * 0.075;
      maxX = c + span * 0.075;
    }
    if (maxY - minY < span * 0.15) {
      const c = (minY + maxY) / 2;
      minY = c - span * 0.075;
      maxY = c + span * 0.075;
    }
  }
  const bw = maxX - minX;
  const bh = maxY - minY;
  const equal = spec.equalScale !== false;
  const plotW = W - 2 * M;
  let sx: number, sy: number, H: number;
  if (equal) {
    sx = sy = plotW / bw;
    H = bh * sy + 2 * M;
    const maxH = W * 1.05;
    const minH = W * 0.32;
    if (H > maxH) {
      sy = sx = (maxH - 2 * M) / bh;
      H = maxH;
    } else if (H < minH) H = minH;
  } else {
    sx = plotW / bw;
    H = Math.max(W * 0.5, Math.min(W * 0.85, W * (bh / bw)));
    sy = (H - 2 * M) / bh;
  }
  const contentW = bw * sx;
  const contentH = bh * sy;
  const ox = (W - contentW) / 2;
  const oy = (H - contentH) / 2;
  const toPx = (v: Vec): Vec => ({ x: ox + (v.x - minX) * sx, y: oy + (maxY - v.y) * sy });
  return {
    size: { width: W, height: Math.round(H + capH) },
    toPx,
    sx,
    sy,
    world: { minX, maxX, minY, maxY },
    plot: { x: ox, y: oy, w: contentW, h: contentH },
    U,
  };
}

function strokeStyle(ctx: Ctx, U: number, it: { style?: string; color?: string; weight?: string }) {
  ctx.strokeStyle = INK[it.color ?? 'black'];
  ctx.lineWidth = (it.weight === 'bold' ? 2.1 : it.weight === 'thin' ? 0.8 : 1.3) * U;
  ctx.setLineDash(it.style === 'dashed' ? [4.5 * U, 3 * U] : it.style === 'dotted' ? [0.2 * U, 2.6 * U] : []);
}

function hatch(ctx: Ctx, U: number, box: Box, cross = false) {
  // 图元可以远大于显式视窗，限制纹理规模以免卡住主线程。
  if ((box.w + 2 * box.h) / U > 8000) throw new Error('阴影范围过大，请扩大可视范围或缩小图形。');
  ctx.save();
  ctx.clip();
  ctx.strokeStyle = '#555555';
  ctx.lineWidth = 0.6 * U;
  ctx.setLineDash([]);
  const step = 4 * U;
  ctx.beginPath();
  for (let d = -box.h; d < box.w + box.h; d += step) {
    ctx.moveTo(box.x + d, box.y + box.h);
    ctx.lineTo(box.x + d + box.h, box.y);
    if (cross) {
      ctx.moveTo(box.x + d, box.y);
      ctx.lineTo(box.x + d + box.h, box.y + box.h);
    }
  }
  ctx.stroke();
  ctx.restore();
}

function applyFill(ctx: Ctx, U: number, fill: string | undefined, bbox: Box) {
  if (!fill || fill === 'none') return;
  if (fill === 'hatch') hatch(ctx, U, bbox);
  else {
    ctx.fillStyle = FILL[fill] ?? FILL.light;
    ctx.fill();
  }
}

function polyBox(ps: Vec[]): Box {
  const xs = ps.map((p) => p.x);
  const ys = ps.map((p) => p.y);
  return { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
}

function arrowHead(ctx: Ctx, U: number, tip: Vec, dir: Vec, color: string) {
  const d = norm(dir);
  const n = { x: -d.y, y: d.x };
  const L = 5.5 * U;
  const Wd = 2.2 * U;
  ctx.save();
  ctx.setLineDash([]);
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(tip.x, tip.y);
  ctx.lineTo(tip.x - d.x * L + n.x * Wd, tip.y - d.y * L + n.y * Wd);
  ctx.lineTo(tip.x - d.x * L * 0.75, tip.y - d.y * L * 0.75);
  ctx.lineTo(tip.x - d.x * L - n.x * Wd, tip.y - d.y * L - n.y * Wd);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function line(ctx: Ctx, a: Vec, b: Vec) {
  ctx.beginPath();
  ctx.moveTo(a.x, a.y);
  ctx.lineTo(b.x, b.y);
  ctx.stroke();
}

/** 直线/射线在绘图区内的延伸端点 */
function extendTo(box: Box, p: Vec, d: Vec): Vec {
  let t = Infinity;
  if (d.x > 1e-12) t = Math.min(t, (box.x + box.w - p.x) / d.x);
  if (d.x < -1e-12) t = Math.min(t, (box.x - p.x) / d.x);
  if (d.y > 1e-12) t = Math.min(t, (box.y + box.h - p.y) / d.y);
  if (d.y < -1e-12) t = Math.min(t, (box.y - p.y) / d.y);
  if (!Number.isFinite(t) || t < 0) t = 0;
  return { x: p.x + d.x * t, y: p.y + d.y * t };
}

class Labeler {
  placed: Box[] = [];
  obstacles: Seg[] = [];
  constructor(
    private ctx: Ctx,
    private W: number,
    private H: number,
  ) {}
  /** 在锚点附近按偏好方向放标签，避开已放标签与线条。返回放置的盒子。 */
  place(text: string, anchor: Vec, pref: Vec, size: number, gap: number, opts: { italicLatin?: boolean; fixed?: boolean; color?: string } = {}) {
    const runs = richRuns(text, opts.italicLatin);
    const m = measureRich(this.ctx, runs, size);
    const p = norm(pref);
    const pd = p.x === 0 && p.y === 0 ? { x: 0.7071, y: -0.7071 } : p;
    const preferred = Math.atan2(pd.y, pd.x);
    let best: { box: Box; c: Vec; score: number } | undefined;
    // 第一圈全部有冲突时才向外寻找空位。手动指定的方向优先保留。
    for (let idx = 0; idx < (opts.fixed ? 1 : 32); idx++) {
      let score = idx * 0.6;
      if (best && score >= best.score) break;
      const k = idx % 16;
      const a = preferred + (k % 2 ? 1 : -1) * Math.ceil(k / 2) * (Math.PI / 8);
      const d = { x: Math.cos(a), y: Math.sin(a) };
      const ext = Math.abs(d.x) * (m.w / 2) + Math.abs(d.y) * (m.h / 2);
      const distance = gap + ext + (idx >= 16 ? size * 0.9 : 0);
      const c = { x: anchor.x + d.x * distance, y: anchor.y + d.y * distance };
      if (opts.fixed) {
        c.x = Math.max(2 + m.w / 2, Math.min(this.W - 2 - m.w / 2, c.x));
        c.y = Math.max(2 + m.h / 2, Math.min(this.H - 2 - m.h / 2, c.y));
      }
      const box = { x: c.x - m.w / 2, y: c.y - m.h / 2, w: m.w, h: m.h };
      const shrink = { x: box.x + 1, y: box.y + 1, w: box.w - 2, h: box.h - 2 };
      for (const b of this.placed) if (boxesOverlap(shrink, b)) score += 40;
      for (const s of this.obstacles) if (segHitsBox(s, shrink)) score += 12;
      if (box.x < 2 || box.y < 2 || box.x + box.w > this.W - 2 || box.y + box.h > this.H - 2) score += 200;
      if (!best || score < best.score) best = { box, c, score };
    }
    const b = best!;
    this.placed.push(b.box);
    drawRich(this.ctx, runs, b.c.x, b.c.y, size, opts.color ?? INK.black);
    return b.box;
  }
}

function defaultLabel(id: string): string {
  const m = /^([A-Za-z]+)(\d+)('*)$/.exec(id);
  return m ? `${m[1]}_${m[2]}${m[3]}` : id;
}

function drawScene(ctx: Ctx, spec: FigureSpec, r: Resolved, W: number, L = sceneLayout(spec, r, W)) {
  const { U, toPx } = L;
  const H = L.size.height;
  const P = (id: string) => toPx(r.pts.get(id)!);
  const labeler = new Labeler(ctx, W, H);
  const clipBox: Box = spec.view ? L.plot : { x: U * 4, y: U * 4, w: W - 8 * U, h: H - 8 * U - (spec.caption ? 18 * U : 0) };
  const centroidPx = (() => {
    const vs = [...r.pts.values()].map(toPx);
    if (!vs.length) return { x: W / 2, y: H / 2 };
    return { x: vs.reduce((s, v) => s + v.x, 0) / vs.length, y: vs.reduce((s, v) => s + v.y, 0) / vs.length };
  })();
  const fnSamples = new Map<number, Vec[][]>();

  // ----- 网格与坐标轴 -----
  const ax = spec.axes;
  const w = L.world;
  const xStep = ax?.x?.step !== undefined ? evalConst(ax.x.step as Num) : niceStep(w.maxX - w.minX, 10);
  const yStep = ax?.y?.step !== undefined ? evalConst(ax.y.step as Num) : niceStep(w.maxY - w.minY, 10);
  const ticks = (min: number, max: number, step: number) => {
    const out: number[] = [];
    if (!(step > 0) || (max - min) / step > 200) return out;
    for (let v = Math.ceil(min / step - 1e-9) * step; v <= max + step * 1e-9 && out.length <= 200; v += step) out.push(Math.abs(v) < 1e-9 ? 0 : v);
    return out;
  };
  if (ax?.grid) {
    ctx.save();
    ctx.strokeStyle = '#d9d9d9';
    ctx.lineWidth = 0.6 * U;
    ctx.setLineDash([]);
    for (const x of ticks(w.minX, w.maxX, xStep)) line(ctx, toPx({ x, y: w.minY }), toPx({ x, y: w.maxY }));
    for (const y of ticks(w.minY, w.maxY, yStep)) line(ctx, toPx({ x: w.minX, y }), toPx({ x: w.maxX, y }));
    ctx.restore();
  }

  // ----- 填充 -----
  for (const it of spec.items) {
    if (it.type === 'polygon' && it.fill && it.fill !== 'none') {
      const ps = it.points.map(P);
      ctx.beginPath();
      ps.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
      ctx.closePath();
      applyFill(ctx, U, it.fill, polyBox(ps));
    } else if (it.type === 'circle' && it.fill && it.fill !== 'none') {
      const c = P(it.center);
      const rad = it.radius !== undefined ? evalConst(it.radius) : dist(r.pts.get(it.center)!, r.pts.get(it.through!)!);
      ctx.beginPath();
      ctx.ellipse(c.x, c.y, rad * L.sx, rad * L.sy, 0, 0, Math.PI * 2);
      applyFill(ctx, U, it.fill, { x: c.x - rad * L.sx, y: c.y - rad * L.sy, w: 2 * rad * L.sx, h: 2 * rad * L.sy });
    } else if (it.type === 'rect' && it.fill && it.fill !== 'none') {
      const ps = rectCorners(it, r).map(toPx);
      ctx.beginPath();
      ps.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
      ctx.closePath();
      applyFill(ctx, U, it.fill, polyBox(ps));
    } else if (it.type === 'area') {
      const x0 = Math.max(evalConst(it.domain[0]), w.minX - (w.maxX - w.minX));
      const x1 = Math.min(evalConst(it.domain[1]), w.maxX + (w.maxX - w.minX));
      const top = sampleFn(it.expr, x0, x1, 300);
      const bot = sampleFn(it.expr2 ?? '0', x0, x1, 300).reverse();
      const ps = [...top, ...bot].filter((v) => Number.isFinite(v.y)).map((v) => toPx({ x: v.x, y: Math.max(w.minY - 10 * (w.maxY - w.minY), Math.min(w.maxY + 10 * (w.maxY - w.minY), v.y)) }));
      if (ps.length > 2) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(clipBox.x, clipBox.y, clipBox.w, clipBox.h);
        ctx.clip();
        ctx.beginPath();
        ps.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
        ctx.closePath();
        applyFill(ctx, U, it.fill ?? 'hatch', polyBox(ps));
        ctx.restore();
      }
    }
  }

  if (ax) {
    const ox = Math.max(w.minX, Math.min(w.maxX, 0));
    const oy = Math.max(w.minY, Math.min(w.maxY, 0));
    ctx.save();
    ctx.strokeStyle = INK.black;
    ctx.lineWidth = 1.1 * U;
    ctx.setLineDash([]);
    const xa = toPx({ x: w.minX, y: oy });
    const xb = { ...toPx({ x: w.maxX, y: oy }), x: toPx({ x: w.maxX, y: oy }).x + 8 * U };
    const ya = toPx({ x: ox, y: w.minY });
    const yb = { ...toPx({ x: ox, y: w.maxY }), y: toPx({ x: ox, y: w.maxY }).y - 8 * U };
    line(ctx, { x: xa.x - 4 * U, y: xa.y }, xb);
    line(ctx, { x: ya.x, y: ya.y + 4 * U }, yb);
    arrowHead(ctx, U, xb, { x: 1, y: 0 }, INK.black);
    arrowHead(ctx, U, yb, { x: 0, y: -1 }, INK.black);
    labeler.obstacles.push([xa, xb], [ya, yb]);
    const numSize = 10.5 * U;
    const showNum = (a?: { numbers?: boolean }) => a?.numbers !== false;
    // 刻度过密时隔几个标一个数
    const every = (stepPx: number) => Math.max(1, Math.ceil((14 * U) / Math.max(stepPx, 1e-6)));
    const xe = every(xStep * L.sx);
    const ye = every(yStep * L.sy);
    ticks(w.minX, w.maxX, xStep).forEach((x) => {
      if (Math.abs(x - ox) < 1e-9 && ox === 0) return;
      const p = toPx({ x, y: oy });
      line(ctx, p, { x: p.x, y: p.y - 2.2 * U });
      const k = Math.round(x / xStep);
      if (showNum(ax.x) && k % xe === 0) labeler.place(fmtNum(x), p, { x: 0, y: 1 }, numSize, 2 * U, { fixed: true });
    });
    ticks(w.minY, w.maxY, yStep).forEach((y) => {
      if (Math.abs(y - oy) < 1e-9 && oy === 0) return;
      const p = toPx({ x: ox, y });
      line(ctx, p, { x: p.x + 2.2 * U, y: p.y });
      const k = Math.round(y / yStep);
      if (showNum(ax.y) && k % ye === 0) labeler.place(fmtNum(y), p, { x: -1, y: 0 }, numSize, 2.5 * U, { fixed: true });
    });
    ctx.restore();
    labeler.place(ax.x?.label ?? 'x', xb, { x: 0, y: 1 }, 13 * U, 3 * U, { italicLatin: true, fixed: true });
    labeler.place(ax.y?.label ?? 'y', yb, { x: 1, y: 0 }, 13 * U, 3 * U, { italicLatin: true, fixed: true });
    if (ax.origin !== false && ox === 0 && oy === 0) labeler.place('O', toPx({ x: 0, y: 0 }), { x: -1, y: 1 }, 13 * U, 2 * U, { italicLatin: true, fixed: true });
  }

  // ----- 线条 -----
  const segLabels: { text: string; a: Vec; b: Vec; side?: 'auto' | 'left' | 'right'; color?: string }[] = [];
  const neighbor = new Map<string, Set<string>>();
  const link = (a: string, b: string) => {
    if (!neighbor.has(a)) neighbor.set(a, new Set());
    if (!neighbor.has(b)) neighbor.set(b, new Set());
    neighbor.get(a)!.add(b);
    neighbor.get(b)!.add(a);
  };
  const arrowTips: { tip: Vec; dir: Vec; color: string }[] = [];
  /** 力、滑轮、透镜、装置的标注：在终点附近按方向放 */
  const tipLabels: { text: string; at: Vec; dir: Vec; color: string }[] = [];

  ctx.save();
  ctx.beginPath();
  ctx.rect(clipBox.x, clipBox.y, clipBox.w, clipBox.h);
  ctx.clip();
  spec.items.forEach((it, idx) => {
    switch (it.type) {
      case 'segment': {
        let a = P(it.from);
        let b = P(it.to);
        link(it.from, it.to);
        strokeStyle(ctx, U, it);
        const d = norm({ x: b.x - a.x, y: b.y - a.y });
        const color = INK[it.color ?? 'black'];
        // 箭头处缩短线段，避免线头穿出箭头
        if (it.arrow === 'end' || it.arrow === 'both') {
          arrowTips.push({ tip: b, dir: d, color });
          b = { x: b.x - d.x * 4 * U, y: b.y - d.y * 4 * U };
        }
        if (it.arrow === 'start' || it.arrow === 'both') {
          arrowTips.push({ tip: a, dir: { x: -d.x, y: -d.y }, color });
          a = { x: a.x + d.x * 4 * U, y: a.y + d.y * 4 * U };
        }
        line(ctx, a, b);
        labeler.obstacles.push([P(it.from), P(it.to)]);
        if (it.label) segLabels.push({ text: it.label, a: P(it.from), b: P(it.to), side: it.labelPos, color });
        break;
      }
      case 'line':
      case 'ray': {
        const a = it.type === 'line' ? P(it.through[0]) : P(it.from);
        const b = it.type === 'line' ? P(it.through[1]) : P(it.through);
        if (it.type === 'line') link(it.through[0], it.through[1]);
        else link(it.from, it.through);
        const d = norm({ x: b.x - a.x, y: b.y - a.y });
        const e1 = extendTo(clipBox, a, d);
        const e0 = it.type === 'line' ? extendTo(clipBox, a, { x: -d.x, y: -d.y }) : a;
        strokeStyle(ctx, U, it);
        line(ctx, e0, e1);
        labeler.obstacles.push([e0, e1]);
        if (it.label) segLabels.push({ text: it.label, a: { x: e1.x - d.x * 30 * U, y: e1.y - d.y * 30 * U }, b: e1, side: 'auto' });
        break;
      }
      case 'polygon': {
        const ps = it.points.map(P);
        it.points.forEach((id, i) => link(id, it.points[(i + 1) % it.points.length]));
        strokeStyle(ctx, U, it);
        ctx.beginPath();
        ps.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
        ctx.closePath();
        ctx.stroke();
        ps.forEach((p, i) => labeler.obstacles.push([p, ps[(i + 1) % ps.length]]));
        break;
      }
      case 'polyline': {
        const ps = it.points.map((p) => (typeof p === 'string' ? P(p) : toPx({ x: evalConst(p[0]), y: evalConst(p[1]) })));
        strokeStyle(ctx, U, it);
        ctx.beginPath();
        ctx.moveTo(ps[0].x, ps[0].y);
        if (it.smooth && ps.length > 2) {
          for (let i = 1; i < ps.length - 1; i++) {
            const m = { x: (ps[i].x + ps[i + 1].x) / 2, y: (ps[i].y + ps[i + 1].y) / 2 };
            ctx.quadraticCurveTo(ps[i].x, ps[i].y, m.x, m.y);
          }
          ctx.lineTo(ps[ps.length - 1].x, ps[ps.length - 1].y);
        } else ps.slice(1).forEach((p) => ctx.lineTo(p.x, p.y));
        ctx.stroke();
        ps.slice(1).forEach((p, i) => labeler.obstacles.push([ps[i], p]));
        if (it.arrow === 'end') {
          const n = ps.length;
          arrowTips.push({ tip: ps[n - 1], dir: { x: ps[n - 1].x - ps[n - 2].x, y: ps[n - 1].y - ps[n - 2].y }, color: INK[it.color ?? 'black'] });
        }
        break;
      }
      case 'circle': {
        const cw = r.pts.get(it.center)!;
        const rad = it.radius !== undefined ? evalConst(it.radius) : dist(cw, r.pts.get(it.through!)!);
        const c = toPx(cw);
        if (it.through) link(it.center, it.through);
        strokeStyle(ctx, U, it);
        ctx.beginPath();
        ctx.ellipse(c.x, c.y, rad * L.sx, rad * L.sy, 0, 0, Math.PI * 2);
        ctx.stroke();
        for (let k = 0; k < 24; k++) {
          const a0 = (k / 24) * Math.PI * 2;
          const a1 = ((k + 1) / 24) * Math.PI * 2;
          labeler.obstacles.push([
            { x: c.x + Math.cos(a0) * rad * L.sx, y: c.y + Math.sin(a0) * rad * L.sy },
            { x: c.x + Math.cos(a1) * rad * L.sx, y: c.y + Math.sin(a1) * rad * L.sy },
          ]);
        }
        // 圆上的点：标签朝圆外
        for (const p of spec.points) {
          const v = r.pts.get(p.id)!;
          if (p.id !== it.center && Math.abs(dist(v, cw) - rad) < rad * 0.01) link(p.id, it.center);
        }
        break;
      }
      case 'arc': {
        const { center, radius, start, end, at } = arcGeometry(it, r);
        const c = toPx(center);
        strokeStyle(ctx, U, it);
        ctx.beginPath();
        ctx.ellipse(c.x, c.y, radius * L.sx, radius * L.sy, 0, -start, -end, true);
        ctx.stroke();
        const step = (end - start) / 24;
        for (let k = 0; k < 24; k++) labeler.obstacles.push([toPx(at(start + k * step)), toPx(at(start + (k + 1) * step))]);
        link(it.center, it.from);
        link(it.center, it.to);
        break;
      }
      case 'function': {
        const d0 = it.domain ? evalConst(it.domain[0]) : w.minX;
        const d1 = it.domain ? evalConst(it.domain[1]) : w.maxX;
        const x0 = Math.max(d0, w.minX - (w.maxX - w.minX) * 0.02);
        const x1 = Math.min(d1, w.maxX + (w.maxX - w.minX) * 0.02);
        if (!(x1 > x0)) break;
        const pts = sampleFn(it.expr, x0, x1, 600);
        const yr = w.maxY - w.minY;
        const pieces: Vec[][] = [];
        let cur: Vec[] = [];
        let prev: Vec | null = null;
        for (const v of pts) {
          const ok = Number.isFinite(v.y) && Math.abs(v.y) < 1e9;
          const out = ok && (v.y > w.maxY + yr * 2 || v.y < w.minY - yr * 2);
          // 渐近线：相邻两点分处画面上下两侧 → 断开
          const jump = ok && prev && ((prev.y > w.maxY && v.y < w.minY) || (prev.y < w.minY && v.y > w.maxY));
          if (!ok || jump) {
            if (cur.length > 1) pieces.push(cur);
            cur = [];
            prev = ok ? v : null;
            if (ok) cur.push(v);
            continue;
          }
          cur.push(out ? { x: v.x, y: Math.max(w.minY - yr * 2, Math.min(w.maxY + yr * 2, v.y)) } : v);
          prev = v;
        }
        if (cur.length > 1) pieces.push(cur);
        strokeStyle(ctx, U, it);
        for (const pc of pieces) {
          const ps = pc.map(toPx);
          ctx.beginPath();
          ps.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
          ctx.stroke();
          for (let i = 10; i < ps.length; i += 10) labeler.obstacles.push([ps[i - 10], ps[i]]);
        }
        fnSamples.set(idx, pieces);
        break;
      }
      case 'rect': {
        const ps = rectCorners(it, r).map(toPx);
        strokeStyle(ctx, U, it);
        ctx.beginPath();
        ps.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
        ctx.closePath();
        ctx.stroke();
        ps.forEach((p, i) => labeler.obstacles.push([p, ps[(i + 1) % 4]]));
        break;
      }
      case 'surface': {
        const a = P(it.from);
        const b = P(it.to);
        const d = norm({ x: b.x - a.x, y: b.y - a.y });
        const n = it.side === 'left' ? { x: d.y, y: -d.x } : { x: -d.y, y: d.x };
        strokeStyle(ctx, U, { weight: 'normal' });
        line(ctx, a, b);
        ctx.lineWidth = 0.8 * U;
        const len = dist(a, b);
        if (len > 8000 * U) throw new Error('地面线超出绘图范围，请检查坐标。');
        ctx.beginPath();
        for (let t = 2 * U; t < len - U; t += 4 * U) {
          const s = { x: a.x + d.x * t, y: a.y + d.y * t };
          ctx.moveTo(s.x, s.y);
          ctx.lineTo(s.x + n.x * 4 * U - d.x * 3 * U, s.y + n.y * 4 * U - d.y * 3 * U);
        }
        ctx.stroke();
        labeler.obstacles.push([a, b]);
        break;
      }
      case 'spring': {
        const a = P(it.from);
        const b = P(it.to);
        const d = norm({ x: b.x - a.x, y: b.y - a.y });
        const n = { x: -d.y, y: d.x };
        const len = dist(a, b);
        const lead = len * 0.12;
        const coils = it.coils ?? 8;
        const amp = 3.5 * U;
        strokeStyle(ctx, U, { weight: 'normal' });
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(a.x + d.x * lead, a.y + d.y * lead);
        const body = len - 2 * lead;
        for (let k = 0; k < coils * 2; k++) {
          const t = lead + (body * (k + 0.5)) / (coils * 2);
          const s = k % 2 ? -1 : 1;
          ctx.lineTo(a.x + d.x * t + n.x * amp * s, a.y + d.y * t + n.y * amp * s);
        }
        ctx.lineTo(b.x - d.x * lead, b.y - d.y * lead);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
        labeler.obstacles.push([a, b]);
        if (it.label) segLabels.push({ text: it.label, a, b, side: 'auto' });
        break;
      }
      case 'component': {
        const a = P(it.from);
        const b = P(it.to);
        link(it.from, it.to);
        drawComponent(ctx, U, it.kind, a, b);
        labeler.obstacles.push([a, b]);
        if (it.label) segLabels.push({ text: it.label, a, b, side: 'auto' });
        break;
      }
      case 'force': {
        const o = r.pts.get(it.at)!;
        const len = it.length !== undefined ? evalConst(it.length) : 1.5;
        const ang = (evalConst(it.angle) * Math.PI) / 180;
        const a = P(it.at);
        const b = toPx({ x: o.x + Math.cos(ang) * len, y: o.y + Math.sin(ang) * len });
        const color = INK[it.color ?? 'black'];
        strokeStyle(ctx, U, { ...it, weight: it.weight ?? 'bold' });
        const d = norm({ x: b.x - a.x, y: b.y - a.y });
        line(ctx, a, { x: b.x - d.x * 3 * U, y: b.y - d.y * 3 * U });
        arrowTips.push({ tip: b, dir: d, color });
        labeler.obstacles.push([a, b]);
        if (it.label) tipLabels.push({ text: it.label, at: b, dir: d, color });
        break;
      }
      case 'pulley': {
        const c = P(it.center);
        const rad = evalConst(it.radius) * L.sx;
        strokeStyle(ctx, U, { weight: 'normal' });
        ctx.beginPath();
        ctx.arc(c.x, c.y, rad, 0, Math.PI * 2);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(c.x, c.y, Math.max(1.4 * U, rad * 0.12), 0, Math.PI * 2);
        ctx.fillStyle = INK.black;
        ctx.fill();
        if (it.mount === 'top') {
          const top = { x: c.x, y: c.y - rad - 10 * U };
          line(ctx, c, top);
          drawCeiling(ctx, U, { x: top.x - 9 * U, y: top.y }, { x: top.x + 9 * U, y: top.y });
        }
        labeler.placed.push({ x: c.x - rad, y: c.y - rad, w: 2 * rad, h: 2 * rad });
        if (it.label) tipLabels.push({ text: it.label, at: { x: c.x + rad, y: c.y - rad }, dir: { x: 1, y: -1 }, color: INK.black });
        break;
      }
      case 'lens': {
        const c = P(it.at);
        const h = (evalConst(it.height) * L.sy) / 2;
        strokeStyle(ctx, U, { weight: 'normal' });
        const top = { x: c.x, y: c.y - h };
        const bot = { x: c.x, y: c.y + h };
        line(ctx, top, bot);
        if (it.kind === 'convex') {
          arrowHead(ctx, U, top, { x: 0, y: -1 }, INK.black);
          arrowHead(ctx, U, bot, { x: 0, y: 1 }, INK.black);
        } else {
          arrowHead(ctx, U, top, { x: 0, y: 1 }, INK.black);
          arrowHead(ctx, U, bot, { x: 0, y: -1 }, INK.black);
        }
        labeler.obstacles.push([top, bot]);
        if (it.label) tipLabels.push({ text: it.label, at: top, dir: { x: 1, y: -1 }, color: INK.black });
        break;
      }
      case 'apparatus': {
        const base = apparatusBase(it, r);
        const size = it.size !== undefined ? evalConst(it.size) : 2;
        const bp = toPx(base);
        const hPx = size * L.sy;
        const box = drawApparatus(ctx, U, it.kind, bp, hPx, it.liquid);
        labeler.placed.push(box);
        if (it.label) tipLabels.push({ text: it.label, at: { x: box.x + box.w, y: box.y + box.h * 0.35 }, dir: { x: 1, y: 0 }, color: INK.black });
        break;
      }
      case 'molecule': {
        drawMolecule(ctx, U, it, (v) => toPx(v), moleculeOrigin(it, r), labeler);
        break;
      }
      default:
        break;
    }
  });
  ctx.restore();
  ctx.setLineDash([]);

  // ----- 记号：等长、平行、角、直角、箭头 -----
  for (const it of spec.items) {
    if (it.type === 'segment' && (it.ticks || it.parallel)) {
      const a = P(it.from);
      const b = P(it.to);
      const d = norm({ x: b.x - a.x, y: b.y - a.y });
      const n = { x: -d.y, y: d.x };
      ctx.strokeStyle = INK[it.color ?? 'black'];
      ctx.lineWidth = 1.1 * U;
      const m = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      for (let k = 0; k < (it.ticks ?? 0); k++) {
        const off = (k - ((it.ticks ?? 1) - 1) / 2) * 2.2 * U;
        const c = { x: m.x + d.x * off, y: m.y + d.y * off };
        line(ctx, { x: c.x - n.x * 3.5 * U, y: c.y - n.y * 3.5 * U }, { x: c.x + n.x * 3.5 * U, y: c.y + n.y * 3.5 * U });
      }
      const pm = it.ticks ? { x: a.x + (b.x - a.x) * 0.3, y: a.y + (b.y - a.y) * 0.3 } : m;
      for (let k = 0; k < (it.parallel ?? 0); k++) {
        const off = (k - ((it.parallel ?? 1) - 1) / 2) * 2.4 * U;
        const c = { x: pm.x + d.x * (off + 1.5 * U), y: pm.y + d.y * (off + 1.5 * U) };
        ctx.beginPath();
        ctx.moveTo(c.x - d.x * 2.5 * U + n.x * 2.5 * U, c.y - d.y * 2.5 * U + n.y * 2.5 * U);
        ctx.lineTo(c.x, c.y);
        ctx.lineTo(c.x - d.x * 2.5 * U - n.x * 2.5 * U, c.y - d.y * 2.5 * U - n.y * 2.5 * U);
        ctx.stroke();
      }
    }
  }
  const angleLabels: { text: string; at: Vec; dir: Vec; color: string }[] = [];
  for (const it of spec.items) {
    if (it.type !== 'angle') continue;
    const V = P(it.vertex);
    const A = P(it.from);
    const B = P(it.to);
    link(it.vertex, it.from);
    link(it.vertex, it.to);
    const u1 = norm({ x: A.x - V.x, y: A.y - V.y });
    const u2 = norm({ x: B.x - V.x, y: B.y - V.y });
    const shortest = Math.min(dist(V, A), dist(V, B));
    const color = INK[it.color ?? 'black'];
    ctx.strokeStyle = color;
    ctx.lineWidth = 1 * U;
    ctx.setLineDash([]);
    let bis = norm({ x: u1.x + u2.x, y: u1.y + u2.y });
    if (bis.x === 0 && bis.y === 0) bis = { x: -u1.y, y: u1.x };
    let rad: number;
    if (it.right) {
      const s = Math.max(3 * U, Math.min(6.5 * U, shortest * 0.3));
      ctx.beginPath();
      ctx.moveTo(V.x + u1.x * s, V.y + u1.y * s);
      ctx.lineTo(V.x + u1.x * s + u2.x * s, V.y + u1.y * s + u2.y * s);
      ctx.lineTo(V.x + u2.x * s, V.y + u2.y * s);
      ctx.stroke();
      rad = s * 1.4;
    } else {
      const t1 = Math.atan2(u1.y, u1.x);
      let dlt = Math.atan2(u2.y, u2.x) - t1;
      while (dlt <= -Math.PI) dlt += 2 * Math.PI;
      while (dlt > Math.PI) dlt -= 2 * Math.PI;
      // 小角的弧半径要大一些，标签才放得下
      const want = Math.abs(dlt) < 0.5 ? 13 * U : 8.5 * U;
      rad = Math.max(4 * U, Math.min(want, shortest * 0.4));
      for (let k = 0; k < (it.arcs ?? 1); k++) {
        const rr = rad + k * 2 * U;
        ctx.beginPath();
        ctx.arc(V.x, V.y, rr, t1, t1 + dlt, dlt < 0);
        ctx.stroke();
      }
      rad += ((it.arcs ?? 1) - 1) * 2 * U;
    }
    if (it.label) angleLabels.push({ text: it.label, at: { x: V.x + bis.x * rad, y: V.y + bis.y * rad }, dir: bis, color });
  }
  for (const a of arrowTips) arrowHead(ctx, U, a.tip, a.dir, a.color);

  // ----- 点 -----
  const isCoord = spec.kind === 'coordinate';
  for (const p of spec.points) {
    const dot = p.dot ?? (isCoord ? 'solid' : 'none');
    if (dot === 'none') continue;
    const v = P(p.id);
    labeler.placed.push({ x: v.x - 2 * U, y: v.y - 2 * U, w: 4 * U, h: 4 * U });
    ctx.beginPath();
    ctx.arc(v.x, v.y, 1.9 * U, 0, Math.PI * 2);
    ctx.fillStyle = dot === 'hollow' ? '#ffffff' : INK.black;
    ctx.fill();
    ctx.strokeStyle = INK.black;
    ctx.lineWidth = 0.9 * U;
    ctx.setLineDash([]);
    ctx.stroke();
  }

  // ----- 标签（先点名，再线段/角/函数/文字）-----
  const DIRV: Record<string, Vec> = { N: { x: 0, y: -1 }, NE: { x: 1, y: -1 }, E: { x: 1, y: 0 }, SE: { x: 1, y: 1 }, S: { x: 0, y: 1 }, SW: { x: -1, y: 1 }, W: { x: -1, y: 0 }, NW: { x: -1, y: -1 } };
  const ptSize = 14 * U;
  for (const p of spec.points) {
    const text = p.label === undefined ? defaultLabel(p.id) : p.label;
    if (!text) continue;
    const v = P(p.id);
    let pref: Vec;
    if (p.pos && p.pos !== 'auto') pref = DIRV[p.pos];
    else {
      const ns = [...(neighbor.get(p.id) ?? [])].map(P);
      pref = { x: 0, y: 0 };
      for (const n of ns) {
        const u = norm({ x: n.x - v.x, y: n.y - v.y });
        pref = { x: pref.x - u.x, y: pref.y - u.y };
      }
      if (Math.hypot(pref.x, pref.y) < 0.2) pref = { x: v.x - centroidPx.x, y: v.y - centroidPx.y };
    }
    labeler.place(text, v, pref, ptSize, 2.6 * U, { italicLatin: true, fixed: !!(p.pos && p.pos !== 'auto') });
  }
  const lblSize = 12.5 * U;
  for (const s of segLabels) {
    const d = norm({ x: s.b.x - s.a.x, y: s.b.y - s.a.y });
    const left = { x: d.y, y: -d.x };
    const m = { x: (s.a.x + s.b.x) / 2, y: (s.a.y + s.b.y) / 2 };
    let n = left;
    if (s.side === 'right') n = { x: -left.x, y: -left.y };
    else if (s.side !== 'left') {
      const away = { x: m.x - centroidPx.x, y: m.y - centroidPx.y };
      if (away.x * left.x + away.y * left.y < 0) n = { x: -left.x, y: -left.y };
    }
    labeler.place(s.text, m, n, lblSize, 2.2 * U, { fixed: s.side === 'left' || s.side === 'right', color: s.color });
  }
  for (const a of angleLabels) labeler.place(a.text, a.at, a.dir, lblSize, 1.5 * U, { color: a.color });
  for (const t of tipLabels) labeler.place(t.text, t.at, t.dir, 14 * U, 2.4 * U, { italicLatin: true, color: t.color });
  spec.items.forEach((it, idx) => {
    if (it.type === 'function' && it.label) {
      const pieces = fnSamples.get(idx) ?? [];
      const all = pieces.flat().filter((v) => v.y >= w.minY && v.y <= w.maxY && v.x >= w.minX && v.x <= w.maxX);
      if (!all.length) return;
      let at = all[Math.floor(all.length * 0.85)];
      if (it.labelAt !== undefined) {
        const x = evalConst(it.labelAt);
        at = all.reduce((b, v) => (Math.abs(v.x - x) < Math.abs(b.x - x) ? v : b), all[0]);
      }
      labeler.place(it.label, toPx(at), { x: 1, y: -1 }, lblSize, 2 * U);
    } else if (it.type === 'text') {
      const size = (it.size === 'small' ? 10.5 : it.size === 'large' ? 16 : 12.5) * U;
      const color = INK[it.color ?? 'black'];
      if (typeof it.at === 'string') {
        const pref = it.pos && it.pos !== 'auto' ? DIRV[it.pos] : { x: 1, y: -1 };
        labeler.place(it.text, P(it.at), pref, size, 2.5 * U, { fixed: !!(it.pos && it.pos !== 'auto'), color });
      } else {
        const v = toPx({ x: evalConst(it.at[0]), y: evalConst(it.at[1]) });
        if (it.pos && it.pos !== 'auto') labeler.place(it.text, v, DIRV[it.pos], size, 1.5 * U, { fixed: true, color });
        else {
          const runs = richRuns(it.text);
          const m = measureRich(ctx, runs, size);
          labeler.placed.push({ x: v.x - m.w / 2, y: v.y - m.h / 2, w: m.w, h: m.h });
          drawRich(ctx, runs, v.x, v.y, size, color);
        }
      }
    } else if (it.type === 'rect' && it.label) {
      const ps = rectCorners(it, r).map(toPx);
      const c = { x: ps.reduce((s, p) => s + p.x, 0) / 4, y: ps.reduce((s, p) => s + p.y, 0) / 4 };
      drawRich(ctx, richRuns(it.label), c.x, c.y, lblSize, INK.black);
    }
  });
}

function drawComponent(ctx: Ctx, U: number, kind: string, a: Vec, b: Vec) {
  const len = dist(a, b);
  const d = norm({ x: b.x - a.x, y: b.y - a.y });
  const n = { x: -d.y, y: d.x };
  const c = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  const at = (t: number, s = 0) => ({ x: c.x + d.x * t + n.x * s, y: c.y + d.y * t + n.y * s });
  ctx.strokeStyle = INK.black;
  ctx.lineWidth = 1.3 * U;
  ctx.setLineDash([]);
  const half = (k: number) => Math.min(k * U, len * 0.35);
  const wires = (h: number) => {
    line(ctx, a, at(-h));
    line(ctx, at(h), b);
  };
  const circleSym = (letter: string) => {
    const r = half(6);
    wires(r);
    ctx.beginPath();
    ctx.arc(c.x, c.y, r, 0, Math.PI * 2);
    ctx.stroke();
    if (letter) drawRich(ctx, [{ text: letter, kind: 'n', italic: false }], c.x, c.y, r * 1.25, INK.black);
  };
  switch (kind) {
    case 'resistor':
    case 'rheostat':
    case 'fuse': {
      const h = half(9);
      const t = kind === 'fuse' ? 2.2 * U : 3 * U;
      wires(h);
      ctx.beginPath();
      ctx.moveTo(at(-h, -t).x, at(-h, -t).y);
      [at(h, -t), at(h, t), at(-h, t)].forEach((p) => ctx.lineTo(p.x, p.y));
      ctx.closePath();
      ctx.stroke();
      if (kind === 'fuse') line(ctx, at(-h), at(h));
      if (kind === 'rheostat') {
        const tip = at(h * 0.9, -t * 2.6);
        line(ctx, at(-h * 0.9, t * 2.6), tip);
        arrowHead(ctx, U * 0.8, tip, { x: tip.x - at(-h * 0.9, t * 2.6).x, y: tip.y - at(-h * 0.9, t * 2.6).y }, INK.black);
      }
      break;
    }
    case 'battery':
    case 'capacitor': {
      const g = 1.6 * U;
      wires(g);
      const long = 6 * U;
      const short = kind === 'battery' ? 3 * U : long;
      ctx.lineWidth = 1.3 * U;
      line(ctx, at(-g, -long), at(-g, long));
      ctx.lineWidth = kind === 'battery' ? 2.6 * U : 1.3 * U;
      line(ctx, at(g, -short), at(g, short));
      ctx.lineWidth = 1.3 * U;
      break;
    }
    case 'lamp': {
      const r = half(6);
      wires(r);
      ctx.beginPath();
      ctx.arc(c.x, c.y, r, 0, Math.PI * 2);
      ctx.stroke();
      const k = r * 0.7071;
      line(ctx, { x: c.x - k, y: c.y - k }, { x: c.x + k, y: c.y + k });
      line(ctx, { x: c.x - k, y: c.y + k }, { x: c.x + k, y: c.y - k });
      break;
    }
    case 'switch': {
      const h = half(8);
      wires(h);
      const p0 = at(-h);
      const ang = (-28 * Math.PI) / 180;
      const lever = { x: p0.x + (d.x * Math.cos(ang) - d.y * Math.sin(ang)) * 2 * h, y: p0.y + (d.x * Math.sin(ang) + d.y * Math.cos(ang)) * 2 * h };
      line(ctx, p0, lever);
      for (const p of [p0, at(h)]) {
        ctx.beginPath();
        ctx.arc(p.x, p.y, 1.3 * U, 0, Math.PI * 2);
        ctx.fillStyle = INK.black;
        ctx.fill();
      }
      break;
    }
    case 'ammeter':
      circleSym('A');
      break;
    case 'voltmeter':
      circleSym('V');
      break;
    case 'galvanometer':
      circleSym('G');
      break;
    case 'motor':
      circleSym('M');
      break;
    case 'bell': {
      const r = half(6);
      wires(r);
      ctx.beginPath();
      ctx.arc(c.x, c.y, r, Math.atan2(d.y, d.x), Math.atan2(d.y, d.x) + Math.PI, true);
      ctx.closePath();
      ctx.stroke();
      break;
    }
    case 'diode': {
      const h = half(6);
      wires(h);
      ctx.beginPath();
      const t1 = at(-h, -h);
      const t2 = at(-h, h);
      const tip = at(h * 0.6);
      ctx.moveTo(t1.x, t1.y);
      ctx.lineTo(t2.x, t2.y);
      ctx.lineTo(tip.x, tip.y);
      ctx.closePath();
      ctx.stroke();
      line(ctx, at(h * 0.6, -h), at(h * 0.6, h));
      line(ctx, at(h * 0.6), at(h));
      break;
    }
    case 'inductor': {
      const h = half(12);
      wires(h);
      const k = 4;
      const rr = h / k;
      ctx.beginPath();
      for (let i = 0; i < k; i++) {
        const cc = at(-h + rr * (2 * i + 1));
        const a0 = Math.atan2(d.y, d.x) + Math.PI;
        ctx.moveTo(cc.x - d.x * rr, cc.y - d.y * rr);
        ctx.arc(cc.x, cc.y, rr, a0, a0 + Math.PI, false);
      }
      ctx.stroke();
      break;
    }
    case 'acSource': {
      const rr = half(6);
      wires(rr);
      ctx.beginPath();
      ctx.arc(c.x, c.y, rr, 0, Math.PI * 2);
      ctx.stroke();
      // 圆内的正弦「~」
      ctx.beginPath();
      for (let i = 0; i <= 20; i++) {
        const t = -rr * 0.6 + (rr * 1.2 * i) / 20;
        const p = at(t, -Math.sin((i / 20) * Math.PI * 2) * rr * 0.3);
        if (i) ctx.lineTo(p.x, p.y);
        else ctx.moveTo(p.x, p.y);
      }
      ctx.stroke();
      break;
    }
    default:
      line(ctx, a, b);
  }
}

// ---------------- 物理 / 化学图元 ----------------

const SUBJECT_ITEMS = new Set<string>(['force', 'pulley', 'lens', 'apparatus', 'molecule']);

/** 装置的宽高比（宽 = 高 × 比例） */
export const APPARATUS_ASPECT: Record<string, number> = {
  testTube: 0.22, beaker: 0.8, flask: 0.62, conicalFlask: 0.72, alcoholLamp: 0.75, gasJar: 0.5, trough: 2.4, funnel: 0.7, separatoryFunnel: 0.45, longNeckFunnel: 0.3, stand: 0.9, uTube: 0.7,
};

function apparatusBase(it: Extract<ItemSpec, { type: 'apparatus' }>, r: Resolved): Vec {
  return typeof it.at === 'string' ? r.pts.get(it.at)! : { x: evalConst(it.at[0]), y: evalConst(it.at[1]) };
}
function moleculeOrigin(it: Extract<ItemSpec, { type: 'molecule' }>, r: Resolved): { o: Vec; k: number } {
  const o = typeof it.at === 'string' ? r.pts.get(it.at)! : { x: evalConst(it.at[0]), y: evalConst(it.at[1]) };
  return { o, k: it.scale !== undefined ? evalConst(it.scale) : 1 };
}

/** 物理/化学图元在世界坐标中的范围（用于自动取景）。 */
export function subjectExtent(it: ItemSpec, r: Resolved): Vec[] {
  switch (it.type) {
    case 'force': {
      const o = r.pts.get(it.at)!;
      const len = it.length !== undefined ? evalConst(it.length) : 1.5;
      const a = (evalConst(it.angle) * Math.PI) / 180;
      const tip = { x: o.x + Math.cos(a) * len, y: o.y + Math.sin(a) * len };
      // 给标签留一点地方
      return [o, tip, { x: tip.x + Math.cos(a) * 0.4, y: tip.y + Math.sin(a) * 0.4 }];
    }
    case 'pulley': {
      const c = r.pts.get(it.center)!;
      const rad = evalConst(it.radius);
      return [{ x: c.x - rad, y: c.y - rad }, { x: c.x + rad, y: c.y + rad * (it.mount === 'top' ? 2.2 : 1) }];
    }
    case 'lens': {
      const c = r.pts.get(it.at)!;
      const h = evalConst(it.height) / 2;
      return [{ x: c.x - 0.2, y: c.y - h }, { x: c.x + 0.2, y: c.y + h }];
    }
    case 'apparatus': {
      const b = apparatusBase(it, r);
      const h = it.size !== undefined ? evalConst(it.size) : 2;
      const w = h * (APPARATUS_ASPECT[it.kind] ?? 0.6);
      return [{ x: b.x - w / 2, y: b.y }, { x: b.x + w / 2, y: b.y + h }];
    }
    case 'molecule': {
      const { o, k } = moleculeOrigin(it, r);
      return it.atoms.flatMap((a) => [{ x: o.x + (a.x - 0.35) * k, y: o.y + (a.y - 0.35) * k }, { x: o.x + (a.x + 0.35) * k, y: o.y + (a.y + 0.35) * k }]);
    }
    default:
      return [];
  }
}

/** 顶棚 / 固定点：一条短线 + 斜线阴影 */
function drawCeiling(ctx: Ctx, U: number, a: Vec, b: Vec) {
  if (b.x - a.x > 8000 * U) throw new Error('支架超出绘图范围，请检查坐标。');
  line(ctx, a, b);
  ctx.save();
  ctx.lineWidth = 0.8 * U;
  ctx.beginPath();
  for (let dx = 2 * U; dx < b.x - a.x; dx += 3.5 * U) {
    const x = a.x + dx;
    ctx.moveTo(x, a.y);
    ctx.lineTo(x - 3 * U, a.y - 3.5 * U);
  }
  ctx.stroke();
  ctx.restore();
}

/**
 * 化学装置（线描，教材风格）：base 为底部中点（像素），h 为高度（像素）。返回外接框。
 * liquid：液面高度占比（0–1），画一条液面线并淡灰填充。
 */
export function drawApparatus(ctx: Ctx, U: number, kind: string, base: Vec, h: number, liquid?: number): Box {
  const w = h * (APPARATUS_ASPECT[kind] ?? 0.6);
  const L = base.x - w / 2;
  const R = base.x + w / 2;
  const B = base.y;
  const T = base.y - h;
  ctx.save();
  ctx.setLineDash([]);
  ctx.strokeStyle = INK.black;
  ctx.lineWidth = 1.3 * U;
  ctx.lineJoin = 'round';
  const path = (pts: Vec[], close = false) => {
    ctx.beginPath();
    pts.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
    if (close) ctx.closePath();
    ctx.stroke();
  };
  const fillLiquid = (left: number, right: number, top: number, bottom: number) => {
    if (!liquid || liquid <= 0) return;
    const y = bottom - (bottom - top) * Math.min(1, liquid);
    ctx.save();
    ctx.fillStyle = '#e3e3e3';
    ctx.fillRect(left + 1.2 * U, y, right - left - 2.4 * U, bottom - y - 1.2 * U);
    ctx.restore();
    line(ctx, { x: left + 1.2 * U, y }, { x: right - 1.2 * U, y });
  };
  switch (kind) {
    case 'testTube': {
      const r = w / 2;
      fillLiquid(L, R, T, B - r * 0.3);
      ctx.beginPath();
      ctx.moveTo(L, T);
      ctx.lineTo(L, B - r);
      ctx.arc(base.x, B - r, r, Math.PI, 0, true);
      ctx.lineTo(R, T);
      ctx.stroke();
      line(ctx, { x: L - 1.5 * U, y: T }, { x: R + 1.5 * U, y: T });
      break;
    }
    case 'beaker':
    case 'gasJar':
    case 'trough': {
      fillLiquid(L, R, T, B);
      path([{ x: L, y: T }, { x: L, y: B }, { x: R, y: B }, { x: R, y: T }]);
      if (kind === 'beaker') path([{ x: L, y: T }, { x: L - 3 * U, y: T - 2.5 * U }]);
      if (kind === 'gasJar') line(ctx, { x: L - 2 * U, y: T }, { x: R + 2 * U, y: T });
      break;
    }
    case 'flask': {
      // 圆底烧瓶：细颈 + 球体（从左侧颈口沿底部绕到右侧颈口）
      const nw = w * 0.14;
      const r = w / 2;
      const cy = B - r;
      const a = Math.asin(Math.min(1, nw / r));
      fillLiquid(L + r * 0.25, R - r * 0.25, cy, B - r * 0.1);
      ctx.beginPath();
      ctx.moveTo(base.x - nw, T);
      ctx.lineTo(base.x - nw, cy - r * Math.cos(a));
      ctx.arc(base.x, cy, r, -Math.PI / 2 - a, -Math.PI / 2 + a, true);
      ctx.lineTo(base.x + nw, T);
      ctx.stroke();
      break;
    }
    case 'conicalFlask': {
      const neckW = w * 0.3;
      const neckB = T + h * 0.3;
      fillLiquid(L, R, neckB, B);
      path([{ x: base.x - neckW / 2, y: T }, { x: base.x - neckW / 2, y: neckB }, { x: L, y: B }, { x: R, y: B }, { x: base.x + neckW / 2, y: neckB }, { x: base.x + neckW / 2, y: T }]);
      break;
    }
    case 'alcoholLamp': {
      const bodyT = B - h * 0.55;
      ctx.beginPath();
      ctx.ellipse(base.x, B - h * 0.28, w / 2, h * 0.28, 0, Math.PI * 0.12, Math.PI * 0.88, true);
      ctx.stroke();
      line(ctx, { x: L + w * 0.08, y: B }, { x: R - w * 0.08, y: B });
      path([{ x: base.x - w * 0.12, y: bodyT }, { x: base.x - w * 0.12, y: bodyT - h * 0.12 }, { x: base.x + w * 0.12, y: bodyT - h * 0.12 }, { x: base.x + w * 0.12, y: bodyT }]);
      // 火焰
      ctx.beginPath();
      const fb = bodyT - h * 0.14;
      ctx.moveTo(base.x, T);
      ctx.quadraticCurveTo(base.x + w * 0.16, fb - h * 0.08, base.x, fb);
      ctx.quadraticCurveTo(base.x - w * 0.16, fb - h * 0.08, base.x, T);
      ctx.stroke();
      break;
    }
    case 'funnel':
    case 'longNeckFunnel':
    case 'separatoryFunnel': {
      const cupB = T + h * (kind === 'longNeckFunnel' ? 0.25 : 0.45);
      const stemW = Math.max(2 * U, w * 0.12);
      if (kind === 'separatoryFunnel') {
        fillLiquid(L + w * 0.15, R - w * 0.15, T + h * 0.15, cupB);
        ctx.beginPath();
        ctx.ellipse(base.x, (T + cupB) / 2 + h * 0.04, w / 2, (cupB - T) / 2, 0, 0, Math.PI * 2);
        ctx.stroke();
        line(ctx, { x: base.x - 3 * U, y: cupB + h * 0.08 }, { x: base.x + 3 * U, y: cupB + h * 0.08 }); // 活塞
      } else path([{ x: L, y: T }, { x: base.x - stemW / 2, y: cupB }, { x: base.x - stemW / 2, y: B }]);
      if (kind !== 'separatoryFunnel') path([{ x: R, y: T }, { x: base.x + stemW / 2, y: cupB }, { x: base.x + stemW / 2, y: B }]);
      else {
        line(ctx, { x: base.x - stemW / 2, y: cupB }, { x: base.x - stemW / 2, y: B });
        line(ctx, { x: base.x + stemW / 2, y: cupB }, { x: base.x + stemW / 2, y: B });
      }
      break;
    }
    case 'stand': {
      ctx.lineWidth = 1.6 * U;
      line(ctx, { x: L, y: B }, { x: R, y: B });
      line(ctx, { x: L, y: B - 3 * U }, { x: R, y: B - 3 * U });
      line(ctx, { x: L + w * 0.2, y: B - 3 * U }, { x: L + w * 0.2, y: T });
      line(ctx, { x: L + w * 0.2, y: T + h * 0.35 }, { x: R, y: T + h * 0.35 }); // 铁夹横杆
      break;
    }
    case 'uTube': {
      const tw = w * 0.22;
      const r = (w - tw) / 2;
      fillLiquid(L, R, T + h * 0.5, B);
      ctx.beginPath();
      ctx.moveTo(L, T);
      ctx.lineTo(L, B - r - tw / 2);
      ctx.arc(base.x, B - r - tw / 2, r + tw / 2, Math.PI, 0, true);
      ctx.lineTo(R, T);
      ctx.moveTo(L + tw, T);
      ctx.lineTo(L + tw, B - r - tw / 2);
      ctx.arc(base.x, B - r - tw / 2, r - tw / 2, Math.PI, 0, true);
      ctx.lineTo(R - tw, T);
      ctx.stroke();
      break;
    }
    default:
      path([{ x: L, y: T }, { x: L, y: B }, { x: R, y: B }, { x: R, y: T }], true);
  }
  ctx.restore();
  return { x: L, y: T, w, h };
}

/** 化学式标签（数字下标、电荷上标，正体）。 */
function chemLabelRuns(text: string): Run[] {
  return chemRuns(text).map((r) => ({ text: r.text, kind: r.kind, italic: false }));
}

/**
 * 结构式 / 键线式：先画键（有标签的原子处留空），再画原子符号（白底，避免压线）。
 * 键线式（skeletal）中，未写元素或元素为 C、且没有 label 的原子只是折点。
 */
function drawMolecule(ctx: Ctx, U: number, it: Extract<ItemSpec, { type: 'molecule' }>, toPx: (v: Vec) => Vec, at: { o: Vec; k: number }, labeler: Labeler) {
  const pos = new Map(it.atoms.map((a) => [a.id, toPx({ x: at.o.x + a.x * at.k, y: at.o.y + a.y * at.k })]));
  const textOf = (a: (typeof it.atoms)[number]) => {
    if (a.label) return a.label;
    const el = a.el ?? 'C';
    if (it.skeletal && el === 'C') return '';
    return el + (a.charge ? `^{${a.charge}}` : '');
  };
  const size = 13 * U;
  const shown = new Map(it.atoms.map((a) => [a.id, textOf(a)]));
  ctx.save();
  ctx.setLineDash([]);
  ctx.strokeStyle = INK.black;
  ctx.lineWidth = 1.2 * U;
  for (const b of it.bonds) {
    let p = pos.get(b.from)!;
    let q = pos.get(b.to)!;
    const d = norm({ x: q.x - p.x, y: q.y - p.y });
    const n = { x: -d.y, y: d.x };
    const cut = size * 0.55;
    if (shown.get(b.from)) p = { x: p.x + d.x * cut, y: p.y + d.y * cut };
    if (shown.get(b.to)) q = { x: q.x - d.x * cut, y: q.y - d.y * cut };
    const order = b.order ?? 1;
    const gap = 2.6 * U;
    const offs = order === 1 ? [0] : order === 2 ? [-gap / 2, gap / 2] : [-gap, 0, gap];
    for (const o of offs) line(ctx, { x: p.x + n.x * o, y: p.y + n.y * o }, { x: q.x + n.x * o, y: q.y + n.y * o });
  }
  ctx.restore();
  for (const a of it.atoms) {
    const t = shown.get(a.id);
    if (!t) continue;
    const v = pos.get(a.id)!;
    const runs = a.charge && !a.label ? [...chemLabelRuns(a.el ?? 'C'), { text: a.charge, kind: 'sup' as const, italic: false }] : chemLabelRuns(t);
    const m = measureRich(ctx, runs, size);
    ctx.save();
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(v.x - m.w / 2 - 1 * U, v.y - m.h / 2, m.w + 2 * U, m.h);
    ctx.restore();
    drawRich(ctx, runs, v.x, v.y, size, INK.black);
    labeler.placed.push({ x: v.x - m.w / 2, y: v.y - m.h / 2, w: m.w, h: m.h });
  }
}

// ---------------- 数轴 ----------------

function numberLineHeight(spec: FigureSpec, W: number): number {
  const U = W / 400;
  const levels = spec.numberLine?.ranges?.length ?? 0;
  return Math.round(52 * U + levels * 8 * U + (spec.caption ? 18 * U : 0));
}

function drawNumberLine(ctx: Ctx, spec: FigureSpec, W: number, H: number) {
  const nl = spec.numberLine!;
  const U = W / 400;
  const min = evalConst(nl.min);
  const max = evalConst(nl.max);
  const step = nl.step !== undefined ? evalConst(nl.step) : niceStep(max - min, 10);
  const pad = step * 0.7;
  const x0 = 14 * U;
  const x1 = W - 18 * U;
  const yAxis = H - (spec.caption ? 18 * U : 0) - 22 * U;
  const X = (v: number) => x0 + ((v - (min - pad)) / (max + pad - (min - pad))) * (x1 - x0);
  ctx.strokeStyle = INK.black;
  ctx.lineWidth = 1.2 * U;
  ctx.setLineDash([]);
  line(ctx, { x: x0 - 6 * U, y: yAxis }, { x: x1 + 10 * U, y: yAxis });
  arrowHead(ctx, U, { x: x1 + 10 * U, y: yAxis }, { x: 1, y: 0 }, INK.black);
  const every = nl.labelEvery ?? 1;
  let k = 0;
  for (let v = Math.ceil(min / step - 1e-9) * step; v <= max + step * 1e-9 && k <= 60; v += step, k++) {
    const x = X(v);
    line(ctx, { x, y: yAxis }, { x, y: yAxis - 2.6 * U });
    if (k % every === 0) drawRich(ctx, richRuns(fmtNum(v)), x, yAxis + 8 * U, 11 * U, INK.black);
  }
  const dotAt = (v: number, hollow: boolean, y = yAxis) => {
    ctx.beginPath();
    ctx.arc(X(v), y, 2.2 * U, 0, Math.PI * 2);
    ctx.fillStyle = hollow ? '#ffffff' : INK.black;
    ctx.fill();
    ctx.lineWidth = 1 * U;
    ctx.strokeStyle = INK.black;
    ctx.stroke();
  };
  (nl.ranges ?? []).forEach((r, i) => {
    const h = yAxis - (10 + i * 8) * U;
    const a = r.from !== undefined ? X(evalConst(r.from)) : x0 - 4 * U;
    const b = r.to !== undefined ? X(evalConst(r.to)) : x1 + 4 * U;
    ctx.strokeStyle = INK.black;
    ctx.lineWidth = 1.3 * U;
    ctx.beginPath();
    if (r.from !== undefined) ctx.moveTo(a, yAxis);
    else ctx.moveTo(a, h);
    ctx.lineTo(a, h);
    ctx.lineTo(b, h);
    if (r.to !== undefined) ctx.lineTo(b, yAxis);
    ctx.stroke();
    if (r.from !== undefined) dotAt(evalConst(r.from), !!r.fromOpen);
    if (r.to !== undefined) dotAt(evalConst(r.to), !!r.toOpen);
  });
  for (const p of nl.points ?? []) {
    const v = evalConst(p.value);
    dotAt(v, !!p.hollow);
    if (p.label) drawRich(ctx, richRuns(p.label), X(v), yAxis - 8 * U - (nl.ranges?.length ? (nl.ranges.length * 8 + 4) * U : 0), 12 * U, INK.black);
  }
}

// ---------------- 统计图（印刷友好：灰度 + 纹理区分系列，≥2 组时有图例） ----------------

const SERIES_FILLS: ('white' | 'light' | 'hatch' | 'dark' | 'cross')[] = ['light', 'hatch', 'dark', 'cross'];
const PIE_FILLS: ('white' | 'light' | 'hatch' | 'dark' | 'cross')[] = ['white', 'light', 'hatch', 'cross', 'dark'];

function fillShape(ctx: Ctx, U: number, kind: 'white' | 'light' | 'hatch' | 'dark' | 'cross', box: Box) {
  ctx.fillStyle = kind === 'light' ? '#cfcfcf' : kind === 'dark' ? '#5c5c5c' : '#ffffff';
  ctx.fill();
  // hatch 会换掉当前路径，Canvas 的 restore 无法恢复路径。
  ctx.strokeStyle = INK.black;
  ctx.lineWidth = U;
  ctx.stroke();
  if (kind === 'hatch') hatch(ctx, U, box);
  if (kind === 'cross') hatch(ctx, U, box, true);
}

function drawChart(ctx: Ctx, spec: FigureSpec, W: number, H0: number) {
  const ch = spec.chart!;
  const U = W / 400;
  const H = H0 - (spec.caption ? Math.round(W * 0.06) : 0);
  const size = 11 * U;
  if (ch.type === 'pie') {
    const vals = ch.series[0].values;
    const total = vals.reduce((a, b) => a + b, 0);
    const cx = W / 2;
    const cy = H / 2;
    const R = Math.min(W, H) * 0.34;
    let a = -Math.PI / 2;
    const labels: { text: string; at: Vec }[] = [];
    vals.forEach((v, i) => {
      const sweep = (v / total) * Math.PI * 2;
      if (sweep <= 0) return;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.arc(cx, cy, R, a, a + sweep);
      ctx.closePath();
      ctx.save();
      fillShape(ctx, U, PIE_FILLS[i % PIE_FILLS.length], { x: cx - R, y: cy - R, w: 2 * R, h: 2 * R });
      ctx.restore();
      const mid = a + sweep / 2;
      const pct = `${Math.round((v / total) * 1000) / 10}%`;
      const text = ch.valueLabels === false ? ch.categories[i] : `${ch.categories[i]} ${pct}`;
      labels.push({ text, at: { x: cx + Math.cos(mid) * R * 1.22, y: cy + Math.sin(mid) * R * 1.18 } });
      a += sweep;
    });
    for (const l of labels) drawRich(ctx, richRuns(l.text), l.at.x, l.at.y, size, INK.black);
    return;
  }
  const n = ch.categories.length;
  const maxV = Math.max(...ch.series.flatMap((s) => s.values), 0);
  const span = ch.yMax ?? (maxV || 1);
  const step = ch.yStep && span / ch.yStep <= 60 ? ch.yStep : niceStep(span, 5);
  const top = ch.yMax ?? Math.max(step, Math.ceil((maxV * 1.05) / step) * step);
  const legendH = ch.series.length > 1 ? 16 * U : 0;
  const yLabelW = Math.max(...[0, top].map((v) => fmtNum(v).length)) * size * 0.55 + 6 * U;
  const left = 10 * U + yLabelW;
  const right = W - (ch.xLabel ? 26 * U : 12 * U);
  const plotTop = 14 * U + legendH;
  const bottom = H - 22 * U;
  const Y = (v: number) => bottom - (v / top) * (bottom - plotTop);
  // 网格（浅）与轴
  ctx.setLineDash([]);
  for (let k = 0; k <= Math.min(100, top / step + 1e-9); k++) {
    const v = k * step;
    const y = Y(v);
    ctx.strokeStyle = v === 0 ? INK.black : '#dddddd';
    ctx.lineWidth = (v === 0 ? 1.2 : 0.6) * U;
    line(ctx, { x: left, y }, { x: right, y });
    drawRich(ctx, richRuns(fmtNum(v)), left - yLabelW / 2 - 2 * U, y, size, INK.black);
  }
  ctx.strokeStyle = INK.black;
  ctx.lineWidth = 1.2 * U;
  line(ctx, { x: left, y: bottom }, { x: left, y: plotTop - 8 * U });
  arrowHead(ctx, U, { x: left, y: plotTop - 8 * U }, { x: 0, y: -1 }, INK.black);
  line(ctx, { x: left, y: bottom }, { x: right + 6 * U, y: bottom });
  arrowHead(ctx, U, { x: right + 6 * U, y: bottom }, { x: 1, y: 0 }, INK.black);
  if (ch.yLabel) drawRich(ctx, richRuns(ch.yLabel), left + 4 * U + measureRich(ctx, richRuns(ch.yLabel), size).w / 2, plotTop - 10 * U, size, INK.black);
  if (ch.xLabel) drawRich(ctx, richRuns(ch.xLabel), right + 14 * U, bottom + 9 * U, size, INK.black);
  const band = (right - left) / n;
  ch.categories.forEach((c, i) => drawRich(ctx, richRuns(c), left + band * (i + 0.5), bottom + 9 * U, size, INK.black));

  const S = ch.series.length;
  if (ch.type === 'bar') {
    const groupW = band * 0.64;
    const bw = groupW / S;
    ch.series.forEach((s, si) => {
      s.values.forEach((v, i) => {
        const x = left + band * i + (band - groupW) / 2 + bw * si;
        const y = Y(v);
        const box = { x: x + 0.5 * U, y, w: bw - 1 * U, h: bottom - y };
        ctx.beginPath();
        ctx.rect(box.x, box.y, box.w, box.h);
        ctx.save();
        fillShape(ctx, U, SERIES_FILLS[si], box);
        ctx.restore();
        if (ch.valueLabels) drawRich(ctx, richRuns(fmtNum(v)), x + bw / 2, y - 6 * U, size * 0.9, INK.black);
      });
    });
  } else {
    const dashes = [[], [4.5 * U, 3 * U], [1.5 * U, 2.5 * U], [6 * U, 2 * U, 1.5 * U, 2 * U]];
    ch.series.forEach((s, si) => {
      const ps = s.values.map((v, i) => ({ x: left + band * (i + 0.5), y: Y(v) }));
      ctx.strokeStyle = INK.black;
      ctx.lineWidth = 1.3 * U;
      ctx.setLineDash(dashes[si]);
      ctx.beginPath();
      ps.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
      ctx.stroke();
      ctx.setLineDash([]);
      ps.forEach((p, i) => {
        marker(ctx, U, si, p);
        if (ch.valueLabels) drawRich(ctx, richRuns(fmtNum(s.values[i])), p.x, p.y - 7 * U, size * 0.9, INK.black);
      });
    });
  }
  if (S > 1) {
    let x = right;
    const y = 8 * U;
    for (let si = S - 1; si >= 0; si--) {
      const name = ch.series[si].name || `系列${si + 1}`;
      const tw = measureRich(ctx, richRuns(name), size).w;
      x -= tw;
      drawRich(ctx, richRuns(name), x + tw / 2, y, size, INK.black);
      x -= 3 * U;
      if (ch.type === 'bar') {
        const box = { x: x - 8 * U, y: y - 3.5 * U, w: 8 * U, h: 7 * U };
        ctx.beginPath();
        ctx.rect(box.x, box.y, box.w, box.h);
        ctx.save();
        fillShape(ctx, U, SERIES_FILLS[si], box);
        ctx.restore();
        x -= 8 * U;
      } else {
        ctx.strokeStyle = INK.black;
        ctx.lineWidth = 1.3 * U;
        ctx.setLineDash([[], [4.5 * U, 3 * U], [1.5 * U, 2.5 * U], [6 * U, 2 * U, 1.5 * U, 2 * U]][si]);
        line(ctx, { x: x - 14 * U, y }, { x, y });
        ctx.setLineDash([]);
        marker(ctx, U, si, { x: x - 7 * U, y });
        x -= 14 * U;
      }
      x -= 8 * U;
    }
  }
}

function marker(ctx: Ctx, U: number, si: number, p: Vec) {
  const r = 2.4 * U;
  ctx.beginPath();
  if (si === 1) ctx.rect(p.x - r, p.y - r, 2 * r, 2 * r);
  else if (si === 2) {
    ctx.moveTo(p.x, p.y - r * 1.2);
    ctx.lineTo(p.x + r * 1.1, p.y + r * 0.8);
    ctx.lineTo(p.x - r * 1.1, p.y + r * 0.8);
    ctx.closePath();
  } else if (si === 3) {
    ctx.moveTo(p.x, p.y - r * 1.3);
    ctx.lineTo(p.x + r * 1.3, p.y);
    ctx.lineTo(p.x, p.y + r * 1.3);
    ctx.lineTo(p.x - r * 1.3, p.y);
    ctx.closePath();
  } else ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
  ctx.fillStyle = si === 0 ? INK.black : '#ffffff';
  ctx.fill();
  ctx.strokeStyle = INK.black;
  ctx.lineWidth = 0.9 * U;
  ctx.stroke();
}
