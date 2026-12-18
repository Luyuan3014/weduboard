// 白板页的右键菜单：题卡、草稿、选区（笔迹/图片/文字）、空白画布。
// 菜单项由 menuItems.ts 的纯函数构造，这里只负责把菜单项 id 映射到已有的操作。
// App 每次渲染把外部依赖登记进来（通知、AI 可用性、打开检查器等），题卡 / 草稿组件不必层层传参。
import { store } from '../board/store';
import { screenToWorld, zoomAt } from '../board/camera';
import { elementsBBox } from '../board/geometry';
import { arrangeSelection, copySelection, cutSelection, duplicateSelection, hasClip, pasteClip, selectAll } from '../board/boardActions';
import { deleteCardInteractive } from '../cards/deleteCard';
import { runRegenerate, regenBusy } from '../cards/regenBusy';
import { toggleCollapsed } from '../cards/collapse';
import { canUndoTidy, tidyAll, tidyTreeOf, undoTidy } from '../cards/arrange';
import { buildIndex } from '../cards/tree';
import { addCardsToPaper } from '../exam/basketOps';
import { saveCardsToBank, saveCardToBank } from '../bank/bankOps';
import { paperStore } from '../exam/paperStore';
import { paperNumbers } from '../exam/basket';
import { discardOne, genSession, keepDrafts, regenerateDraft, setDraftReviewed } from '../ai/genSession';
import { openBoardImageViewer } from '../figures/FigureViewer';
import type { ImageEl } from '../board/types';
import { ui } from './uiStore';
import { canvasMenu, cardMenu, draftMenu, kpChipMenu, multiCardMenu, selectionMenu } from './menuItems';
import { fillKnowledge, missingKnowledgeCount } from '../ai/knowledgeOps';
import { normalizeKnowledgePoints } from '../ai/knowledge';
import { openContextMenu } from './ContextMenu';
import type { ViewEnv } from './display';

type Notify = (m: string, k?: 'info' | 'error') => void;

export interface BoardMenuDeps {
  env: ViewEnv;
  aiReady: { ok: boolean; reason?: string };
  notify: Notify;
  examAllowed: boolean;
  readOnly: boolean;
  onEdit: (id: string) => void;
  onTree: (id: string | null) => void;
  onInsertImage: () => void;
  onExportSelectionPng: () => void;
  /** 让出题条对当前选区打开（右键「用选区出题」） */
  onGenerateFromSelection: () => void;
  onOpenExam: () => void;
}

let deps: BoardMenuDeps | null = null;
export function setBoardMenuDeps(d: BoardMenuDeps) {
  deps = d;
}

/** 选区恰好是一张 AI 图（原题配图 / 手绘转图）时返回它的 id。 */
function singleFigureId(): string | null {
  if (store.selection.size !== 1) return null;
  const [id] = store.selection;
  const el = store.getElement(id) as { kind: string; figure?: unknown } | undefined;
  return el?.kind === 'image' && el.figure ? id : null;
}

/** 选区恰好是一张图片（任意来源）时返回它的 id。 */
function singleImageId(): string | null {
  if (store.selection.size !== 1) return null;
  const [id] = store.selection;
  const el = store.getElement(id);
  return el?.kind === 'image' ? id : null;
}

export function openCardMenu(cardId: string, x: number, y: number, local: { answerShown: boolean; toggleAnswer: () => void }, keyboard = false) {
  const d = deps;
  const c = store.getCard(cardId);
  if (!d || !c) return;
  const sel = ui.get().cardSel.filter((id) => store.getCard(id));
  if (sel.length >= 2 && sel.includes(cardId)) return openMultiCardMenu(sel, x, y, keyboard);
  const idx = buildIndex(store.board.cards);
  const points = normalizeKnowledgePoints(c.question.knowledgePoints);
  const paper = paperStore.get().paper;
  const entries = cardMenu({
    env: d.env,
    reviewed: c.reviewed,
    demo: c.demo,
    tutorial: !!c.tutorial,
    canRegen: !!(c.source || c.gen?.mode === 'branch' || c.gen?.compose?.request || c.gen?.bank),
    regenBusy: regenBusy.get().has(c.id),
    aiOk: d.aiReady.ok && !store.board.tutorial,
    paperNo: paperNumbers(paper, store.board.id).get(c.id) ?? null,
    examAllowed: d.examAllowed,
    hasChildren: (idx.children.get(c.id)?.length ?? 0) > 0,
    collapsed: !!c.collapsed,
    answerShown: local.answerShown,
    points: points.length,
    selCount: sel.includes(cardId) ? sel.length : 0,
  });
  openContextMenu({
    x,
    y,
    entries,
    keyboard,
    label: '题卡操作',
    onSelect: (id) => {
      switch (id) {
        case 'edit':
          return d.onEdit(c.id);
        case 'toggle-review':
          return store.updateCard(c.id, { reviewed: !c.reviewed });
        case 'toggle-answer':
          return local.toggleAnswer();
        case 'regen':
          return void runRegenerate(c.id, d.aiReady, d.notify);
        case 'branch':
          return ui.setBranchPop(c.id);
        case 'synth':
          return ui.openCompose({ cardIds: [c.id], synthesis: true });
        case 'synth-sel':
          return ui.openCompose({ cardIds: sel, synthesis: true });
        case 'kp-gen':
          return ui.openCompose({ points });
        case 'kp-fill':
          return void fillKnowledge([c.id], d.notify);
        case 'toggle-collapse':
          return toggleCollapsed(c.id);
        case 'tree':
          return d.onTree(c.id);
        case 'tidy': {
          const n = tidyTreeOf(c.id);
          return d.notify(n ? `已整理 ${n} 张题卡（右键空白处可「撤销整理」）` : '这棵题目树已经很整齐了');
        }
        case 'paper-add':
          return void addCardsToPaper([c], d.notify);
        case 'bank-save':
          return void saveCardToBank(c, store.board, d.notify).catch((e) => d.notify(`收入题库失败：${e instanceof Error ? e.message : String(e)}`, 'error'));
        case 'paper-open': {
          const no = paperNumbers(paperStore.get().paper, store.board.id).get(c.id);
          ui.setFocusItem(no != null ? (paperStore.get().paper?.items[no - 1]?.id ?? null) : null);
          return d.onOpenExam();
        }
        case 'delete':
          return void deleteCardInteractive(c.id);
      }
    },
  });
}

/** 多选题卡的菜单（右键其中任意一张）。 */
export function openMultiCardMenu(ids: string[], x: number, y: number, keyboard = false) {
  const d = deps;
  if (!d) return;
  const cards = ids.map((id) => store.getCard(id)!).filter(Boolean);
  openContextMenu({
    x,
    y,
    keyboard,
    label: '多选题卡操作',
    entries: multiCardMenu({ count: cards.length, aiOk: d.aiReady.ok && !store.board.tutorial, examAllowed: d.examAllowed, env: d.env }),
    onSelect: (id) => {
      switch (id) {
        case 'synth-sel':
          return ui.openCompose({ cardIds: cards.map((c) => c.id), synthesis: true });
        case 'kp-sel':
          return ui.openCompose({ points: normalizeKnowledgePoints(cards.flatMap((c) => normalizeKnowledgePoints(c.question.knowledgePoints)), 8) });
        case 'paper-sel':
          return void addCardsToPaper(cards, d.notify);
        case 'bank-save':
          return void saveCardsToBank(cards, store.board, d.notify).catch((e) => d.notify(`收入题库失败：${e instanceof Error ? e.message : String(e)}`, 'error'));
        case 'clear-sel':
          return ui.setCardSel([]);
      }
    },
  });
}

/** 题卡上的知识点标签：按此知识点再出题 / 与本题综合 / 筛选 / 编辑。 */
export function openKpChipMenu(cardId: string, point: string, x: number, y: number, keyboard = false) {
  const d = deps;
  const c = store.getCard(cardId);
  if (!d || !c) return;
  const canGenerate = d.env !== 'present' && !c.demo && !c.tutorial && !store.board.tutorial;
  openContextMenu({
    x,
    y,
    keyboard,
    label: `知识点 ${point}`,
    entries: kpChipMenu({ point, canGenerate, editable: d.env !== 'present' }),
    onSelect: (id) => {
      switch (id) {
        case 'kp-again':
          return ui.openCompose({ points: [point] });
        case 'kp-synth':
          return ui.openCompose({ points: [point], cardIds: [cardId], synthesis: true });
        case 'kp-filter':
          ui.setExamKp(point);
          return d.onOpenExam();
        case 'kp-edit':
          return d.onEdit(cardId);
      }
    },
  });
}

export function openDraftMenu(key: string, x: number, y: number) {
  const d = deps;
  const s = genSession.get();
  const dr = s?.drafts.find((x) => x.key === key);
  if (!d || !s || !dr) return;
  openContextMenu({
    x,
    y,
    label: '草稿操作',
    entries: draftMenu({ env: d.env, reviewed: dr.reviewed, busy: dr.busy, aiOk: !!s.tutorial || d.aiReady.ok, tutorial: !!s.tutorial, total: s.drafts.length }),
    onSelect: (id) => {
      switch (id) {
        case 'keep':
          return void keepDrafts([key]);
        case 'toggle-review':
          return setDraftReviewed(key, !dr.reviewed);
        case 'open':
          return ui.open({ kind: 'draft', key });
        case 'regen':
          return void regenerateDraft(key);
        case 'keep-all':
          return void keepDrafts();
        case 'discard':
          return discardOne(key);
      }
    },
  });
}

/** 画布右键：点在元素上（或选区内）→ 选区菜单（必要时先选中该元素）；空白处 → 画布菜单。 */
export function openCanvasMenu(x: number, y: number, hitId: string | null, canvasRect: DOMRect, keyboard = false) {
  const d = deps;
  if (!d) return;
  const world = screenToWorld(store.board.viewport, { x: x - canvasRect.left, y: y - canvasRect.top });
  let sel = store.selection;
  if (hitId && !sel.has(hitId)) {
    store.setSelection([hitId]);
    sel = store.selection;
  }
  const inSel = (() => {
    if (!sel.size) return false;
    if (hitId) return true;
    const b = elementsBBox(store.getElements(sel));
    return world.x >= b.minX && world.x <= b.maxX && world.y >= b.minY && world.y <= b.maxY;
  })();
  if (inSel) {
    openContextMenu({
      x,
      y,
      keyboard,
      label: '选区操作',
      entries: selectionMenu({ figureId: singleFigureId(), imageId: singleImageId(), env: d.env, count: sel.size, aiAvailable: d.aiReady.ok, canPaste: hasClip(), readOnly: d.readOnly }),
      onSelect: (id) => {
        switch (id) {
          case 'view-image': {
            const iid = singleImageId();
            const el = iid ? (store.getElement(iid) as ImageEl | undefined) : undefined;
            if (el?.kind === 'image') openBoardImageViewer(el);
            return;
          }
          case 'generate':
            return d.onGenerateFromSelection();
          case 'copy':
            return void (copySelection() && d.notify(`已复制 ${sel.size} 项`));
          case 'cut':
            return void cutSelection();
          case 'duplicate':
            return void duplicateSelection();
          case 'paste':
            return void pasteClip(world);
          case 'front':
            return void arrangeSelection('front');
          case 'back':
            return void arrangeSelection('back');
          case 'sketch':
            return ui.openStudio({ mode: 'sketch', sketchIds: [...store.selection] });
          case 'edit-figure': {
            const fid = singleFigureId();
            if (!fid) return;
            const f = (store.getElement(fid) as { figure?: { origin: string; sourceIds?: string[] } } | undefined)?.figure;
            return ui.openStudio(f?.origin === 'ai-source' && f.sourceIds ? { mode: 'source', sourceIds: f.sourceIds, existingId: fid } : { mode: 'sketch', sketchIds: [fid], existingId: fid });
          }
          case 'png':
            return d.onExportSelectionPng();
          case 'delete':
            return store.commitRemove(store.selection);
        }
      },
    });
    return;
  }
  if (sel.size) store.setSelection([]);
  openContextMenu({
    x,
    y,
    keyboard,
    label: '画布操作',
    entries: canvasMenu({ env: d.env, canPaste: hasClip(), canUndo: store.canUndo(), canRedo: store.canRedo(), hasElements: store.board.elements.length > 0, examAllowed: d.examAllowed, readOnly: d.readOnly, hasCards: store.board.cards.length > 0, canUndoTidy: canUndoTidy(), missingKp: missingKnowledgeCount(), aiOk: d.aiReady.ok && !store.board.tutorial }),
    onSelect: (id) => {
      switch (id) {
        case 'paste':
          return void pasteClip(world);
        case 'undo':
          return store.undo();
        case 'redo':
          return store.redo();
        case 'select-all':
          return void selectAll();
        case 'insert-image':
          return d.onInsertImage();
        case 'zoom-reset': {
          const vp = store.board.viewport;
          return store.setViewport(zoomAt(vp, { x: x - canvasRect.left, y: y - canvasRect.top }, 1));
        }
        case 'tree':
          return d.onTree(null);
        case 'compose':
          return ui.openCompose({});
        case 'kp-fill-all':
          return void fillKnowledge(null, d.notify);
        case 'tidy-all': {
          const n = tidyAll();
          return d.notify(n ? `已整理 ${n} 张题卡：每段原题一组，子题按层排列（右键空白处可「撤销整理」）` : '题卡已经很整齐了');
        }
        case 'undo-tidy':
          return void (undoTidy() && d.notify('已恢复整理前的位置'));
        case 'exam':
          return d.onOpenExam();
      }
    },
  });
}
