// 题目树侧栏：根题 → 子题的层级导航（懒展开、迭代遍历），面包屑找父/祖先，列出孩子，
// 一键定位回白板题卡、从任一节点继续分叉。API 未配置时照常可看、可定位，只是不能生成。
// 展开/收起与白板同步：侧栏的 ▾/▸ 就是白板上题卡的收起状态（card.collapsed），点哪边另一边都跟着变。
import { useMemo } from 'react';
import { useStore } from '../board/useStore';
import { MathText } from '../ui/MathText';
import { Icon } from '../ui/icons';
import { ancestors, buildIndex, collapseInfo, collapsedAncestors, descendants, expandedFromCollapse, visibleRows } from './tree';
import { collapseAll, expandAll, toggleCollapsed } from './collapse';
import { locateCard } from './locate';
import { branchBlockReason, genParamsOf } from './branch';
import { figureState } from '../figures/model';
import { FigureImage } from '../figures/FigureImage';
import type { QuestionCard } from './types';

interface Props {
  focusId: string | null;
  onFocus: (id: string) => void;
  onBranch: (id: string) => void;
  onEdit: (id: string) => void;
  aiReady: { ok: boolean; reason?: string };
}

const excerpt = (s: string, n = 46) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return Array.from(t).length > n ? Array.from(t).slice(0, n).join('') + '…' : t;
};

function Badges({ c }: { c: QuestionCard }) {
  return (
    <>
      {c.demo && <span className="badge demo-badge">演示</span>}
      {c.tutorial && !c.demo && <span className="badge demo-badge">教程</span>}
      {!c.reviewed && <span className="badge pending">待审核</span>}
      {figureState(c.question) === 'missing' && <span className="badge warn">待补图</span>}
    </>
  );
}

export function TreePanel({ focusId, onFocus, onBranch, onEdit, aiReady }: Props) {
  const cards = useStore((s) => s.board.cards);
  const tutorialBoard = useStore((s) => !!s.board.tutorial);
  const idx = useMemo(() => buildIndex(cards), [cards]);
  const numberOf = useMemo(() => new Map(cards.map((c, i) => [c.id, i + 1])), [cards]);
  const focus = focusId ? idx.byId.get(focusId) : undefined;
  const fold = useMemo(() => collapseInfo(idx), [idx]);
  const expanded = useMemo(() => expandedFromCollapse(idx), [idx]);
  const rows = useMemo(() => visibleRows(idx, expanded), [idx, expanded]);
  // 定位到被收起分支里的题卡时，locateCard 会先展开它已收起的祖先
  const go = (id: string) => {
    onFocus(id);
    const c = idx.byId.get(id);
    if (c) locateCard(c);
  };
  const focusHiddenBy = focus && fold.hidden.has(focus.id) ? collapsedAncestors(idx, focus.id) : [];

  const chain = focus ? ancestors(idx, focus.id).reverse() : [];
  const kids = focus ? (idx.children.get(focus.id) ?? []).map((id) => idx.byId.get(id)!) : [];
  const allDesc = focus ? descendants(idx, focus.id).length : 0;
  const block = focus ? branchBlockReason(focus, tutorialBoard) : null;
  const extra = focus ? genParamsOf(focus)?.extra?.trim() : '';
  const from = focus?.gen?.from;
  const parent = focus?.parentId ? idx.byId.get(focus.parentId) : undefined;
  const parentEdited = !!(from && parent && (parent.question.stem !== from.question.stem || JSON.stringify(parent.question.options) !== JSON.stringify(from.question.options)));

  return (
    <>
      <div className="drawer-sub muted small">
        {idx.roots.length} 棵 · {cards.length} 题
      </div>
      <div className="drawer-body">
        {!cards.length && <div className="notice info small">白板上还没有题卡。圈选板书出题后，可以在任一道题上「继续出题」，形成可以一直往下扩展的题目树。</div>}

        {focus && (
          <section className="panel-sec tree-focus">
            <nav className="tree-crumbs" aria-label="祖先">
              {chain.map((a) => (
                <span key={a.id}>
                  <button className="link-btn" onClick={() => go(a.id)} title={a.question.stem}>
                    题卡 {numberOf.get(a.id)}
                  </button>
                  <span className="muted"> › </span>
                </span>
              ))}
              <b>题卡 {numberOf.get(focus.id)}</b>
              <span className="muted small">（{chain.length ? `第 ${chain.length} 层子题` : '根题'}）</span>
            </nav>
            <div className="tree-focus-meta">
              <span className="muted">{focus.question.type}</span>
              <Badges c={focus} />
            </div>
            <MathText className="q-stem" text={focus.question.stem} />
            {focus.question.figure?.image && <FigureImage assetId={focus.question.figure.image.assetId} width={focus.question.figure.image.width} height={focus.question.figure.image.height} maxH={140} ai={focus.question.figure.image.ai} clickToZoom />}
            {extra ? <p className="muted small">生成时的额外要求：{extra}</p> : null}
            {from && (
              <p className="muted small">
                生成自题卡 {numberOf.get(from.cardId) ?? '（已删除）'} 的第 {from.cardVersion} 版
                {parentEdited ? '；父题之后被修改过，本题保持生成当时的内容不变' : ''}。
              </p>
            )}
            {focus.detachedFrom && <p className="muted small">原父题已删除，本题保留。</p>}
            {focusHiddenBy.length > 0 && (
              <p className="notice info small">
                本题在白板上已被收起（题卡 {focusHiddenBy.map((id) => numberOf.get(id)).join('、')} 收起了子题）。点「回到白板题卡」会展开并定位。
              </p>
            )}
            {focus.collapsed && (fold.hiddenCount.get(focus.id) ?? 0) > 0 && (
              <p className="muted small">
                本题在白板上已收起，隐藏了 {fold.hiddenCount.get(focus.id)} 道子孙题。
                <button className="link-btn" onClick={() => toggleCollapsed(focus.id)}>
                  展开
                </button>
              </p>
            )}
            <div className="actions">
              <button className="btn-primary btn-sm" disabled={!!block} title={block ?? (aiReady.ok ? '' : aiReady.reason)} onClick={() => onBranch(focus.id)}>
                <Icon name="branch" size={15} /> 继续出题
              </button>
              <button className="btn-plain btn-sm" onClick={() => locateCard(focus)}>
                回到白板题卡
              </button>
              <button className="btn-ghost btn-sm" onClick={() => onEdit(focus.id)}>
                编辑 / 挂图
              </button>
            </div>
            {block && <p className="muted small">{block}</p>}
            {!block && !aiReady.ok && <p className="muted small">AI 暂不可用（{aiReady.reason}）：可以浏览和定位，暂不能生成新子题。</p>}
            <div className="tree-kids">
              <div className="sec-head">
                <h3>子题 {kids.length} 道{allDesc > kids.length ? `（子孙共 ${allDesc} 道）` : ''}</h3>
              </div>
              {!kids.length && <p className="muted small">还没有子题。</p>}
              <ul className="tree-list">
                {kids.map((k) => (
                  <li key={k.id}>
                    <button className="tree-row" onClick={() => go(k.id)}>
                      <span className="qcard-no">{numberOf.get(k.id)}</span>
                      <span className="tree-stem">{excerpt(k.question.stem)}</span>
                      <Badges c={k} />
                      {(idx.children.get(k.id)?.length ?? 0) > 0 && <span className="muted small">+{idx.children.get(k.id)!.length}</span>}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          </section>
        )}

        {cards.length > 0 && (
          <section className="panel-sec">
            <div className="sec-head">
              <h3>全部题目</h3>
              <span title="与白板同步：收起后子孙题卡与连线在白板上隐藏">
                <button className="link-btn" disabled={!idx.children.size} onClick={collapseAll}>
                  全部收起
                </button>
                <span className="muted"> · </span>
                <button className="link-btn" disabled={!cards.some((c) => c.collapsed)} onClick={expandAll}>
                  全部展开
                </button>
              </span>
            </div>
            <ul className="tree-list" role="tree">
              {rows.map((r) => {
                const c = idx.byId.get(r.id)!;
                return (
                  <li key={r.id} role="treeitem" aria-expanded={r.childCount ? r.expanded : undefined} aria-level={r.depth + 1} style={{ paddingLeft: Math.min(r.depth, 12) * 14 }}>
                    <div className={`tree-row ${r.id === focusId ? 'is-focus' : ''}`}>
                      <button
                        className="tree-toggle"
                        disabled={!r.childCount}
                        aria-label={r.expanded ? '收起（白板同步隐藏子孙题卡）' : '展开（白板同步显示子孙题卡）'}
                        title={r.childCount ? (r.expanded ? '收起：白板上同时隐藏子孙题卡' : '展开：白板上同时显示子孙题卡') : ''}
                        onClick={() => toggleCollapsed(r.id)}
                      >
                        {r.childCount ? (r.expanded ? '▾' : '▸') : '·'}
                      </button>
                      <button className="tree-row-main" onClick={() => go(r.id)} title={c.question.stem}>
                        <span className="qcard-no">{numberOf.get(r.id)}</span>
                        {r.depth > 12 && <span className="muted small">L{r.depth}</span>}
                        <span className="tree-stem">{excerpt(c.question.stem, 36)}</span>
                        <Badges c={c} />
                        {r.childCount > 0 && !r.expanded && <span className="tree-fold-n" title="白板上已收起">+{fold.hiddenCount.get(r.id) ?? r.childCount}</span>}
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
            {rows.length >= 2000 && <p className="muted small">只显示前 2000 行，请收起部分分支。</p>}
          </section>
        )}
      </div>
    </>
  );
}
