import type { FigureSpec } from './spec.js';
import type { CheckContext, Resolved } from './geometry.js';
import { projectileErrors } from './projectile.js';

/** 只匹配明确给出的条件和所求量，保留标点区分「求 AB」与「求 AB 的中点」。 */
export function mathText(text: string): string {
  return text.normalize('NFKC')
    .replace(/\\(?:angle|measuredangle)\b/g, '∠').replace(/\\(?:triangle|Delta)\b/g, '△')
    .replace(/\\perp\b/g, '⊥').replace(/\\parallel\b/g, '∥')
    .replace(/\^?\{?\\circ\}?/g, '°').replace(/\\sqrt\{(\d+)\}/g, '√$1')
    .replace(/\\(?:mathrm|text|overline)\{([A-Za-z]+)\}/g, '$1')
    .replace(/\\[()[\],;! ]|[\s$]/g, '').replace(/[。;!]/g, ',');
}

export function midpointIn(clause: string) {
  const direct = /^(?:已知|且|设|取|作)?(?:点)?([A-Z])(?:是|为)(?:线段|边|斜边)?([A-Z])([A-Z])的?中点$/.exec(clause);
  if (direct) return { id: direct[1], a: direct[2], b: direct[3] };
  const reverse = /^(?:取|作|设)?(?:线段|边|斜边)?([A-Z])([A-Z])的?中点(?:为|是)?(?:点)?([A-Z])$/.exec(clause);
  if (reverse) return { id: reverse[3], a: reverse[1], b: reverse[2] };
}

const reversed = (name: string) => name.split('').reverse().join('');

function soughtQuantities(text: string) {
  const names = new Set<string>();
  const add = (name: string) => {
    const angle = name.startsWith('∠');
    names.add(name);
    names.add(angle ? '∠' + reversed(name.slice(1)) : reversed(name));
  };
  for (const m of text.matchAll(/求(?:出)?(?:线段|斜边|边|角)?(∠[A-Z]{3}|∠[A-Z]|[A-Z]{2})(?:的?(?:长度?|度数|大小|值))?(?=$|[,、?。.]|为多少)/g)) add(m[1]);
  for (const m of text.matchAll(/(?<![A-Za-z∠])(∠[A-Z]{3}|∠[A-Z]|[A-Z]{2})(?:的?(?:长度?|度数|大小))?(?:=|为|是)(?:\?|多少|\(\)|_{2,})/g)) add(m[1]);
  return names;
}

export function conditionErrors(spec: FigureSpec, r: Resolved, ctx: CheckContext): string[] {
  if (!ctx.givenText) return [];
  const text = mathText(ctx.givenText);
  const errors = new Set(ctx.target === 'explanation' ? projectileErrors(spec, r, text) : []);
  const names = new Map(spec.points.map(p => [p.id, p.label || p.id]));
  if (spec.kind === 'geometry' || spec.kind === 'coordinate') {
    const pts = new Map([...names].map(([id, name]) => [name, r.pts.get(id)!]));
    const premises = text.split(/求证|证明|判断|是否|下列|若|假设/, 1)[0];
    for (const part of premises.split(/[,、]/)) {
      const pair = /^(?:已知|且)?([A-Z])([A-Z])([⊥∥=])([A-Z])([A-Z])$/.exec(part);
      if (pair && !r.projected.size) {
        const [a, b, c, d] = [pair[1], pair[2], pair[4], pair[5]].map(name => pts.get(name));
        if (!a || !b || !c || !d) continue;
        const x = b.x - a.x, y = b.y - a.y, u = d.x - c.x, v = d.y - c.y;
        const l = Math.hypot(x, y), k = Math.hypot(u, v);
        const mismatch = pair[3] === '=' ? Math.abs(l - k) > Math.max(l, k) * 0.02
          : Math.abs(pair[3] === '⊥' ? x * u + y * v : x * v - y * u) > l * k * Math.sin(Math.PI / 120);
        if (mismatch || Math.min(l, k) < 1e-9) errors.add('图上坐标与题干条件 ' + part + ' 不符，请按条件重新构造');
      }
      const m = midpointIn(part);
      if (!m) continue;
      const [a, b, d] = [m.a, m.b, m.id].map(name => pts.get(name));
      if (!a || !b) continue;
      const length = Math.hypot(a.x - b.x, a.y - b.y);
      if (!d || length < 1e-9 || Math.hypot(d.x - (a.x + b.x) / 2, d.y - (a.y + b.y) / 2) > length * 1e-4)
        errors.add('题干指定 ' + m.id + ' 是 ' + m.a + m.b + ' 的中点，请用 midpoint 构造该点');
    }
  }
  if (ctx.target === 'stem') {
    const sought = soughtQuantities(text);
    if (!sought.size) return [...errors];
    const isGoal = (name: string) => sought.has(name) || (name.startsWith('∠') && name.length === 4 && sought.has('∠' + name[2]));
    const inspect = (label: string, name?: string) => {
      const s = mathText(label).replace(/_\{?\d+\}?/g, '');
      if (!/[0-9π√]/.test(s)) return;
      for (const m of s.matchAll(/(?<![A-Za-z∠])(∠[A-Z]{3}|∠[A-Z]|[A-Z]{2})[=:为]/g))
        if (isGoal(m[1])) name = m[1];
      if (name && isGoal(name))
        errors.add('题图不能标出所求量 ' + name + ' 的数值，请删除标注或改用 ?');
    };
    if (spec.caption) inspect(spec.caption);
    for (const p of spec.points) if (p.label) inspect(p.label);
    for (const it of spec.items) {
      if (it.type === 'text') inspect(it.text);
      if (it.type === 'angle') {
        const name = '∠' + names.get(it.from) + names.get(it.vertex) + names.get(it.to);
        if (it.right && isGoal(name)) errors.add('题图不能用直角符号提前给出所求角 ' + name);
        if (it.label) inspect(it.label, name);
      } else if (it.type === 'segment' && it.label) inspect(it.label, names.get(it.from)! + names.get(it.to)!);
      else if ('label' in it && it.label) inspect(it.label);
    }
  }
  return [...errors];
}
