// 题卡「题图 / 解析图」管理：挂图（来源选区裁剪、白板选中内容、白板插图、父题题图）、预览、复用确认、移除、待补图标记。
// 截图/插图/复用全程只在本机处理，不会把任何图片发送给 AI。
// 「AI 生图」发送题目文字和可选的手绘草图或父图，老师核对后才挂上（见 ai/AiFigurePanel）。
import { useState } from 'react';
import { store } from '../board/store';
import { ui } from '../ui/uiStore';
import { useStore } from '../board/useStore';
import type { ImageEl } from '../board/types';
import type { FigureRef, Question } from '../ai/types';
import type { QuestionCard } from '../cards/types';
import { setCardQuestion } from '../cards/cardOps';
import { buildIndex, rootOf } from '../cards/tree';
import { buildSnapshot } from '../ai/snapshot';
import { ensureAssets, getImageSource } from '../images/assets';
import { FigureCropper, type Crop } from './FigureCropper';
import { FigureImage } from './FigureImage';
import { FigureSizeControl } from './FigureSizeControl';
import { createFigureAsset, reuseFigureRef } from './figureAssets';
import { AiFigurePanel } from './ai/AiFigurePanel';
import { recheckIssues } from './ai/aiFigure';
import { splitQuestionParts, type QuestionPart } from './ai/dsl';
import { decideReuse, figureNoteText, figureState, needsReuseCheck, REUSE_OPTIONS, type ReuseLevel } from './model';

type Target = 'stem' | 'explanation';

type Pending =
  | { kind: 'canvas'; canvas: HTMLCanvasElement; crop: Crop; origin: FigureRef['origin']; originRef?: string }
  | { kind: 'parent'; ref: FigureRef; parentId: string };

type Mode =
  | null
  | { step: 'pick-image'; target: Target }
  | { step: 'crop'; target: Target; origin: FigureRef['origin']; originRef?: string; source: HTMLCanvasElement; requireCrop: boolean; title: string; hint: string }
  | { step: 'reuse'; target: Target; pending: Pending }
  | { step: 'ai'; target: Target; part?: QuestionPart };

interface Props {
  card: QuestionCard;
  /** 非空时禁止挂图（例如题目文字有未保存的修改） */
  blockedReason?: string;
  notify: (m: string, k?: 'info' | 'error') => void;
  /** AI 是否可用（AI 生图用）；缺省视为不可用 */
  aiReady?: { ok: boolean; reason?: string; detail?: string; kind?: 'config' | 'net' | 'auth'; imageModel?: string | null };
}

/** 本题的「原题选区」：自身来源，或扩展树根题的来源。 */
export function originSelectionIds(card: QuestionCard, cards: readonly QuestionCard[]): string[] {
  if (card.source?.elementIds.length) return card.source.elementIds;
  const root = rootOf(buildIndex(cards), card.id);
  return root?.source?.elementIds ?? [];
}

/** 父题题图：父题当前题图优先；父题已删除/已换图时退回生成当时的快照。 */
export function parentFigureOf(card: QuestionCard, cards: readonly QuestionCard[]): { ref: FigureRef; parentId: string } | null {
  const parent = card.parentId ? cards.find((c) => c.id === card.parentId) : undefined;
  if (parent?.question.figure?.image) return { ref: parent.question.figure.image, parentId: parent.id };
  const snap = card.gen?.from?.figure;
  if (snap) return { ref: snap, parentId: card.gen!.from!.cardId };
  return null;
}

/** 综合题可以选其他来源的题图，也保留出变式时的原图。只取题图，不取解析图。 */
export function parentFigureChoices(card: QuestionCard, cards: readonly QuestionCard[]) {
  const choices: { ref: FigureRef; label: string }[] = [];
  const add = (ref: FigureRef | undefined, label: string) => {
    if (ref && !choices.some(c => c.ref.assetId === ref.assetId)) choices.push({ ref, label });
  };
  const ids = [card.parentId, ...(card.alsoFrom ?? [])];
  ids.forEach((id, index) => {
    if (!id) return;
    const parent = cards.find(c => c.id === id);
    add(parent?.question.figure?.image, index ? `来源题 ${index + 1} · ${parent?.question.stem.slice(0, 22)}` : '父题当前题图');
  });
  add(card.gen?.from?.figure, '生成本题时的父图');
  return choices;
}

function drawableToCanvas(src: { width: number; height: number } & CanvasImageSource): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = src.width;
  c.height = src.height;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(src, 0, 0);
  return c;
}

export function FigureAttach({ card, blockedReason, notify, aiReady = { ok: false, reason: 'AI 服务不可用' } }: Props) {
  const cards = useStore((s) => s.board.cards);
  const selection = useStore((s) => s.selection);
  const elements = useStore((s) => s.board.elements);
  const tutorial = useStore((s) => !!s.board.tutorial);
  const [mode, setMode] = useState<Mode>(null);
  const [busy, setBusy] = useState(false);
  const [level, setLevel] = useState<ReuseLevel | null>(null);
  const [labelsChecked, setLabelsChecked] = useState(false);

  const q = card.question;
  const state = figureState(q);
  const originIds = originSelectionIds(card, cards).filter((id) => elements.some((e) => e.id === id));
  const selIds = [...selection].filter((id) => elements.some((e) => e.id === id));
  const images = elements.filter((e): e is ImageEl => e.kind === 'image');
  const parentFig = parentFigureOf(card, cards);
  const block = tutorial ? '演示教程的临时白板不支持挂图（不会把图片存进你的板书库）。' : blockedReason;

  const writeQuestion = (fn: (q: Question) => Question) => {
    const c = store.getCard(card.id);
    if (!c) return;
    setCardQuestion(c.id, fn(c.question), '配图');
  };
  /** 仅调整图片显示比例：实时生效，不刷屏版本历史。 */
  const setFigureScale = (target: Target, scale: number, partKey?: string) => {
    const next = scale === 1 ? undefined : scale;
    store.updateCard(card.id, (c) => {
      if (target === 'stem') {
        if (!c.question.figure?.image) return c;
        return {
          ...c,
          question: {
            ...c.question,
            figure: { ...c.question.figure, image: { ...c.question.figure.image, scale: next } },
          },
          updatedAt: Date.now(),
        };
      }
      if (partKey) {
        if (!c.question.explanationFigures?.some((e) => e.key === partKey)) return c;
        return {
          ...c,
          question: {
            ...c.question,
            explanationFigures: c.question.explanationFigures.map((e) =>
              e.key === partKey ? { ...e, figure: { ...e.figure, scale: next } } : e,
            ),
          },
          updatedAt: Date.now(),
        };
      }
      if (!c.question.explanationFigure) return c;
      return {
        ...c,
        question: {
          ...c.question,
          explanationFigure: { ...c.question.explanationFigure, scale: next },
        },
        updatedAt: Date.now(),
      };
    });
  };
  const attach = (target: Target, ref: FigureRef, part?: QuestionPart) =>
    writeQuestion((cq) => {
      if (target === 'stem') return { ...cq, figure: { ...cq.figure, required: true, image: ref } };
      if (!part) return { ...cq, explanationFigure: ref };
      const rest = (cq.explanationFigures ?? []).filter((e) => e.key !== part.key);
      const next = [...rest, { key: part.key, label: part.label, figure: ref }].sort((a, b) =>
        a.key.localeCompare(b.key, undefined, { numeric: true }),
      );
      return { ...cq, explanationFigures: next };
    });

  const startSelectionCrop = async (target: Target, ids: string[], origin: 'source-selection' | 'board-selection') => {
    const els = store.getElements(ids);
    if (!els.length) return notify('选区里没有可截取的内容', 'error');
    const missing = await ensureAssets(els);
    if (missing.length) return notify(`有 ${missing.length} 张图片未能从本机读取，无法截取`, 'error');
    const snap = buildSnapshot(els);
    setMode({
      step: 'crop',
      target,
      origin,
      originRef: ids.slice(0, 3).join(','),
      source: snap.base,
      requireCrop: true,
      title: origin === 'source-selection' ? '从本题来源选区截取' : '从白板选中内容截取',
      hint: '拖出矩形只框住图形部分（不要把题干文字框进来）。图只在本机保存，不会发送给 AI。',
    });
  };

  const startImageCrop = async (target: Target, el: ImageEl) => {
    const missing = await ensureAssets([el]);
    const src = getImageSource(el.assetId);
    if (missing.length || !src.source) return notify('这张插图未能从本机读取', 'error');
    setMode({
      step: 'crop',
      target,
      origin: 'board-image',
      originRef: el.id,
      source: drawableToCanvas(src.source as HTMLCanvasElement),
      requireCrop: false,
      title: '用白板插图作题图',
      hint: '默认用整张；也可以拖出矩形只取其中一部分。',
    });
  };

  const finishCanvas = async (target: Target, p: Extract<Pending, { kind: 'canvas' }>, reuse?: FigureRef['reuse']) => {
    setBusy(true);
    try {
      const ref = await createFigureAsset(p.canvas, { origin: p.origin, crop: p.crop, originRef: p.originRef, reuse });
      if (!store.getCard(card.id)) return;
      attach(target, ref);
      notify(target === 'stem' ? '已挂题图（学生版与教师版都会显示）' : '已挂解析图（只在教师版与题卡答案区显示）');
      setMode(null);
    } catch (e) {
      notify(`挂图失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    } finally {
      setBusy(false);
    }
  };

  const onCropped = async (crop: Crop, cropped: HTMLCanvasElement) => {
    if (!mode || mode.step !== 'crop') return;
    const pending: Pending = { kind: 'canvas', canvas: cropped, crop, origin: mode.origin, originRef: mode.originRef };
    // 把「原题」选区的图用于 AI 生成的变式：先做 A/B/C 判定
    if (mode.target === 'stem' && needsReuseCheck(mode.origin)) {
      setLevel(null);
      setLabelsChecked(false);
      setMode({ step: 'reuse', target: mode.target, pending });
      return;
    }
    await finishCanvas(mode.target, pending);
  };

  const confirmReuse = async () => {
    if (!mode || mode.step !== 'reuse' || !level) return;
    const d = decideReuse(level, labelsChecked);
    if (!d.ok) {
      if (level === 'C') {
        writeQuestion((cq) => ({ ...cq, figure: { ...cq.figure, required: true } }));
        setMode(null);
      }
      notify(d.reason, 'error');
      return;
    }
    const reuse = { level: level as 'A' | 'B', confirmedAt: Date.now(), ...(mode.pending.kind === 'parent' ? { fromCardId: mode.pending.parentId } : {}) };
    if (mode.pending.kind === 'parent') {
      attach('stem', reuseFigureRef(mode.pending.ref, { origin: 'parent', originRef: mode.pending.parentId, reuse }));
      notify('已复用父题题图（已记录你的核对结论）');
      setMode(null);
    } else await finishCanvas('stem', mode.pending, reuse);
  };

  const demoBlock = card.demo ? '演示题卡不能使用 AI 生图。' : '';
  const sourceButtons = (target: Target) => (
    <div className="fig-sources">
      <button
        className="btn-plain btn-sm"
        disabled={!!block || !!demoBlock}
        title={demoBlock || (aiReady.ok ? 'AI 读题后写出绘图描述，本机精确绘制；预览核对后才挂上' : `${aiReady.reason ?? 'AI 不可用'}（可以先打开看看说明）`)}
        onClick={() => setMode({ step: 'ai', target })}
      >
        AI 生图…
      </button>
      <button className="btn-plain btn-sm" disabled={!!block || !originIds.length} title={originIds.length ? '' : '没有可用的来源选区（来源板书已删除或本题无来源）'} onClick={() => void startSelectionCrop(target, originIds, 'source-selection')}>
        从本题来源选区截取
      </button>
      <button className="btn-plain btn-sm" disabled={!!block || !selIds.length} title={selIds.length ? '' : '先在白板上圈选要用作图的笔迹或图片（例如老师新画的图）'} onClick={() => void startSelectionCrop(target, selIds, 'board-selection')}>
        白板选中内容{selIds.length ? `（${selIds.length} 项）` : ''}
      </button>
      <button className="btn-plain btn-sm" disabled={!!block || !images.length} title={images.length ? '' : '白板上没有插图'} onClick={() => setMode({ step: 'pick-image', target })}>
        白板插图{images.length ? `（${images.length}）` : ''}
      </button>
      {target === 'stem' && (
        <button
          className="btn-plain btn-sm"
          disabled={!!block || !parentFig}
          title={parentFig ? '父题的图不一定适用于本题，需要你确认' : '没有父题题图'}
          onClick={() => {
            if (!parentFig) return;
            setLevel(null);
            setLabelsChecked(false);
            setMode({ step: 'reuse', target: 'stem', pending: { kind: 'parent', ref: parentFig.ref, parentId: parentFig.parentId } });
          }}
        >
          复用父题题图…
        </button>
      )}
      {target === 'stem' && (
        <button
          className="btn-plain btn-sm"
          disabled={!!block || !selIds.length}
          title={selIds.length ? '把白板上圈选的手绘草图整理成规范的图，预览核对后设为本题题图' : '先在白板上圈选你手绘的草图（三角形、长方体、坐标系…）'}
          onClick={() => ui.openStudio({ mode: 'sketch', sketchIds: selIds, attachCardId: card.id })}
        >
          手绘转图…{selIds.length ? `（${selIds.length} 项）` : ''}
        </button>
      )}
    </div>
  );

  if (mode?.step === 'ai')
    return (
      <AiFigurePanel
        key={card.id + mode.target + (mode.target === 'explanation' ? q.figure?.image?.assetId ?? '' : '') + (mode.part?.key ?? '')}
        card={card}
        parentFigures={parentFigureChoices(card, cards)}
        target={mode.target}
        part={mode.part}
        aiReady={aiReady}
        notify={notify}
        onCancel={() => setMode(null)}
        onAttach={(target, ref, part) => {
          const latest = store.getCard(card.id);
          if (!latest) return;
          if (target === 'explanation' && latest.question.figure?.image?.assetId !== q.figure?.image?.assetId)
            return notify('题图已变更，请在新题图上重新生成解析。', 'error');
          attach(target, ref, part);
          notify(target === 'stem' ? '已挂 AI 题图（学生版与教师版都会显示）' : part ? `已挂${part.label}解析图（只在教师版与题卡答案区显示）` : '已挂 AI 解析图（只在教师版与题卡答案区显示）');
          setMode(null);
        }}
      />
    );

  if (mode?.step === 'crop')
    return <FigureCropper source={mode.source} requireCrop={mode.requireCrop} title={mode.title} hint={mode.hint} busy={busy} onConfirm={onCropped} onCancel={() => setMode(null)} />;

  if (mode?.step === 'pick-image')
    return (
      <div className="fig-pick">
        <div className="sec-head">
          <h3>选择白板插图</h3>
          <button className="link-btn" onClick={() => setMode(null)}>
            取消
          </button>
        </div>
        <div className="fig-pick-grid">
          {images.map((el) => (
            <button key={el.id} className="fig-pick-item" onClick={() => void startImageCrop(mode.target, el)}>
              <FigureImage assetId={el.assetId} width={el.naturalW} height={el.naturalH} maxH={90} label="插图" zoomable={false} />
            </button>
          ))}
        </div>
      </div>
    );

  if (mode?.step === 'reuse') {
    const p = mode.pending;
    return (
      <div className="fig-reuse">
        <div className="sec-head">
          <h3>{p.kind === 'parent' ? '复用父题题图？' : '把原题图用于这道变式？'}</h3>
        </div>
        <div className="notice warn small">
          这道题是 AI 生成的变式，题设可能与原图不一致。请对照题干判断（只看题干写明的条件，手绘图上「看起来」的关系不算）：
        </div>
        <div className="fig-reuse-preview">
          {p.kind === 'parent' ? <FigureImage assetId={p.ref.assetId} width={p.ref.width} height={p.ref.height} maxH={160} ai={p.ref.ai} clickToZoom /> : <CanvasPreview canvas={p.canvas} />}
        </div>
        <div className="fig-reuse-opts" role="radiogroup">
          {REUSE_OPTIONS.map((o) => (
            <label key={o.level} className={`fig-reuse-opt ${level === o.level ? 'is-on' : ''}`}>
              <input type="radio" name="reuse" checked={level === o.level} onChange={() => setLevel(o.level)} />
              <span>
                <b>{o.title}</b>
                <small>{o.detail}</small>
              </span>
            </label>
          ))}
        </div>
        {level === 'B' && (
          <label className="review-check">
            <input type="checkbox" checked={labelsChecked} onChange={(e) => setLabelsChecked(e.target.checked)} />
            我已逐项核对：图上每个数值、直角/等长记号、点名都与本题题干一致，图上没有本题未给出的数值
          </label>
        )}
        {level === 'C' && <div className="notice error small">原图不能用于本题。确认后本题标「待补图」：可以在白板上重新画图，圈选后用「白板选中内容」挂图。</div>}
        <div className="actions">
          <button className="btn-primary btn-sm" disabled={!level || busy || (level === 'B' && !labelsChecked)} onClick={() => void confirmReuse()}>
            {level === 'C' ? '不复用，标记待补图' : '确认复用'}
          </button>
          <button className="btn-ghost btn-sm" disabled={busy} onClick={() => setMode(null)}>
            取消
          </button>
        </div>
      </div>
    );
  }

  const ex = q.explanationFigure;
  const parts = splitQuestionParts(q.stem);
  const partEntries = q.explanationFigures ?? [];
  const openPartAi = (part: QuestionPart) => setMode({ step: 'ai', target: 'explanation', part });
  const removePartFigure = (key: string) =>
    writeQuestion((cq) => ({ ...cq, explanationFigures: (cq.explanationFigures ?? []).filter((e) => e.key !== key) }));
  return (
    <div className="fig-attach">
      <div className="sec-head">
        <h3>题图</h3>
        {state === 'missing' && <span className="badge warn">待补图</span>}
        {state === 'ok' && <span className="badge ok-badge">已配图</span>}
      </div>
      {block && <p className="muted small">{block}</p>}
      <label className="review-check">
        <input
          type="checkbox"
          checked={!!q.figure?.required}
          disabled={!!block}
          onChange={(e) => writeQuestion((cq) => ({ ...cq, figure: { ...cq.figure, required: e.target.checked } }))}
        />
        本题需要配图（「如图」类题）。未挂图时显示「待补图」，导出前会提醒
      </label>
      {q.figure?.image ? (
        <div className="fig-current">
          <FigureImage assetId={q.figure.image.assetId} width={q.figure.image.width} height={q.figure.image.height} maxH={200} scale={q.figure.image.scale} ai={q.figure.image.ai} clickToZoom />
          <FigureSizeControl
            value={q.figure.image.scale}
            disabled={!!block}
            label="题图尺寸"
            onChange={(scale) => setFigureScale('stem', scale)}
          />
          <AiFigureNote fig={q.figure.image} q={q} target="stem" />
          <div className="row-between small">
            <span className="muted">{figureNoteText(q.figure.image)}</span>
            <button className="link-btn danger" disabled={!!block} onClick={() => writeQuestion((cq) => ({ ...cq, figure: { required: !!cq.figure?.required } }))}>
              移除题图
            </button>
          </div>
        </div>
      ) : state === 'missing' ? (
        <div className="notice warn small">本题需要配图但还没有可靠的图。不会自动挂任何图（也不会自动沿用原题/父题的图）：可以用「AI 生图」生成后预览核对，或从下面其他来源挂图。</div>
      ) : null}
      {sourceButtons('stem')}

      <details className="fig-expl">
        <summary>解析图（仅教师版）{ex || partEntries.length ? ' · 已挂' : ''}</summary>
        <p className="muted small">解析中用到的辅助线等画在这里，只出现在教师版 PDF 与题卡答案区，学生版绝不包含。</p>
        {parts.length >= 2 && (
          <div className="fig-parts">
            <div className="fig-parts-head">
              <b>按小问分别生成</b>
              <span className="muted small">检测到 {parts.length} 个小问；分开画不会把各问的辅助线挤在一张图里。</span>
            </div>
            {parts.map((p) => {
              const entry = partEntries.find((e) => e.key === p.key);
              return (
                <div key={p.key} className="fig-part-row">
                  <div className="fig-part-info">
                    <b>{p.label}</b>
                    <span className="muted small">{p.text.slice(0, 48)}{p.text.length > 48 ? '…' : ''}</span>
                  </div>
                  {entry && (
                    <div className="fig-current">
                      <FigureImage assetId={entry.figure.assetId} width={entry.figure.width} height={entry.figure.height} maxH={140} scale={entry.figure.scale} label={`${p.label}解析图`} ai={entry.figure.ai} stemSpec={q.figure?.image?.ai?.spec} clickToZoom />
                      <FigureSizeControl value={entry.figure.scale} disabled={!!block} label={`${p.label}解析图尺寸`} onChange={(scale) => setFigureScale('explanation', scale, p.key)} />
                      <AiFigureNote fig={entry.figure} q={q} target="explanation" />
                      <button className="link-btn danger" disabled={!!block} onClick={() => removePartFigure(p.key)}>移除{p.label}解析图</button>
                    </div>
                  )}
                  <button className="btn-plain btn-sm" disabled={!!block || !!demoBlock} onClick={() => openPartAi(p)}>
                    {entry ? `重新生成${p.label}解析图…` : `生成${p.label}解析图…`}
                  </button>
                </div>
              );
            })}
          </div>
        )}
        {ex && (
          <div className="fig-current">
            <FigureImage assetId={ex.assetId} width={ex.width} height={ex.height} maxH={160} scale={ex.scale} label={parts.length >= 2 ? '整题解析图' : '解析图'} ai={ex.ai} stemSpec={q.figure?.image?.ai?.spec} clickToZoom />
            <FigureSizeControl
              value={ex.scale}
              disabled={!!block}
              label="解析图尺寸"
              onChange={(scale) => setFigureScale('explanation', scale)}
            />
            <AiFigureNote fig={ex} q={q} target="explanation" />
            <button className="link-btn danger" disabled={!!block} onClick={() => writeQuestion((cq) => ({ ...cq, explanationFigure: undefined }))}>
              移除解析图
            </button>
          </div>
        )}
        {parts.length >= 2 && <p className="muted small">{ex ? '整题解析图（可选）' : '也可以生成一张整题解析图（可选）'}</p>}
        {sourceButtons('explanation')}
      </details>
    </div>
  );
}

function CanvasPreview({ canvas }: { canvas: HTMLCanvasElement }) {
  return (
    <canvas
      className="fig-canvas-preview"
      ref={(c) => {
        if (!c) return;
        c.width = canvas.width;
        c.height = canvas.height;
        c.getContext('2d')!.drawImage(canvas, 0, 0);
      }}
    />
  );
}

/** 已挂的 AI 图：显示模型说明，并按题目当前文字重新做一致性检查（题干改过后提醒重画）。 */
function AiFigureNote({ fig, q, target }: { fig: FigureRef; q: Question; target: 'stem' | 'explanation' }) {
  const ai = fig.ai;
  if (!ai || fig.origin !== 'ai') return null;
  if (!ai.spec) {
    return (
      <div className="small">
        {ai.model && <p className="muted">生图模型：{ai.model}</p>}
        {ai.summary && <p className="muted">{ai.summary}</p>}
      </div>
    );
  }
  const now = recheckIssues(ai.spec, q, target).map((i) => i.message);
  const fresh = now.filter((m) => !ai.issues.includes(m));
  return (
    <div className="small">
      {ai.summary && <p className="muted">{ai.summary}</p>}
      {fresh.map((m) => (
        <div key={m} className="notice warn small">
          题目文字改动后：{m}。可用「AI 生图…」按要求调整。
        </div>
      ))}
    </div>
  );
}
