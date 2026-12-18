// 检查器 ·「继续出题 · 自定义」：完整参数、额外要求、图形条件、是否附带题图。生成结果作为子题草稿挂在父题右侧。
import { useMemo, useState } from 'react';
import { useStore } from '../board/useStore';
import { MathText } from '../ui/MathText';
import { Icon } from '../ui/icons';
import { FigureImage } from '../figures/FigureImage';
import { DEFAULT_PARAMS, ParamsStep } from '../ai/ParamsStep';
import { checkExtra } from '../ai/extra';
import type { GenParams } from '../ai/types';
import { prefs, sessionBusy, startBranch } from '../ai/genSession';
import { branchBlockReason, defaultFigureConditions, FIGURE_COND_MAX, genParamsOf, MANY_CHILDREN } from '../cards/branch';
import { buildIndex, depthOf } from '../cards/tree';
import { ui } from '../ui/uiStore';

export function BranchCustom({ cardId, aiReady, notify }: { cardId: string; aiReady: { ok: boolean; reason?: string }; notify: (m: string, k?: 'info' | 'error') => void }) {
  const card = useStore((s) => s.board.cards.find((c) => c.id === cardId));
  const cards = useStore((s) => s.board.cards);
  const tutorialBoard = useStore((s) => !!s.board.tutorial);
  const idx = useMemo(() => buildIndex(cards), [cards]);
  const inherited = card ? genParamsOf(card) : undefined;
  const [params, setParams] = useState<GenParams>(() => ({
    ...DEFAULT_PARAMS,
    ...(inherited ?? prefs.params()),
    type: card?.question.type ?? DEFAULT_PARAMS.type,
    types: [card?.question.type ?? DEFAULT_PARAMS.type],
    typeMix: { [card?.question.type ?? DEFAULT_PARAMS.type]: 2 },
    count: 2,
    extra: undefined,
  }));
  const [extra, setExtra] = useState(() => inherited?.extra ?? '');
  const [figCond, setFigCond] = useState(() => (card ? defaultFigureConditions(card, idx) : ''));
  const [sendFigure, setSendFigure] = useState(false);
  if (!card) return <div className="drawer-body muted">源题卡已被删除。</div>;
  const block = branchBlockReason(card, tutorialBoard);
  const depth = depthOf(idx, card.id);
  const siblings = idx.children.get(card.id)?.length ?? 0;
  const img = card.question.figure?.image;
  const chk = checkExtra(extra, params);
  const busy = sessionBusy();
  const go = () => {
    if (chk.errors.length) return notify(chk.errors[0], 'error');
    if (startBranch(card.id, { params, extra, figCond, sendFigure: sendFigure && !!img })) {
      ui.back();
      notify('正在生成子题草稿，会出现在源题右侧');
    }
  };
  return (
    <>
      <div className="drawer-body">
        {block && <div className="notice warn">{block}</div>}
        <section className="panel-sec">
          <div className="sec-head">
            <h3>源题（{depth ? `第 ${depth} 层子题` : '根题'}）</h3>
            <span className="muted small">已有 {siblings} 道子题</span>
          </div>
          <div className="branch-source">
            <span className="muted small">{card.question.type}</span>
            <MathText className="q-stem" text={card.question.stem} />
            {card.question.options.length > 0 && (
              <ol className="q-options">
                {card.question.options.map((o) => (
                  <li key={o.label}>
                    <span className="q-opt-label">{o.label}.</span>
                    <MathText as="span" text={o.text} />
                  </li>
                ))}
              </ol>
            )}
            {img && <FigureImage assetId={img.assetId} width={img.width} height={img.height} maxH={140} ai={img.ai} clickToZoom />}
          </div>
          {siblings >= MANY_CHILDREN && <p className="muted small">这道题已经有 {siblings} 道子题，可考虑从某道子题继续分叉。</p>}
        </section>
        <ParamsStep params={params} onParams={setParams} extra={extra} onExtra={setExtra} />
        <section className="panel-sec">
          <label className="field-label">
            <span>
              图形条件（可选，{figCond.length}/{FIGURE_COND_MAX}）
            </span>
            <textarea className="field" rows={3} maxLength={FIGURE_COND_MAX} value={figCond} placeholder="例如：直三棱柱 ABC-A1B1C1，∠ACB=90°，AC=BC，D 为 AB 中点" onChange={(e) => setFigCond(e.target.value)} />
            <small className="muted">只写题干写明或你确认过的条件；手绘图上「看起来」的关系不要写成已知。</small>
          </label>
          {img && (
            <label className="review-check">
              <input type="checkbox" checked={sendFigure} onChange={(e) => setSendFigure(e.target.checked)} />
              同时把源题题图发送给 AI（仅作参照图形结构）
            </label>
          )}
          <p className="muted small">将发送：源题题干与选项、图形条件、出题参数与额外要求{img && sendFigure ? '、源题题图' : ''}。不发送答案、解析、整块白板或其他题卡。子题待审核，不会自动沿用原图。</p>
        </section>
      </div>
      <footer className="drawer-foot">
        <span className="muted small">{busy ? '还有未处理的草稿或进行中的出题' : !aiReady.ok ? aiReady.reason : '子题草稿会出现在源题右侧'}</span>
        <button className="btn-primary" disabled={!!block || !aiReady.ok || busy || chk.errors.length > 0} onClick={go}>
          <Icon name="spark" size={15} /> 生成 {params.count} 道子题
        </button>
      </footer>
    </>
  );
}
