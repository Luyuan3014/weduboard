import { parseUnit } from '../shared/units.js';
import { compileFn, evalConst } from './expr.js';
import { resolveFigure, type Resolved, type Vec } from './geometry.js';
import { parseFigureSpec, type FigureSpec } from './spec.js';

/** 仅处理能辨认出水平台面、水平地面和出射端的平抛示意图。世界坐标 y 向上。 */
function platform(spec: FigureSpec, r: Resolved, text: string) {
  if ((spec.kind !== 'diagram' && spec.kind !== 'geometry') || r.projected.size || !/平台|台面|桌面|高台/.test(text)
    || !/平抛|水平.{0,8}(?:飞出|抛出)|(?:飞出|抛出).{0,6}水平/.test(text) || !/地面|落地|落点/.test(text)) return;
  const P = (id: string) => r.pts.get(id)!;
  const lines = spec.items.filter(it => it.type === 'surface' || it.type === 'segment');
  const flat = lines.filter(it => Math.abs(P(it.from).y - P(it.to).y) < 1e-7);
  const levels: typeof flat = flat.filter(it => it.type === 'surface');
  if (levels.length < 2) {
    // 纯线段示意图只取高度标记或垂足所对应的两条水平线。
    const h = lines.find(it => it.type === 'segment' && it.label === 'h' && Math.abs(P(it.from).x - P(it.to).x) < 1e-7);
    const edge = h?.from ?? spec.points.find(p => 'foot' in p)?.id;
    if (!edge) return;
    levels.push(...flat.filter(it => it.type === 'segment' && (!it.arrow || it.arrow === 'none')
      && (!it.style || it.style === 'solid') && (!it.label || /地面|平台|台面/.test(it.label))
      && (P(it.from).x - P(edge).x) * (P(it.to).x - P(edge).x) <= 0));
  }
  if (levels.length !== 2) return;
  levels.sort((a, b) => P(b.from).y - P(a.from).y);
  const [table, ground] = levels;
  const ends = [table.from, table.to].sort((a, b) => P(a).x - P(b).x);
  const floor = [ground.from, ground.to].sort((a, b) => P(a).x - P(b).x);
  const y = P(floor[0]).y, drop = P(ends[0]).y - y;
  if (drop < 1e-7) return;
  const eps = drop * 1e-6;
  const sides = new Set([...text.matchAll(/(?:平台|台面|桌面|高台)的?([左右])(?:边缘|侧|端|边)|向([左右])(?:水平)?(?:飞出|抛出|平抛)/g)].map(m => m[1] ?? m[2]));
  if (sides.size > 1) return;
  const candidates = sides.size ? [ends[sides.has('右') ? 1 : 0]] : ends.filter(id =>
    spec.points.some(p => 'foot' in p && p.foot === id && Math.abs(P(p.id).y - y) < eps)
    || lines.some(it => it.type === 'segment' && it.label === 'h' && [it.from, it.to].includes(id)
      && Math.abs(P(it.from).x - P(it.to).x) < eps));
  if (candidates.length !== 1) return;
  const edge = candidates[0], right = edge === ends[1];
  const x = P(edge).x, sign = right ? 1 : -1;
  const foot = spec.points.find(p => Math.abs(P(p.id).x - x) < eps && Math.abs(P(p.id).y - y) < eps);
  return { foot: foot?.id, end: floor[right ? 1 : 0], x, y, sign, drop, eps };
}

function measurements(text: string) {
  const lengths = new Map<string, number>();
  for (const m of text.matchAll(/(?:h|x_?\{?([A-Z0-9])\}?)=(\d+(?:\.\d+)?)(mm|cm|dm|m|km)(?![a-zA-Z/^])/g)) {
    const key = m[1] ?? 'h', value = Number(m[2]) * parseUnit(m[3])!.f;
    if (!(value > 0 && Number.isFinite(value)) || lengths.has(key)) return new Map<string, number>();
    lengths.set(key, value);
  }
  return lengths;
}

/** 不能把画幅不足降级成方向错误。落点和射程均以台边在地面上的投影为基准。 */
export function projectileErrors(spec: FigureSpec, r: Resolved, text: string): string[] {
  const frame = platform(spec, r, text);
  if (!frame) return [];
  const { x, y, sign, eps, drop } = frame;
  const lengths = measurements(text);
  const side = sign > 0 ? '右' : '左';
  const P = (id: string) => r.pts.get(id)!;
  const errors = new Set<string>();
  const ranges = new Map<string, number>();
  const check = (p: Vec, key?: string) => {
    const dx = sign * (p.x - x);
    if (!(dx > eps && Math.abs(p.y - y) <= eps))
      errors.add(`平抛落点必须在平台边缘投影点的${side}侧地面上（x${sign > 0 ? '>' : '<'}${x}，y=${y}），不能为适应画幅改变方向或悬空`);
    if (!key) return;
    if (ranges.has(key) && Math.abs(ranges.get(key)! - dx) > eps) errors.add('水平射程 x_' + key + ' 的端点与落点不一致');
    ranges.set(key, dx);
  };
  const dots = new Set(spec.points.filter(p => p.dot === 'solid' || p.dot === 'hollow').map(p => P(p.id)));
  for (const p of spec.points) {
    const key = /^(?:Q_?|落点)([A-Z0-9])$/.exec((p.label || p.id).replace(/[{}]/g, ''))?.[1];
    if (key && (lengths.has(key) || dots.has(P(p.id)))) check(P(p.id), key);
  }
  for (const it of spec.items) {
    if (it.type === 'polyline' && it.points.length > 2) {
      const ends = [it.points[0], it.points.at(-1)!].map(p => typeof p === 'string' ? P(p) : { x: evalConst(p[0]), y: evalConst(p[1]) });
      const [start, tip] = ends.sort((a, b) => b.y - a.y);
      if (Math.abs(start.x - x) < eps && Math.abs(start.y - y - drop) < eps && tip.y < start.y - eps) check(tip);
    }
    if (it.type === 'function' && it.domain) {
      const [a, b] = it.domain.map(evalConst);
      const f = compileFn(it.expr);
      if (Math.min(Math.abs(a - x), Math.abs(b - x)) < eps && Math.abs(f(x) - y - drop) < eps) {
        const end = Math.abs(a - x) < eps ? b : a;
        check({ x: end, y: f(end) });
      }
    }
    if (it.type !== 'segment' && it.type !== 'force') continue;
    const label = it.label?.replace(/[\s{}]/g, '') ?? '';
    const velocity = /^v_?([A-Z0-9])(?:=|$)/.exec(label)?.[1];
    if (velocity && lengths.has(velocity) && (it.type === 'force' || it.arrow === 'start' || it.arrow === 'end')) {
      const theta = it.type === 'force' ? evalConst(it.angle) * Math.PI / 180
        : Math.atan2(P(it.to).y - P(it.from).y, P(it.to).x - P(it.from).x) + (it.arrow === 'start' ? Math.PI : 0);
      const start = P(it.type === 'force' ? it.at : it.arrow === 'start' ? it.to : it.from);
      if (start.y >= y + drop - eps && sign * Math.cos(theta) < Math.cos(Math.PI / 120))
        errors.add('飞出平台的速度 v_' + velocity + ' 应水平向' + side);
    }
    if (it.type !== 'segment') continue;
    const range = /^x_?([A-Z0-9])?(?:=|$)/.exec(label);
    const a = P(it.from), b = P(it.to);
    const [origin, tip] = Math.abs(a.x - x) <= Math.abs(b.x - x) ? [a, b] : [b, a];
    if (!range) {
      if (Math.abs(origin.x - x) < eps && Math.abs(origin.y - y) < eps && Math.abs(tip.x - x) > eps && dots.has(tip)) check(tip);
      continue;
    }
    if (Math.abs(origin.x - x) > eps || Math.abs(origin.y - tip.y) > eps)
      errors.add('水平射程应从台边投影量起，标注线必须水平');
    if ((it.arrow === 'end' && tip === a) || (it.arrow === 'start' && tip === b))
      errors.add('水平射程箭头应由投影指向落点');
    // 尺寸线可平移至地面下方，但须对齐实际落点。
    const aligned = [...dots].find(p => Math.abs(p.x - tip.x) < eps && Math.abs(p.y - y) < eps);
    check(aligned ?? tip, range[1]);
  }
  for (const [i, a] of ranges) for (const [j, b] of ranges) {
    const u = lengths.get(i), v = lengths.get(j);
    if (u && v && u < v && (a >= b - eps || Math.abs(a * v - b * u) > 0.05 * b * u))
      errors.add('水平射程 x_' + i + ' 小于 x_' + j + '，请从同一投影点按相同比例标出两个落点');
  }
  return [...errors];
}

/** 以已核对的台高定标。水平位移正比于时间，竖直位移正比于时间的平方。 */
export function explainProjectile(previous: unknown, text: string) {
  const spec = parseFigureSpec(previous).spec;
  if (spec?.kind !== 'diagram' || !/射程|水平距离|水平位移/.test(text)) return;
  const r = resolveFigure(spec);
  if (r.errors.length) return;
  const frame = platform(spec, r, text);
  const lengths = measurements(text);
  const height = lengths.get('h');
  lengths.delete('h');
  if (!frame?.foot || !height || !lengths.size || lengths.size > 2 || (lengths.size === 1 && /两球|两小球/.test(text))) return;
  const { foot, end, x, y, sign, drop } = frame;
  const shots = [...lengths].sort((a, b) => a[1] - b[1]);
  if (shots.length === 2 && shots[0][1] === shots[1][1]) return;
  const gap = drop * 0.16;
  for (const [i, [key, length]] of shots.entries()) {
    const dx = sign * drop * length / height;
    const q = 'Q' + key, start = 'D' + key, stop = 'X' + key;
    const level = y - gap * (i + 1);
    spec.points.push(
      { id: q, at: [x + dx, y], dot: 'solid', label: 'Q_' + key, pos: sign > 0 ? 'NE' : 'NW' },
      { id: start, at: [x, level], label: '' }, { id: stop, at: [x + dx, level], label: '' },
    );
    spec.items.push(
      { type: 'function', expr: `${y + drop}-${drop}*((x-(${x}))/(${dx}))^2`,
        domain: sign > 0 ? [x, x + dx] : [x + dx, x], style: 'dashed' },
      { type: 'segment', from: q, to: stop, style: 'dotted', weight: 'thin' },
      { type: 'segment', from: start, to: stop, arrow: 'both', label: 'x_' + key, labelPos: sign > 0 ? 'right' : 'left' },
    );
    if (i === shots.length - 1) {
      spec.items.push({ type: 'segment', from: foot, to: start, style: 'dotted', weight: 'thin' });
      if (sign * (x + dx - r.pts.get(end)!.x) > 0) {
        spec.points.push({ id: 'Gx', at: [x + dx + sign * gap, y], label: '' });
        spec.items.push({ type: 'segment', from: end, to: 'Gx' });
      }
    }
  }
  return spec;
}
