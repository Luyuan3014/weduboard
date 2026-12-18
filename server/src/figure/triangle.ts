import { mathText, midpointIn } from './conditions.js';
import { dist, resolveFigure } from './geometry.js';
import { parseFigureSpec, type FigureSpec, type ItemSpec, type PointSpec } from './spec.js';

/** 仅接受整题都能解释的三边或两边及夹角构造。多余条件一律交回模型。 */
export function constructTriangle(stem: string): FigureSpec | undefined {
  const text = mathText(stem);
  const head = /^(?:如图(?:所示)?,?)?(?:已知)?(?:在)?(直角三角形|三角形|(?:Rt|RT)?△)([A-Z]{3})中?,?/.exec(text);
  if (!head || new Set(head[2]).size !== 3) return;
  const vertices = head[2].split('');
  const right = head[1] !== '三角形' && head[1] !== '△';
  const edge = (a: string, b: string) => [a, b].sort().join('');
  const sides = new Map<string, number>();
  const extra: PointSpec[] = [];
  const items: ItemSpec[] = [];
  let vertex = '', angle = 0;
  const parts = text.slice(head[0].length).split(/[,、]/).filter(Boolean);
  for (const [index, part] of parts.entries()) {
    const side = /^([A-Z])([A-Z])=(\d+(?:\.\d+)?)$/.exec(part);
    const deg = /^∠([A-Z]{3}|[A-Z])=(\d+(?:\.\d+)?)°$/.exec(part);
    const mid = midpointIn(part);
    const line = /^连接([A-Z])([A-Z])$/.exec(part);
    if (side) {
      const [, a, b, label] = side;
      if (a === b || !vertices.includes(a) || !vertices.includes(b) || sides.has(edge(a, b)) || !(Number(label) > 0)) return;
      sides.set(edge(a, b), Number(label));
      items.push({ type: 'segment', from: a, to: b, label });
    } else if (deg) {
      if (vertex || ![...deg[1]].every(id => vertices.includes(id)) || new Set(deg[1]).size !== deg[1].length) return;
      vertex = deg[1][1] ?? deg[1];
      angle = Number(deg[2]);
      if (!(angle > 0 && angle < 180) || (right && angle !== 90)) return;
    } else if (mid) {
      if (vertices.includes(mid.id) || !vertices.includes(mid.a) || !vertices.includes(mid.b)) return;
      extra.push({ id: mid.id, midpoint: [mid.a, mid.b], dot: 'solid' });
    } else if (line) {
      items.push({ type: 'segment', from: line[1], to: line[2] });
    } else if (index !== parts.length - 1 || !/^求(?:出)?(?:斜边|线段)?(?:[A-Z]{2}|∠(?:[A-Z]{3}|[A-Z])|面积|周长)(?:的?(?:长度?|度数|大小))?[?.]?$/.test(part)) {
      return;
    } else if ([...part.matchAll(/[A-Z]/g)].some(([id]) => !vertices.includes(id) && !extra.some(p => p.id === id))) return;
  }
  if (!vertex && (right || sides.size !== 3)) return;
  vertex ||= vertices[2];
  const [a, b] = vertices.filter(id => id !== vertex);
  const ca = sides.get(edge(vertex, a)), cb = sides.get(edge(vertex, b)), ab = sides.get(edge(a, b));
  if (!ca || !cb || !Number.isFinite(ca + cb)) return;
  let x: number, y: number;
  if (angle) {
    if (ab) return;
    const radians = angle * Math.PI / 180;
    x = angle === 90 ? 0 : ca * Math.cos(radians);
    y = ca * Math.sin(radians);
    items.push({ type: 'angle', vertex, from: b, to: a, ...(angle === 90 ? { right: true } : { label: angle + '°' }) });
  } else {
    if (!ab || ab >= ca + cb || ab <= Math.abs(ca - cb)) return;
    x = (ca ** 2 + cb ** 2 - ab ** 2) / (2 * cb);
    y = Math.sqrt(ca ** 2 - x ** 2);
  }
  if (!Number.isFinite(y) || y < Math.max(ca, cb) * 0.03) return;
  if (!ab) items.push({ type: 'segment', from: a, to: b });
  return { version: 1, kind: 'geometry', points: [{ id: vertex, at: [0, 0] }, { id: a, at: [x, y] }, { id: b, at: [cb, 0] }, ...extra], items };
}

/** 只补已由勾股定理和题目答案双重确认的斜边。含其他构造时保留完整解析交给模型。 */
export function explainHypotenuse(triangle: FigureSpec, question: { stem: string; answer?: string; explanation?: string }, previous?: unknown) {
  const goal = /求(?:出)?(?:斜边|线段)?([A-Z]{2})(?:的?长度?)?[?,.]*$/.exec(mathText(question.stem));
  const answer = /^(?:([A-Z]{2})=)?(\d+(?:\.\d+)?)[,]?$/.exec(mathText(question.answer ?? ''));
  const explanation = mathText(question.explanation ?? '');
  if (!goal || !answer || triangle.points.length !== 3 || triangle.items.length !== 4) return;
  if (explanation && (!explanation.includes('勾股') || /作|连接|辅助|延长|垂足|中点|另解|坐标|面积|相似/.test(explanation))) return;
  const [c, a, b] = triangle.points.map(p => p.id);
  const hyp = [a + b, b + a];
  if (!hyp.includes(goal[1]) || (answer[1] && !hyp.includes(answer[1]))) return;
  if (!triangle.items.some(it => it.type === 'angle' && it.right)) return;
  const expected = resolveFigure(triangle).pts;
  const length = dist(expected.get(a)!, expected.get(b)!);
  if (Math.abs(length - Number(answer[2])) > 1e-9 * length) return;

  const base = previous ? parseFigureSpec(previous).spec : triangle;
  if (base?.kind !== 'geometry' || base.points.length !== 3 || base.items.length !== 4) return;
  const r = resolveFigure(base);
  if (r.errors.length || ![a, b, c].every(id => r.pts.has(id))) return;
  for (const [u, v] of [[a, b], [a, c], [b, c]]) {
    if (Math.abs(dist(r.pts.get(u)!, r.pts.get(v)!) - dist(expected.get(u)!, expected.get(v)!)) > 1e-8 * length) return;
  }
  const side = base.items.find(it => it.type === 'segment' && hyp.includes(it.from + it.to));
  if (side?.type !== 'segment') return;
  if (previous) base.items.push({ ...side, label: answer[2] });
  else side.label = answer[2];
  return base;
}
