// 多小问题干拆分：只识别行首/句读后的（1）(1) ① 这类小问编号，避免误拆公式或普通括号。
export interface QuestionPart {
  key: string;
  label: string;
  text: string;
}

const PART_RE = /(?:^|[\n\r；;。])\s*(?:[（(]\s*(\d+)\s*[)）]|([①②③④⑤⑥⑦⑧⑨⑩]))\s*/g;
const CIRCLED = '①②③④⑤⑥⑦⑧⑨⑩';

export function splitQuestionParts(stem: string): QuestionPart[] {
  const marks: { key: string; label: string; start: number; end: number }[] = [];
  for (const m of stem.matchAll(PART_RE)) {
    const circled = m[2];
    const key = m[1] ?? String(CIRCLED.indexOf(circled!) + 1);
    if (marks.some((x) => x.key === key)) continue;
    const label = m[1] ? `第（${m[1]}）问` : `第${circled}问`;
    marks.push({ key, label, start: m.index!, end: m.index! + m[0].length });
  }
  if (marks.length < 2) return [];
  const parts: QuestionPart[] = [];
  for (let i = 0; i < marks.length; i++) {
    const m = marks[i];
    const end = i + 1 < marks.length ? marks[i + 1].start : stem.length;
    const text = stem.slice(m.end, end).trim();
    if (text) parts.push({ key: m.key, label: m.label, text });
  }
  return parts.length >= 2 ? parts : [];
}

/** 从答案/解析中取出对应小问的片段；拆不出来时返回 undefined（调用方保留原文）。 */
export function partText(text: string, key: string): string | undefined {
  return splitQuestionParts(text).find((p) => p.key === key)?.text;
}
