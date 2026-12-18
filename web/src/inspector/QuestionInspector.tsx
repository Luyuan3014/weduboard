// 统一的「题目检查器」：草稿 / 白板题卡 / 试卷题目三种上下文共用一套界面。
// 页签：内容 · 图 · 来源 · 版本 · 分支（按上下文取舍）。J/K 上一题/下一题，空格勾选核对，Ctrl/⌘+S 保存，E 编辑。
// 投屏时答案只在「按住查看」时出现。
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { store } from '../board/store';
import { useStore } from '../board/useStore';
import { QuestionEditor, Checks } from '../ai/QuestionEditor';
import type { Question } from '../ai/types';
import { MathText } from '../ui/MathText';
import { Icon } from '../ui/icons';
import { ui, type DrawerEntry, type InspectorTab } from '../ui/uiStore';
import { KnowledgeEditor } from './KnowledgeEditor';
import { fillKnowledge, setCardKnowledge } from '../ai/knowledgeOps';
import { normalizeKnowledgePoints } from '../ai/knowledge';
import { composeLabel } from '../ai/compose';
import { sourceKeyOf, sourceLetters } from '../cards/provenance';
import { answerMode, type ViewEnv } from '../ui/display';
import { usePeek } from '../ui/usePeek';
import { askChoice, askConfirm } from '../ui/ChoiceDialog';
import { ExplanationFigureView, ExplanationFiguresView, QuestionFigureView } from '../figures/QuestionFigureView';
import { FigureAttach } from '../figures/FigureAttach';
import { FigureSizeControl } from '../figures/FigureSizeControl';
import { explanationFiguresOf, figureState } from '../figures/model';
import { setCardQuestion } from '../cards/cardOps';
import { locateCard } from '../cards/locate';
import { ancestors, buildIndex, depthOf } from '../cards/tree';
import { BranchBuilder } from '../cards/BranchBuilder';
import { composeBranchParams, describeBranchSelection } from '../cards/branchPresets';
import { withTypeMix } from '../ai/typeMix';
import { branchBlockReason, defaultFigureConditions, genParamsOf } from '../cards/branch';
import { runRegenerate, useRegenBusy } from '../cards/regenBusy';
import { deleteCardInteractive } from '../cards/deleteCard';
import { DEFAULT_PARAMS } from '../ai/ParamsStep';
import { stepKey } from '../ai/drafts';
import { mixLabel, selectedTypes } from '../ai/typeMix';
import {
  discardOne,
  editDraft,
  genSession,
  keepDrafts,
  markAllDraftsReviewed,
  prefs,
  regenerateDraft,
  sessionBusy,
  setDraftReviewed,
  startBranch,
  useGenSession,
} from '../ai/genSession';
import { cardChanged, editItemQuestion, refreshItemFromCard, updateItem, usePaperState } from '../exam/paperStore';
import { FigurePositionSelect, AnswerLinesSelect, NumField } from '../exam/fields';
import { displayNumbers } from '../exam/outline';
import { addCardsToPaper } from '../exam/basketOps';
import { paperNumbers } from '../exam/basket';
import { SegGroup } from '../ui/Segmented';

type Notify = (m: string, k?: 'info' | 'error') => void;
type Entry = Extract<DrawerEntry, { kind: 'draft' } | { kind: 'card' } | { kind: 'item' }>;

interface Props {
  entry: Entry;
  env: ViewEnv;
  aiReady: { ok: boolean; reason?: string; detail?: string; kind?: 'config' | 'net' | 'auth'; imageModel?: string | null };
  notify: Notify;
  examAllowed: boolean;
}

function hm(t: number) {
  const d = new Date(t);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
const inField = (t: EventTarget | null) =>
  t instanceof HTMLElement && !!t.closest('input, textarea, select, [contenteditable="true"], [role="combobox"], [role="listbox"], .ui-menu, .ctx-menu');
const overlayOpen = () => !!document.querySelector('.ui-menu, .ctx-menu, .choice-backdrop');

export function QuestionInspector({ entry, env, aiReady, notify, examAllowed }: Props) {
  const session = useGenSession();
  const cards = useStore((s) => s.board.cards);
  const boardId = useStore((s) => s.board.id);
  const tutorialBoard = useStore((s) => !!s.board.tutorial);
  const paperState = usePaperState();
  const paper = paperState.paper;
  const regen = useRegenBusy();
  const [draft, setDraft] = useState<Question | null>(null);
  const [kpBusy, setKpBusy] = useState(false);
  const [localTab, setLocalTab] = useState<InspectorTab>('content');
  const tab: InspectorTab = entry.kind === 'card' ? (entry.tab ?? 'content') : localTab;
  const setTab = (t: InspectorTab) => (entry.kind === 'card' ? ui.replaceTop({ ...entry, tab: t }) : setLocalTab(t));
  const peek = usePeek();

  // ---- 解析数据源 ----
  const d = entry.kind === 'draft' ? session?.drafts.find((x) => x.key === entry.key) : undefined;
  const card = entry.kind === 'card' ? cards.find((c) => c.id === entry.id) : undefined;
  const item = entry.kind === 'item' ? paper?.items.find((x) => x.id === entry.id) : undefined;
  const q: Question | undefined = d?.question ?? card?.question ?? item?.question;
  const reviewed = d?.reviewed ?? card?.reviewed ?? item?.reviewed ?? false;
  const demo = !!(card?.demo || item?.demo);
  const idx = useMemo(() => buildIndex(cards), [cards]);
  const numbers = useMemo(() => new Map(cards.map((c, i) => [c.id, i + 1])), [cards]);
  const itemNos = useMemo(() => (paper ? displayNumbers(paper) : new Map<string, number>()), [paper]);

  // 换题、切换上下文时丢掉未保存的编辑
  const identity = entry.kind === 'draft' ? entry.key : entry.id;
  useEffect(() => {
    setDraft(null);
    if (entry.kind !== 'card') setLocalTab('content');
  }, [identity, entry.kind]);

  // 不存在了（题卡被删、草稿被保留/丢弃、题目被移出试卷）：关掉这一层
  useEffect(() => {
    if (!q) ui.dropWhere((e) => JSON.stringify(e) === JSON.stringify(entry));
  }, [q, entry]);

  const queue: string[] =
    entry.kind === 'draft' ? (session?.drafts.map((x) => x.key) ?? []) : entry.kind === 'card' ? cards.map((c) => c.id) : (paper?.items.map((x) => x.id) ?? []);
  const cur = identity;
  const pos = queue.indexOf(cur);
  const go = (dir: 1 | -1) => {
    const next = stepKey(queue, cur, dir);
    if (!next || next === cur) return;
    if (entry.kind === 'draft') {
      ui.replaceTop({ kind: 'draft', key: next });
      const nd = session?.drafts.find((x) => x.key === next);
      if (nd) panTo(nd.x, nd.y);
    } else if (entry.kind === 'card') {
      ui.replaceTop({ kind: 'card', id: next, tab: entry.tab });
      const c = store.getCard(next);
      if (c) locateCard(c);
    } else {
      ui.replaceTop({ kind: 'item', id: next });
      ui.setFocusItem(next);
    }
  };

  const dirty = !!draft && !!q && JSON.stringify(draft) !== JSON.stringify(q);
  const toggleReview = (v: boolean) => {
    if (demo) return;
    if (d) setDraftReviewed(d.key, v);
    else if (card) store.updateCard(card.id, { reviewed: v });
    else if (item) updateItem(item.id, (x) => ({ ...x, reviewed: v }));
  };
  const save = () => {
    if (!draft || !dirty) return;
    if (d) editDraft(d.key, draft);
    else if (card) setCardQuestion(card.id, { ...draft, figure: card.question.figure, explanationFigure: card.question.explanationFigure, explanationFigures: card.question.explanationFigures }, '编辑');
    else if (item) editItemQuestion(item.id, draft);
    setDraft(null);
    notify(item ? '已保存（只改本卷；本题回到待审核）' : '已保存');
  };

  // ---- 键盘 ----
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === 's') {
        e.preventDefault();
        save();
        return;
      }
      if (inField(e.target) || mod || e.altKey || overlayOpen()) return;
      const k = e.key;
      // 焦点在按钮上时空格交给按钮本身
      if (k === ' ' && e.target instanceof HTMLElement && e.target.closest('button, [role="button"], [role="menuitem"]')) return;
      if (k === 'j' || k === 'J' || k === 'ArrowDown') go(1);
      else if (k === 'k' || k === 'K' || k === 'ArrowUp') go(-1);
      else if (k === ' ') toggleReview(!reviewed);
      else if ((k === 'e' || k === 'E') && q && !draft) {
        setTab('content');
        setDraft(JSON.parse(JSON.stringify(q)) as Question);
      } else return;
      // 检查器打开时这些键归检查器（不切换画布工具、不触发空格平移）
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  });

  if (!q) return <div className="drawer-body muted">这道题已不在这里了。</div>;

  // ---- 头部 ----
  const no = d ? pos + 1 : card ? numbers.get(card.id) : item ? itemNos.get(item.id) : undefined;
  const kindLabel = d ? '草稿' : card ? '题卡' : '试卷第';
  const depth = card ? depthOf(idx, card.id) : 0;
  const tabs: { id: InspectorTab; label: string }[] = [
    { id: 'content', label: '内容' },
    { id: 'figure', label: '图' },
    { id: 'source', label: '来源' },
    ...(card ? ([{ id: 'versions', label: '版本' }, { id: 'branch', label: '分支' }] as const) : []),
  ];
  const mode = answerMode({ env, reviewed, demo, revealed: false, peeking: peek.peeking, deskOpen: true });
  const sourceLetter = card && !card.parentId && card.source ? sourceLetters(cards).get(sourceKeyOf(card.source.elementIds)) : undefined;
  const cm = card?.gen?.mode === 'compose' ? card.gen.compose : undefined;
  const bm = card?.gen?.mode === 'bank' ? card.gen.bank : undefined;
  const prov: { kind: string; label: string; title: string } | null = sourceLetter
    ? { kind: 'src', label: `原题 ${sourceLetter}`, title: `出自原题 ${sourceLetter}` }
    : cm
      ? { kind: cm.kind === 'synthesis' ? 'synth' : 'kp', label: cm.kind === 'synthesis' ? '综合' : '知识点', title: composeLabel(cm.kind, cm.points, cm.sources.length) }
      : bm
        ? {
            kind: bm.mode === 'synthesis' ? 'synth' : 'kp',
            label: `题库·${bm.mode === 'synthesis' ? '综合' : bm.mode === 'style' ? '仿写' : '变式'}`,
            title: `来自题库：${bm.labels.join('、')}`,
          }
        : null;
  const points = normalizeKnowledgePoints(q.knowledgePoints);
  const params = card?.gen?.params ?? card?.source?.params ?? (d && session ? session.params : undefined);
  const setPoints = (next: string[]) => {
    if (d) editDraft(d.key, { ...d.question, knowledgePoints: next });
    else if (card) setCardKnowledge(card.id, next);
    else if (item) updateItem(item.id, (x) => ({ ...x, question: { ...x.question, knowledgePoints: next } }));
  };
  const canCompose = env !== 'present' && !demo && !card?.tutorial && !tutorialBoard;

  return (
    <>
      <div className="insp-head">
        <div className="insp-title qcard-head">
          {d ? <span className="qh-pill is-draft">草稿 {no}</span> : <span className="qcard-no">{no}</span>}
          <span className="qh-type">{kindLabel === '试卷第' ? `试卷第 ${no} 题 · ` : ''}{q.type}</span>
          {prov && (
            <span className={`qh-pill is-${prov.kind}`} title={prov.title}>
              {prov.label}
            </span>
          )}
          <span className="qh-status">
            {card && paperNumbers(paper, boardId).get(card.id) != null && <span className="qh-pill is-paper">卷 {paperNumbers(paper, boardId).get(card.id)}</span>}
            {!reviewed ? <span className="qh-pill is-pending">待审核</span> : <span className="qh-pill is-ok">已核对</span>}
            {figureState(q) === 'missing' && <span className="qh-pill is-warn">待补图</span>}
            {q.checks.length > 0 && <span className="qh-pill is-warn">⚠ {q.checks.length}</span>}
            {demo && <span className="qh-pill is-demo">演示数据</span>}
            {item?.editedInPaper && <span className="qh-pill is-muted">卷内已改</span>}
          </span>
        </div>
        {card && depth > 0 && (
          <div className="insp-lineage muted small">
            ↳ 第 {depth} 层子题
            {card.parentId && numbers.get(card.parentId) ? ` · 来自题卡 ${[card.parentId, ...(card.alsoFrom ?? [])].map((id) => numbers.get(id)).filter(Boolean).join('、')}` : ''}
          </div>
        )}
        <div className="insp-nav">
          <button className="btn-ghost btn-sm" disabled={pos <= 0} onClick={() => go(-1)} title="上一题（K）">
            ◀ 上一题
          </button>
          <span className="muted small">
            {pos + 1} / {queue.length}
          </span>
          <button className="btn-ghost btn-sm" disabled={pos < 0 || pos >= queue.length - 1} onClick={() => go(1)} title="下一题（J）">
            下一题 ▶
          </button>
          <span className="spacer" />
          {d && session && session.drafts.some((x) => !x.reviewed) && (
            <button
              className="link-btn"
              onClick={async () => {
                const v = await askChoice({
                  title: '把这一批草稿全部标为「已核对」？',
                  message: '请确认你已经逐题核对过题干、答案与解析。模型自检只是警示，不能证明答案正确。',
                  options: [{ value: 'yes', label: '我已逐题核对，全部标记', kind: 'primary' }],
                });
                if (v === 'yes') markAllDraftsReviewed();
              }}
            >
              全部标为已核对
            </button>
          )}
        </div>
        <SegGroup base="insp-tabs" variant="underline" as="div" role="tablist">
          {tabs.map((t) => (
            <button key={t.id} role="tab" aria-selected={tab === t.id} className={tab === t.id ? 'is-on' : ''} onClick={() => setTab(t.id)}>
              {t.label}
            </button>
          ))}
        </SegGroup>
      </div>

      <div className="drawer-body tab-panel" key={tab}>
        {card?.demo && <div className="notice warn small">演示数据，非识别结果。</div>}
        {card?.tutorial && <div className="tutorial-banner small">教程题卡 · 预置题，非真实 AI 生成</div>}
        {item && <div className="notice info small">这是试卷里的快照：在这里改只作用于本卷，不改白板题卡。</div>}

        {tab === 'content' &&
          (draft ? (
            <>
              {env !== 'desk' && <div className="notice warn small">编辑时答案与解析会显示在大屏上。</div>}
              <QuestionEditor question={draft} onChange={setDraft} startEditing />
            </>
          ) : (
            <div className="q-view insp-view">
              <MathText className="q-stem" text={q.stem} />
              <QuestionFigureView q={q} maxH={220} clickToZoom />
              {q.options.length > 0 && (
                <ol className="q-options">
                  {q.options.map((o) => (
                    <li key={o.label}>
                      <span className="q-opt-label">{o.label}.</span>
                      <MathText as="span" text={o.text} />
                    </li>
                  ))}
                </ol>
              )}
              {mode === 'shown' ? (
                <div className={`insp-answer ${peek.peeking ? 'is-peek' : ''}`}>
                  <div className="q-answer">
                    <span className="q-k">答案</span>
                    <MathText as="span" text={q.answer} />
                  </div>
                  <div className="q-expl">
                    <span className="q-k">解析</span>
                    <MathText text={q.explanation} />
                    <ExplanationFiguresView q={q} maxH={180} clickToZoom />
                  </div>
                </div>
              ) : (
                <button className={`peek-btn is-wide ${peek.holding ? 'is-holding' : ''}`} {...peek.handlers}>
                  <Icon name="eye" size={16} /> 按住查看答案与解析（投屏中：松手即隐藏）
                </button>
              )}
              <Checks checks={q.checks} />
              <div className="insp-actions">
                <button className="btn-plain btn-sm" onClick={() => setDraft(JSON.parse(JSON.stringify(q)) as Question)} title="编辑（E）">
                  <Icon name="edit" size={14} /> 编辑本题
                </button>
                {card && canCompose && (
                  <button className="btn-ghost btn-sm" title="选几道题（或加知识点），融合成一道综合题" onClick={() => ui.openCompose({ cardIds: [card.id], synthesis: true })}>
                    <Icon name="spark" size={14} /> 与其他题综合…
                  </button>
                )}
              </div>
              <KnowledgeEditor
                points={points}
                onChange={setPoints}
                subject={params?.subject}
                grade={params?.grade}
                readOnly={demo}
                onInfer={card && canCompose ? () => void (async () => {
                  setKpBusy(true);
                  await fillKnowledge([card.id], notify);
                  setKpBusy(false);
                })() : undefined}
                inferBusy={kpBusy}
                inferDisabled={!aiReady.ok ? `AI 不可用${aiReady.reason ? `：${aiReady.reason}` : ''}` : points.length ? '已有知识点（删光后可重新补全）' : undefined}
                onGenerate={canCompose ? (pts) => ui.openCompose({ points: pts }) : undefined}
              />
              {item && (
                <div className="insp-sec">
                  <h4>卷面</h4>
                  <div className="insp-row">
                    <div className="insp-field">
                      <span>分值</span>
                      <NumField value={item.score} unit="分" ariaLabel="分值" notify={notify} onCommit={(v) => updateItem(item.id, (x) => ({ ...x, score: v }))} />
                    </div>
                    <div className="insp-field">
                      <span>学生版答题空白</span>
                      <AnswerLinesSelect value={item.answerLines} onChange={(n) => updateItem(item.id, (x) => ({ ...x, answerLines: n }))} />
                    </div>
                  </div>
                </div>
              )}
            </div>
          ))}

        {tab === 'figure' &&
          (card ? (
            <FigureAttach card={card} notify={notify} aiReady={tutorialBoard ? { ok: false, reason: '演示教程中不使用 AI' } : aiReady} blockedReason={dirty ? '题目文字有未保存的修改：请先保存或放弃，再挂图。' : undefined} />
          ) : (
            <div className="insp-sec">
              <QuestionFigureView q={q} maxH={260} clickToZoom />
              {item && q.figure?.image && (
                <div className="insp-row">
                  <span>题图位置</span>
                  <FigurePositionSelect value={item.figurePosition} onChange={(figurePosition) => updateItem(item.id, (x) => ({ ...x, figurePosition }))} />
                </div>
              )}
              {item && q.figure?.image && (
                <FigureSizeControl
                  value={q.figure.image.scale}
                  label="试卷题图尺寸"
                  onChange={(scale) =>
                    updateItem(item.id, (x) =>
                      x.question.figure?.image
                        ? {
                            ...x,
                            question: {
                              ...x.question,
                              figure: {
                                ...x.question.figure,
                                image: { ...x.question.figure.image, scale: scale === 1 ? undefined : scale },
                              },
                            },
                          }
                        : x,
                    )
                  }
                />
              )}
              {explanationFiguresOf(q).map((it) => (
                <div key={it.key} className="insp-expl-fig">
                  <h4>{it.label ? `${it.label}解析图（仅教师版）` : '解析图（仅教师版）'}</h4>
                  <ExplanationFigureView fig={it.figure} maxH={200} stemSpec={q.figure?.image?.ai?.spec} clickToZoom />
                  {item && (
                    <FigureSizeControl
                      value={it.figure.scale}
                      label="解析图尺寸"
                      onChange={(scale) =>
                        updateItem(item.id, (x) => {
                          const next = scale === 1 ? undefined : scale;
                          if (it.key === 'whole') {
                            if (!x.question.explanationFigure) return x;
                            return { ...x, question: { ...x.question, explanationFigure: { ...x.question.explanationFigure, scale: next } } };
                          }
                          if (!x.question.explanationFigures) return x;
                          return {
                            ...x,
                            question: {
                              ...x.question,
                              explanationFigures: x.question.explanationFigures.map((e) =>
                                e.key === it.key ? { ...e, figure: { ...e.figure, scale: next } } : e,
                              ),
                            },
                          };
                        })
                      }
                    />
                  )}
                </div>
              ))}
              <p className="muted small">
                {d
                  ? '草稿保留为题卡后才能挂图（AI 生图、从选区截取、白板插图、复用父题题图）。AI 不会自动配图，也不会自动沿用原题图。'
                  : '调整尺寸后会实时反映在右侧纸面与导出 PDF 中。若要换图，可在白板题卡挂图后「从白板更新此题」。'}
              </p>
            </div>
          ))}

        {tab === 'source' && <SourceTab entry={entry} notify={notify} />}

        {tab === 'versions' && card && (
          <div className="insp-sec">
            <ul className="versions">
              {[...card.versions].reverse().map((v, i) => (
                <li key={v.at + ':' + i}>
                  <span>
                    {hm(v.at)} · {v.reason}
                  </span>
                  {i === 0 ? (
                    <span className="muted small">当前</span>
                  ) : (
                    <button className="link-btn" onClick={() => setCardQuestion(card.id, v.question, '回退', false)}>
                      回退到此版
                    </button>
                  )}
                </li>
              ))}
            </ul>
            <p className="muted small">回退或换一道后题卡会回到「待审核」。</p>
          </div>
        )}

        {tab === 'branch' && card && <BranchTab cardId={card.id} aiReady={aiReady} notify={notify} />}
      </div>

      <footer className="drawer-foot">
        <label className="review-check" title="空格">
          <input type="checkbox" checked={reviewed} disabled={demo || dirty} onChange={(e) => toggleReview(e.target.checked)} />
          我已核对答案{demo ? '（演示题不可核对）' : ''}
        </label>
        <span className="spacer" />
        {draft ? (
          <>
            <button className="btn-ghost btn-sm" onClick={() => setDraft(null)}>
              放弃
            </button>
            <button className="btn-primary btn-sm" disabled={!dirty} onClick={save} title="Ctrl/⌘ + S">
              保存
            </button>
          </>
        ) : d ? (
          <>
            <button className="btn-ghost btn-sm" disabled={d.busy || !!session?.tutorial || !aiReady.ok} onClick={() => void regenerateDraft(d.key)}>
              {d.busy ? <span className="spinner" /> : <Icon name="refresh" size={14} />} 换一道
            </button>
            <button
              className="btn-ghost btn-sm"
              disabled={d.busy}
              onClick={() => {
                const next = stepKey(queue, d.key, 1);
                discardOne(d.key);
                if (next && next !== d.key) ui.replaceTop({ kind: 'draft', key: next });
              }}
            >
              丢弃
            </button>
            <button
              className="btn-primary btn-sm"
              disabled={d.busy}
              onClick={() => {
                const next = stepKey(queue, d.key, 1);
                void keepDrafts([d.key]).then(() => {
                  if (next && next !== d.key && genSessionHas(next)) ui.replaceTop({ kind: 'draft', key: next });
                });
              }}
            >
              <Icon name="check" size={14} /> 保留
            </button>
          </>
        ) : card ? (
          <>
            {!card.demo && !card.tutorial && (card.source || card.gen?.mode === 'branch') && (
              <button className="btn-ghost btn-sm" disabled={regen.has(card.id) || !aiReady.ok} onClick={() => void runRegenerate(card.id, aiReady, notify)}>
                {regen.has(card.id) ? <span className="spinner" /> : <Icon name="refresh" size={14} />} 换一道
              </button>
            )}
            {examAllowed && !tutorialBoard && paperNumbers(paper, boardId).get(card.id) == null && (
              <button className="btn-ghost btn-sm" onClick={() => void addCardsToPaper([card], notify)}>
                <Icon name="paper" size={14} /> 加入试卷
              </button>
            )}
            <button className="icon-btn" title="删除题卡" onClick={() => void deleteCardInteractive(card.id)}>
              <Icon name="trash" size={15} />
            </button>
          </>
        ) : null}
      </footer>
    </>
  );
}

function genSessionHas(key: string) {
  return !!genSession.get()?.drafts.some((x) => x.key === key);
}

function panTo(x: number, y: number) {
  const vp = store.board.viewport;
  const sx = (x - vp.x) * vp.zoom;
  const sy = (y - vp.y) * vp.zoom;
  const w = window.innerWidth - 460;
  if (sx > 40 && sx < w - 200 && sy > 60 && sy < window.innerHeight - 160) return;
  store.setViewport({ ...vp, x: x - (w / 2 - 190) / vp.zoom, y: y - 120 / vp.zoom });
}

function SourceTab({ entry, notify }: { entry: Entry; notify: Notify }) {
  const session = useGenSession();
  const cards = useStore((s) => s.board.cards);
  const board = useStore((s) => s.board);
  const paper = usePaperState().paper;
  if (entry.kind === 'draft') {
    const conf = session?.confirm;
    return (
      <div className="insp-sec">
        <p className="muted small">{session?.origin.kind === 'branch' ? '基于另一道题继续出题（子题草稿）' : session?.origin.kind === 'compose' ? (session.origin.req.kind === 'synthesis' ? '综合题草稿' : '按知识点出题') : session?.origin.kind === 'bank' ? '来自题库出题草稿' : '由板书选区生成'} · {session ? mixLabel(session.params) : ''} · {session?.params.difficulty}</p>
        {session?.extra.trim() && <p className="small">额外要求：{session.extra}</p>}
        {conf && !conf.manual && (
          <>
            <h4>已确认的识别结果</h4>
            {conf.regions.map((r) => (
              <div key={r.id} className="insp-region">
                <span className="region-id">{r.id}</span> <MathText as="span" text={r.content} />
                {r.choice && <span className="muted small">（老师确认：{r.choice}）</span>}
              </div>
            ))}
          </>
        )}
        {conf?.manual && <p className="small">手动描述：{conf.regions[0]?.content}</p>}
        <button className="link-btn" onClick={() => ui.open({ kind: 'session' }, true)}>
          打开出题详情 ▸
        </button>
      </div>
    );
  }
  if (entry.kind === 'card') {
    const card = cards.find((c) => c.id === entry.id);
    if (!card) return null;
    const p = card.gen?.params ?? card.source?.params;
    const conf = card.source?.confirmed;
    return (
      <div className="insp-sec">
        <p className="muted small">
          {card.gen?.mode === 'branch' ? '基于另一道题继续出题生成（子题）' : card.source ? '由板书选区生成' : card.demo ? '演示数据' : '无来源信息'}
          {p ? ` · ${selectedTypes(p).join('/')} · ${p.difficulty}` : ''}
        </p>
        <p className="muted small">额外要求：{p?.extra?.trim() || '（无）'}</p>
        {conf && (
          <>
            <h4>当时确认的识别结果</h4>
            {conf.regions.map((r) => (
              <div key={r.id} className="insp-region">
                <span className="region-id">{r.id}</span> <MathText as="span" text={r.content} />
              </div>
            ))}
            {conf.adoptedAssumptions.length > 0 && <p className="small">采纳的属性：{conf.adoptedAssumptions.join('；')}</p>}
            {conf.rejectedAssumptions.length > 0 && <p className="muted small">未采纳（不作为题设）：{conf.rejectedAssumptions.join('；')}</p>}
          </>
        )}
        {card.gen?.from && (
          <details>
            <summary className="small">生成时的源题快照（父题之后的修改不影响本题）</summary>
            <MathText className="small" text={card.gen.from.question.stem} />
            {card.gen.from.figureConditions && <p className="muted small">图形条件：{card.gen.from.figureConditions}</p>}
          </details>
        )}
        <p className="muted small">「换一道」沿用这些条件把本题换成另一道（不新增子题）；「继续出题」会在本题下新增子题。</p>
        <button className="link-btn" onClick={() => locateCard(card)}>
          在白板上定位
        </button>
      </div>
    );
  }
  const it = paper?.items.find((x) => x.id === entry.id);
  if (!it) return null;
  const onThisBoard = board.id === it.source.boardId;
  const card = onThisBoard ? cards.find((c) => c.id === it.source.cardId) : undefined;
  const changed = card ? cardChanged(it, card) : false;
  return (
    <div className="insp-sec">
      <p className="small">
        来源：板书「{it.source.boardTitle || '未命名板书'}」· 题卡第 {it.source.cardVersion} 版 · {it.source.reviewed ? '当时已核对' : '当时待审核'} · 取自 {hm(it.source.takenAt)}
        {it.revision > 0 && ` · 卷内修改 ${it.revision} 次`}
      </p>
      {!onThisBoard ? (
        <p className="muted small">来源题卡在另一块板书上；切换到该板书后可「从白板更新此题」。</p>
      ) : !card ? (
        <p className="muted small">来源题卡已从白板删除，试卷保留快照。</p>
      ) : (
        <>
          <p className={changed ? 'warn-text small' : 'muted small'}>{changed ? '白板上的题卡已改动，试卷仍是加入时的内容。' : `与白板题卡一致${it.editedInPaper ? '（卷内修改除外）' : ''}。`}</p>
          <div className="actions">
            <button
              className="btn-plain btn-sm"
              onClick={() => {
                ui.setExamOpen(false);
                locateCard(card);
              }}
            >
              回到白板定位
            </button>
            {(changed || it.editedInPaper) && (
              <button
                className="btn-plain btn-sm"
                onClick={async () => {
                  if (
                    it.editedInPaper &&
                    !(await askConfirm({
                      title: '从白板覆盖此题',
                      message: '本题在试卷中改过。用白板题卡的当前内容覆盖会丢弃这些修改，继续吗？',
                      confirmLabel: '继续覆盖',
                    }))
                  ) {
                    return;
                  }
                  refreshItemFromCard(it.id, card, store.board);
                  notify(`已从白板更新${card.reviewed && !card.demo ? '' : '（待审核）'}`);
                }}
              >
                从白板更新此题
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
}

function BranchTab({ cardId, aiReady, notify }: { cardId: string; aiReady: { ok: boolean; reason?: string }; notify: Notify }) {
  const cards = useStore((s) => s.board.cards);
  const tutorialBoard = useStore((s) => !!s.board.tutorial);
  const idx = useMemo(() => buildIndex(cards), [cards]);
  const numbers = useMemo(() => new Map(cards.map((c, i) => [c.id, i + 1])), [cards]);
  const card = idx.byId.get(cardId);
  if (!card) return null;
  const img = card.question.figure?.image;
  const base = {
    ...DEFAULT_PARAMS,
    ...(genParamsOf(card) ?? prefs.params()),
    type: card.question.type,
    types: [card.question.type],
    typeMix: undefined,
    extra: undefined,
  };
  const chain = ancestors(idx, card.id).reverse();
  const kids = (idx.children.get(card.id) ?? []).map((id) => idx.byId.get(id)!);
  const block = branchBlockReason(card, tutorialBoard);
  const busy = sessionBusy();
  const open = (id: string) => {
    ui.replaceTop({ kind: 'card', id, tab: 'branch' });
    const c = idx.byId.get(id);
    if (c) locateCard(c);
  };
  const row = (c: typeof card, label?: ReactNode) => (
    <button key={c.id} className="tree-row" onClick={() => open(c.id)}>
      <span className="qcard-no">{numbers.get(c.id)}</span>
      <span className="tree-stem">{label ?? c.question.stem.replace(/\s+/g, ' ').slice(0, 60)}</span>
      {!c.reviewed && <span className="badge pending">待审核</span>}
    </button>
  );
  return (
    <div className="insp-sec">
      {chain.length > 0 && (
        <>
          <h4>祖先</h4>
          <div className="tree-list">{chain.map((a) => row(a))}</div>
        </>
      )}
      <h4>子题 {kids.length} 道</h4>
      {kids.length ? <div className="tree-list">{kids.map((k) => row(k))}</div> : <p className="muted small">还没有子题。</p>}
      <h4>继续出题</h4>
      {block ? (
        <p className="muted small">{block}</p>
      ) : (
        <BranchBuilder
          key={card.id}
          baseParams={base}
          disabled={!aiReady.ok || busy}
          hasImage={!!img}
          onGenerate={(sel, count, _types, sendFigure, typeMix) => {
            const params = withTypeMix(composeBranchParams(base, sel, count), typeMix, 5);
            const label = describeBranchSelection(sel);
            if (
              startBranch(card.id, {
                params,
                extra: params.extra ?? '',
                figCond: defaultFigureConditions(card, idx),
                sendFigure: sendFigure && !!img,
              })
            ) {
              notify(`正在生成「${label}」子题草稿…`);
            }
          }}
          onCustom={() => ui.open({ kind: 'branch', cardId: card.id }, true)}
        />
      )}
      <button className="link-btn" onClick={() => ui.open({ kind: 'tree', focus: card.id }, true)}>
        在题目树中查看全部 ▸
      </button>
    </div>
  );
}
