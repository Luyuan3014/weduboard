// 导出用的题目 DOM（内联样式，独立于应用样式；公式用 KaTeX 渲染）。
import type { Question } from '../ai/types';
import { renderMathHtml } from '../ui/math';
import { explanationFiguresOf, normalizeFigureScale } from '../figures/model';
import { formatScore } from '../exam/paperOps';
import { normalizeKnowledgePoints } from '../ai/knowledge';
import type { FigurePosition } from '../exam/types';
import type { ResolvedTypography } from '../exam/typography';

const escapeText = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const FONT = '"Songti SC","STSong","SimSun","Noto Serif CJK SC","Times New Roman",serif';

/** 只处理已转义的普通文本，保留公式、坐标和小题序号。 */
function formatBlanks(text: string, type: Question['type']): string {
  const filled = text.replace(/_{3,}/g, (m) => {
    const em = Math.max(3.2, Math.min(8, m.length * 0.85));
    return `<span style="display:inline-block;min-width:${em.toFixed(1)}em;border-bottom:1px solid #111;vertical-align:-2px;margin:0 2px"></span>`;
  });
  if (type !== '单选' && type !== '多选') return filled;
  const width = type === '多选' ? 3.5 : 2;
  // 两侧括号和书写区作为整体换行，宽度随字号变化。
  return filled.replace(/[（(][^\S\r\n]*[)）]/g,
    `<span style="display:inline-block;white-space:nowrap;font-size:1.08em;line-height:1">（<span style="display:inline-block;width:${width}em"></span>）</span>`);
}

export interface BlockOpts {
  index: number;
  withAnswer: boolean;
  /** 教师版：未审核题标注 */
  pendingMark?: boolean;
  demo?: boolean;
  tutorial?: boolean;
  fontSize?: number;
  /** 试卷字号（exam/typography.ts）：题干、选项、答案、小字、答题空白行高分别取值；不传 = 按 fontSize 推算（旧行为） */
  typo?: Pick<ResolvedTypography, 'stem' | 'option' | 'answer' | 'meta' | 'lineGap' | 'scale'>;
  /** 试卷：分值（null/undefined 不显示） */
  score?: number | null;
  /** 试卷：不显示题型标签（已按题型分节） */
  hideType?: boolean;
  /** 试卷学生版：题后答题空白行数 */
  answerLines?: number;
  /**
   * 题图 data URL（assetId → URL，只含本次导出需要的图）。questionBlock 自己不读存储。
   * 需要图但这里没有 → 渲染醒目的「缺图」框，绝不静默略过。
   */
  figures?: ReadonlyMap<string, string>;
  figurePosition?: FigurePosition;
  /** 题图 / 解析图最大高度（px），随试卷栏宽缩放；缺省 300 / 260 */
  figureMaxH?: number;
  explanationFigureMaxH?: number;
  /** 选择题选项列数（窄栏用 1 列）；缺省 2 */
  optionColumns?: 1 | 2;
  /** 教师版：在答案前印「知识点：…」（只在 withAnswer 分支里生效；学生版绝不出现） */
  knowledge?: boolean;
}

const MISSING_BOX = 'margin:8px 0 4px 22px;padding:14px 12px;border:1.5px dashed #c98a00;border-radius:6px;color:#8a5a00;background:#fff8e6;font-size:13px;';

function figureEl(url: string, maxH: number, indent: number, position: FigurePosition = 'center', scale?: number): HTMLElement {
  const s = normalizeFigureScale(scale);
  const h = Math.round(maxH * s);
  const maxW = s < 1 ? `${Math.round(s * 100)}%` : '100%';
  const wrap = document.createElement('div');
  const beside = position === 'beside';
  wrap.style.cssText = beside
    ? `flex:0 0 ${Math.min(45, Math.round(33 * s))}%;margin-left:auto;`
    : `margin:10px 0 6px ${position === 'left' ? indent : 0}px;`;
  const margin = position === 'center' ? '0 auto' : position === 'left' ? '0 auto 0 0' : '0 0 0 auto';
  const img = document.createElement('img');
  img.src = url;
  img.alt = '题图';
  img.style.cssText = `display:block;margin:${margin};max-width:${beside ? '100%' : maxW};max-height:${h}px;object-fit:contain;`;
  wrap.append(img);
  return wrap;
}

export function questionBlock(q: Question, o: BlockOpts): HTMLElement {
  const fs = o.typo?.stem ?? o.fontSize ?? 15;
  const optFs = o.typo?.option ?? fs;
  const ansFs = o.typo?.answer ?? fs - 1;
  const metaFs = o.typo?.meta ?? fs - 3;
  const indent = Math.max(Math.round(22 * (o.typo?.scale ?? 1)), Math.ceil((String(o.index + 1).length * 0.5 + 0.25) * fs + 5));
  const el = document.createElement('div');
  el.style.cssText = `font-family:${FONT};font-size:${fs}px;line-height:1.7;color:#111;padding:8px 0 12px;`;
  const head = document.createElement('div');
  head.style.cssText = 'display:flex;align-items:baseline;';
  const no = document.createElement('b');
  no.textContent = `${o.index + 1}.`;
  no.style.cssText = `flex:none;box-sizing:border-box;min-width:${indent}px;padding-right:5px;font-family:"Times New Roman",serif;font-weight:700;color:#111;`;
  const stem = document.createElement('div');
  stem.style.cssText = 'flex:1;text-align:justify;';
  let tags = '';
  if (o.demo) tags += '<span style="color:#a35a00;border:1px solid #c98a00;border-radius:4px;padding:0 4px;font-size:12px;margin-right:6px">演示数据，非识别结果</span>';
  if (o.tutorial) tags += '<span style="color:#a35a00;border:1px solid #c98a00;border-radius:4px;padding:0 4px;font-size:12px;margin-right:6px">教程演示题，非 AI 生成</span>';
  if (o.pendingMark) tags += '<span style="color:#a35a00;border:1px solid #f3c98f;border-radius:4px;padding:0 4px;font-size:12px;margin-right:6px">待审核</span>';
  const typePrefix = !o.hideType && q.type ? `<span style="color:#333;font-size:${metaFs}px;margin-right:3px">【${escapeText(q.type)}】</span>` : '';
  const scorePrefix =
    o.score != null && Number.isFinite(o.score)
      ? `<span style="color:#111;font-weight:400;margin-right:2px">（${formatScore(o.score)}分）</span>`
      : '';
  stem.innerHTML = tags + typePrefix + scorePrefix + renderMathHtml(q.stem, (s) => formatBlanks(s, q.type));
  head.append(no, stem);
  // 题图：学生版与教师版都显示
  const img = q.figure?.image;
  const url = img ? o.figures?.get(img.assetId) : undefined;
  const figure = url ? figureEl(url, o.figureMaxH ?? 300, indent, o.figurePosition, img?.scale) : null;
  if (figure && o.figurePosition === 'beside') {
    // 保留题干的最小可读宽度，长公式放不下时题图自动移到下一行。
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;flex-wrap:wrap;align-items:flex-start;gap:0.6em 1em;';
    head.style.cssText += 'flex:1 0 14em;max-width:100%;';
    row.append(head, figure);
    el.append(row);
  } else {
    el.append(head);
    if (figure) el.append(figure);
  }
  if (!figure && (img || q.figure?.required)) {
    const box = document.createElement('div');
    box.style.cssText = MISSING_BOX;
    box.textContent = img ? '【缺图】本题题图无法从本机读取' : '【待补图】本题需要配图，导出时尚未挂图';
    el.append(box);
  }
  if (q.options.length) {
    const opts = document.createElement('div');
    opts.style.cssText = `padding-left:${indent}px;margin-top:4px;font-size:${optFs}px;display:grid;grid-template-columns:${o.optionColumns === 1 ? '1fr' : '1fr 1fr'};gap:3px 24px;color:#111;`;
    for (const op of q.options) {
      const d = document.createElement('div');
      d.style.cssText = 'padding-left:1.55em;text-indent:-1.55em;';
      d.innerHTML = `<span style="font-family:'Times New Roman',serif;display:inline-block;width:1.55em;text-indent:0">${op.label.replace(/[^A-Za-z]/g, '')}.</span>` + renderMathHtml(op.text);
      opts.append(d);
    }
    el.append(opts);
  }
  if (o.withAnswer) {
    const a = document.createElement('div');
    a.style.cssText = `margin:8px 0 0 ${indent}px;padding:8px 10px;background:#f6f7f9;border-radius:6px;font-size:${ansFs}px;color:#33363d;`;
    const kps = o.knowledge ? normalizeKnowledgePoints(q.knowledgePoints) : [];
    a.innerHTML = `${kps.length ? `<div style="margin-bottom:4px;color:#2f6a50;font-size:${Math.max(9, ansFs - 1)}px"><b>知识点：</b>${kps.map(escapeText).join('、')}</div>` : ''}<div><b>答案：</b>${renderMathHtml(q.answer)}</div><div style="margin-top:4px"><b>解析：</b>${renderMathHtml(q.explanation)}</div>`;
    // 解析图只在含答案的分支里渲染：学生版（withAnswer=false）绝不出现
    const exList = explanationFiguresOf(q);
    for (const entry of exList) {
      const ex = entry.figure;
      const exUrl = o.figures?.get(ex.assetId);
      const holder = document.createElement('div');
      holder.style.cssText = 'margin-top:6px;';
      if (entry.label) {
        const cap = document.createElement('div');
        cap.style.cssText = `margin-bottom:2px;color:#5b6270;font-size:${Math.max(9, ansFs - 2)}px;`;
        cap.textContent = entry.label;
        holder.append(cap);
      }
      if (exUrl) {
        const s = normalizeFigureScale(ex.scale);
        const h = Math.round((o.explanationFigureMaxH ?? 260) * s);
        const maxW = s < 1 ? `${Math.round(s * 100)}%` : '100%';
        const im = document.createElement('img');
        im.src = exUrl;
        im.alt = '解析图';
        im.style.cssText = `display:block;margin:0 auto;max-width:${maxW};max-height:${h}px;object-fit:contain;`;
        holder.append(im);
      } else holder.textContent = '（解析图无法从本机读取）';
      a.append(holder);
    }
    if (q.checks.length) {
      a.insertAdjacentHTML('beforeend', `<div style="margin-top:4px;color:#8a5a00;font-size:${Math.max(9, ansFs - 2)}px">${q.checks.map((c) => '⚠ ' + c.message.replace(/[<>&]/g, '')).join('<br/>')}</div>`);
    }
    el.append(a);
  }
  if (!o.withAnswer && o.answerLines && o.answerLines > 0) {
    const space = document.createElement('div');
    space.style.cssText = `height:${Math.min(60, o.answerLines) * (o.typo?.lineGap ?? 28)}px;`;
    el.append(space);
  }
  return el;
}

/** 挂载到文档外部的离屏容器（html2canvas 需要元素在文档中才能计算样式）。 */
export function offscreen(width: number): { root: HTMLDivElement; dispose: () => void } {
  const root = document.createElement('div');
  root.style.cssText = `position:fixed;left:-20000px;top:0;width:${width}px;background:#fff;`;
  document.body.append(root);
  return { root, dispose: () => root.remove() };
}

export async function fontsReady() {
  try {
    await document.fonts.ready;
  } catch {
    /* ignore */
  }
}

/** 等待容器内图片解码完成（题图），避免栅格化时图片尚未加载而导出空白。 */
export async function imagesReady(root: HTMLElement) {
  const imgs = Array.from(root.querySelectorAll('img'));
  await Promise.all(
    imgs.map((im) =>
      im.decode
        ? im.decode().catch(() => undefined)
        : im.complete
          ? undefined
          : new Promise<void>((r) => {
              im.onload = im.onerror = () => r();
            }),
    ),
  );
}
