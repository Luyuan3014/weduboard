// 右键菜单（纯逻辑，check:ux 验证）：菜单项构造器 + 键盘导航。界面见 ContextMenu.tsx，动作见 contextActions.ts。
// 原则：只提供在别处已经能做的操作；不可用的项灰显并说明原因（而不是消失），避免老师找不到。
import type { ViewEnv } from './display';

export type MenuEntry =
  | { kind: 'item'; id: string; label: string; icon?: string; shortcut?: string; disabled?: boolean; danger?: boolean; hint?: string }
  | { kind: 'sep' }
  | { kind: 'label'; text: string };

const item = (id: string, label: string, o: Partial<Omit<Extract<MenuEntry, { kind: 'item' }>, 'kind' | 'id' | 'label'>> = {}): MenuEntry => ({ kind: 'item', id, label, ...o });
const sep: MenuEntry = { kind: 'sep' };

/** 去掉首尾与连续的分隔线、后面没有项的分组标题。 */
export function tidy(entries: readonly MenuEntry[]): MenuEntry[] {
  const out: MenuEntry[] = [];
  for (const e of entries) {
    if (e.kind === 'sep') {
      if (!out.length || out[out.length - 1].kind === 'sep' || out[out.length - 1].kind === 'label') continue;
    }
    out.push(e);
  }
  while (out.length && (out[out.length - 1].kind === 'sep' || out[out.length - 1].kind === 'label')) out.pop();
  // 分组标题后面紧跟分隔线：去掉标题
  return out.filter((e, i) => !(e.kind === 'label' && (out[i + 1]?.kind !== 'item')));
}

const isActive = (e: MenuEntry | undefined) => !!e && e.kind === 'item' && !e.disabled;

/** 键盘移动：跳过分隔线、标题与禁用项，首尾循环；没有可用项返回 -1。 */
export function nextIndex(entries: readonly MenuEntry[], from: number, dir: 1 | -1): number {
  const n = entries.length;
  if (!n) return -1;
  for (let k = 1; k <= n; k++) {
    const i = (((from + dir * k) % n) + n) % n;
    if (isActive(entries[i])) return i;
  }
  return -1;
}

export function firstIndex(entries: readonly MenuEntry[]): number {
  return nextIndex(entries, -1, 1);
}
export function lastIndex(entries: readonly MenuEntry[]): number {
  return nextIndex(entries, 0, -1);
}

/** 按首字母/首字跳转（从当前项之后找，循环）。 */
export function typeAhead(entries: readonly MenuEntry[], from: number, ch: string): number {
  const c = ch.trim().toLowerCase();
  if (!c) return from;
  const n = entries.length;
  for (let k = 1; k <= n; k++) {
    const i = (from + k) % n;
    const e = entries[i];
    if (isActive(e) && e.kind === 'item' && e.label.toLowerCase().startsWith(c)) return i;
  }
  return from;
}

// ---------------- 白板 ----------------

export interface CardCtx {
  env: ViewEnv;
  reviewed: boolean;
  demo: boolean;
  tutorial: boolean;
  /** 有来源或是子题：可以换一道 */
  canRegen: boolean;
  regenBusy: boolean;
  aiOk: boolean;
  /** 在当前试卷中的题号（null = 未加入） */
  paperNo: number | null;
  examAllowed: boolean;
  hasChildren: boolean;
  collapsed: boolean;
  answerShown: boolean;
  /** 本题的知识点数（0 = 还没有，可「补全知识点」） */
  points?: number;
  /** 白板上多选的题卡数（含本题时 ≥ 2 → 「用选中的 N 道题出综合题」） */
  selCount?: number;
}

export function cardMenu(c: CardCtx): MenuEntry[] {
  const branchable = !c.demo && !c.tutorial;
  if (c.env === 'present') {
    return tidy([c.hasChildren ? item('toggle-collapse', c.collapsed ? '展开子题' : '收起子题') : sep]);
  }
  return tidy([
    item('edit', '编辑与审核…', { icon: 'edit', shortcut: '双击' }),
    item('toggle-review', c.reviewed ? '取消「已核对」' : '标为已核对', { icon: 'check', disabled: c.demo, hint: c.demo ? '演示题不可核对' : undefined }),
    c.env === 'desk' ? item('toggle-answer', c.answerShown ? '收起答案' : '展开答案', { icon: 'eye' }) : sep,
    sep,
    c.canRegen && branchable ? item('regen', '换一道', { icon: 'refresh', disabled: c.regenBusy || !c.aiOk, hint: !c.aiOk ? 'AI 不可用' : c.regenBusy ? '正在换题' : undefined }) : sep,
    branchable ? item('branch', '继续出题…', { icon: 'spark' }) : sep,
    branchable && (c.selCount ?? 0) >= 2
      ? item('synth-sel', `用选中的 ${c.selCount} 道题出综合题…`, { icon: 'spark', disabled: !c.aiOk, hint: !c.aiOk ? 'AI 不可用' : undefined })
      : branchable
        ? item('synth', '与其他题综合…', { icon: 'spark', hint: 'Ctrl/⌘ + 点击可多选题卡' })
        : sep,
    branchable && c.points ? item('kp-gen', '按本题知识点出题…', { icon: 'spark' }) : sep,
    branchable && c.points === 0 ? item('kp-fill', '补全知识点', { disabled: !c.aiOk, hint: !c.aiOk ? 'AI 不可用' : 'AI 推断本题考查的知识点，可再修改' }) : sep,
    c.hasChildren ? item('toggle-collapse', c.collapsed ? '展开子题' : '收起子题', { icon: 'tree' }) : sep,
    item('tree', '在题目树中查看', { icon: 'tree' }),
    item('tidy', '整理这棵题目树的布局', { icon: 'layout', hint: '父题在左、子题按层排成整齐的列；会移动这棵树里的题卡（可撤销整理）' }),
    sep,
    c.examAllowed ? (c.paperNo != null ? item('paper-open', `已在试卷 · 第 ${c.paperNo} 题`, { icon: 'paper' }) : item('paper-add', '加入试卷', { icon: 'paper', disabled: c.tutorial })) : sep,
    item('bank-save', '收入题库', { icon: 'bank', disabled: !branchable, hint: !branchable ? '演示或教程题不可收入题库' : '保存到服务器题库，后续可供 AI 参照出题或组卷' }),
    sep,
    item('delete', '删除题卡', { icon: 'trash', danger: true, shortcut: 'Del' }),
  ]);
}

export interface DraftCtx {
  env: ViewEnv;
  reviewed: boolean;
  busy: boolean;
  aiOk: boolean;
  tutorial: boolean;
  /** 本批草稿数 */
  total: number;
}

export function draftMenu(d: DraftCtx): MenuEntry[] {
  return tidy([
    item('keep', '保留为题卡', { icon: 'check', disabled: d.busy }),
    item('toggle-review', d.reviewed ? '取消「已核对」' : '标为已核对', { icon: 'check' }),
    d.env !== 'present' ? item('open', '在检查器中审核…', { icon: 'edit' }) : sep,
    item('regen', '换一道', { icon: 'refresh', disabled: d.busy || d.tutorial || !d.aiOk, hint: d.tutorial ? '演示中不支持' : !d.aiOk ? 'AI 不可用' : undefined }),
    sep,
    d.total > 1 ? item('keep-all', `全部保留（${d.total} 道）`) : sep,
    item('discard', '丢弃这道草稿', { icon: 'close', danger: true, disabled: d.busy }),
  ]);
}

export interface SelectionCtx {
  env: ViewEnv;
  count: number;
  aiAvailable: boolean;
  canPaste: boolean;
  readOnly: boolean;
  /** 选区恰好是一张图片（任意来源）时：可单独放大查看 */
  imageId?: string | null;
}

export function selectionMenu(s: SelectionCtx & { figureId?: string | null }): MenuEntry[] {
  const desk = s.env === 'desk';
  return tidy([
    { kind: 'label', text: `已选 ${s.count} 项` },
    s.imageId ? item('view-image', '放大查看细节…', { icon: 'zoom' }) : sep,
    item('generate', '用选区出题', { icon: 'spark', disabled: s.readOnly }),
    s.figureId ? item('edit-figure', '调整这张 AI 图…', { icon: 'image', disabled: s.readOnly }) : item('sketch', '手绘转图…', { icon: 'image', disabled: s.readOnly, hint: '把手绘草图整理成规范的图（保留标注与比例）' }),
    sep,
    item('copy', '复制', { shortcut: 'Ctrl+C' }),
    item('cut', '剪切', { shortcut: 'Ctrl+X', disabled: s.readOnly }),
    item('duplicate', '创建副本', { shortcut: 'Ctrl+D', disabled: s.readOnly }),
    s.canPaste ? item('paste', '粘贴', { shortcut: 'Ctrl+V', disabled: s.readOnly }) : sep,
    sep,
    item('front', '置于顶层', { shortcut: 'Ctrl+]', disabled: s.readOnly }),
    item('back', '置于底层', { shortcut: 'Ctrl+[', disabled: s.readOnly }),
    sep,
    desk ? item('png', '导出选区 PNG', { icon: 'image' }) : sep,
    sep,
    item('delete', '删除', { icon: 'trash', danger: true, shortcut: 'Del', disabled: s.readOnly }),
  ]);
}

export interface CanvasCtx {
  env: ViewEnv;
  canPaste: boolean;
  canUndo: boolean;
  canRedo: boolean;
  hasElements: boolean;
  examAllowed: boolean;
  readOnly: boolean;
  /** 板书上有题卡（可整理） */
  hasCards?: boolean;
  canUndoTidy?: boolean;
  /** 缺知识点的题卡数 */
  missingKp?: number;
  aiOk?: boolean;
}

export function canvasMenu(c: CanvasCtx): MenuEntry[] {
  const desk = c.env === 'desk';
  return tidy([
    item('paste', '粘贴', { shortcut: 'Ctrl+V', disabled: !c.canPaste || c.readOnly, hint: !c.canPaste ? '还没有复制内容' : undefined }),
    item('undo', '撤销', { icon: 'undo', shortcut: 'Ctrl+Z', disabled: !c.canUndo }),
    item('redo', '重做', { icon: 'redo', shortcut: 'Ctrl+Shift+Z', disabled: !c.canRedo }),
    sep,
    c.env !== 'present' ? item('compose', '按知识点出题…', { icon: 'spark', disabled: c.readOnly, hint: '不需要板书原题：选知识点直接出题' }) : sep,
    c.env !== 'present' && c.missingKp ? item('kp-fill-all', `补全知识点（${c.missingKp} 张题卡）`, { disabled: !c.aiOk || c.readOnly, hint: !c.aiOk ? 'AI 不可用' : undefined }) : sep,
    sep,
    item('select-all', '全选', { shortcut: 'Ctrl+A', disabled: !c.hasElements }),
    desk ? item('insert-image', '插入图片…', { icon: 'image', disabled: c.readOnly }) : sep,
    sep,
    item('zoom-reset', '缩放到 100%', { shortcut: 'Ctrl+0' }),
    sep,
    c.hasCards && c.env !== 'present' ? item('tidy-all', '整理全部题卡布局', { icon: 'layout' }) : sep,
    c.canUndoTidy && c.env !== 'present' ? item('undo-tidy', '撤销整理（恢复原来的位置）') : sep,
    sep,
    desk ? item('tree', '题目树', { icon: 'tree' }) : sep,
    desk && c.examAllowed ? item('exam', '组卷工作台', { icon: 'paper' }) : sep,
  ]);
}

/** 白板上多选了题卡（Ctrl/⌘/Shift + 点击）时的菜单。 */
export function multiCardMenu(m: { count: number; aiOk: boolean; examAllowed: boolean; env: ViewEnv }): MenuEntry[] {
  return tidy([
    { kind: 'label', text: `已选 ${m.count} 张题卡` },
    item('synth-sel', '生成综合题…', { icon: 'spark', disabled: !m.aiOk, hint: !m.aiOk ? 'AI 不可用' : '把这几道题的考点融合成一道新题' }),
    item('kp-sel', '按这些题的知识点出题…', { icon: 'spark' }),
    sep,
    m.examAllowed && m.env === 'desk' ? item('paper-sel', `加入试卷（${m.count} 道）`, { icon: 'paper' }) : sep,
    m.env === 'desk' ? item('bank-save', `收入题库（${m.count} 道）`, { icon: 'bank' }) : sep,
    sep,
    item('clear-sel', '取消多选', { icon: 'close', shortcut: 'Esc' }),
  ]);
}

/** 题卡上的知识点标签被点击。 */
export function kpChipMenu(k: { point: string; canGenerate: boolean; editable: boolean }): MenuEntry[] {
  return tidy([
    { kind: 'label', text: `知识点 · ${k.point}` },
    k.canGenerate ? item('kp-again', '按此知识点再出题…', { icon: 'spark' }) : sep,
    k.canGenerate ? item('kp-synth', '以此知识点与本题综合…', { icon: 'spark' }) : sep,
    k.canGenerate ? item('kp-filter', '在组卷工作台按此知识点筛选', { icon: 'paper' }) : sep,
    sep,
    k.editable ? item('kp-edit', '编辑知识点…', { icon: 'edit' }) : sep,
  ]);
}

// ---------------- 组卷工作台 ----------------

export interface OutlineCtx {
  reviewed: boolean;
  demo: boolean;
  canUp: boolean;
  canDown: boolean;
  /** 来源题卡在当前板书上 */
  cardHere: boolean;
  changed: boolean;
  editedInPaper: boolean;
}

/** 大纲题目与纸面上的题目共用（纸面另加「编辑卷头」由 previewMenu 处理）。 */
export function outlineMenu(o: OutlineCtx): MenuEntry[] {
  return tidy([
    item('open', '检查 / 编辑…', { icon: 'edit', shortcut: '双击' }),
    item('toggle-review', o.reviewed ? '取消「已核对」' : '标为已核对', { icon: 'check', disabled: o.demo, hint: o.demo ? '演示题不可核对' : undefined }),
    sep,
    item('up', '上移', { disabled: !o.canUp }),
    item('down', '下移', { disabled: !o.canDown }),
    item('to-first', '移到本节最前', { disabled: !o.canUp }),
    item('to-last', '移到本节最后', { disabled: !o.canDown }),
    sep,
    o.cardHere ? item('locate', '回到白板定位') : sep,
    o.cardHere && (o.changed || o.editedInPaper) ? item('refresh', '从白板更新此题', { icon: 'refresh' }) : sep,
    sep,
    item('remove', '从试卷移除', { icon: 'trash', danger: true }),
  ]);
}

export function previewMenu(ref: 'header' | OutlineCtx): MenuEntry[] {
  if (ref === 'header') return tidy([item('edit-header', '编辑卷头（标题、时长、填写栏、说明）…', { icon: 'edit' })]);
  return tidy([...outlineMenu(ref), sep, item('edit-header', '编辑卷头…')]);
}

export interface SourceCtx {
  /** 已在卷中的题号（null = 未加入） */
  paperNo: number | null;
  canAdd: boolean;
  /** 子孙中尚未加入的题数 */
  addableDescendants: number;
  currentBoard: boolean;
  hasChildren: boolean;
  collapsed: boolean;
}

export function sourceMenu(s: SourceCtx): MenuEntry[] {
  return tidy([
    s.paperNo != null ? item('focus', `在大纲中选中 · 第 ${s.paperNo} 题`, { icon: 'paper' }) : item('add', '加入试卷', { icon: 'plus', disabled: !s.canAdd }),
    s.hasChildren && s.addableDescendants > 0 ? item('add-branch', `连同 ${s.addableDescendants} 道子题一起加入`, { disabled: !s.canAdd && s.paperNo == null }) : sep,
    sep,
    s.hasChildren ? item('toggle-collapse', s.collapsed ? '展开子题' : '收起子题') : sep,
    s.currentBoard ? item('locate', '回到白板定位') : sep,
  ]);
}
