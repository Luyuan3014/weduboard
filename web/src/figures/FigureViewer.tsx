// 题图单独放大查看：全屏灯箱 + 滚轮/按钮缩放 + 拖动平移 + 双击切换 + 键盘快捷键。
// 规则矢量图用 FigureSpec 现场重绘 SVG，任意倍率下文字与线条都清晰；位图则直接按原始像素显示。
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { ImageEl } from '../board/types';
import { assetsVersion, getImageSource, subscribeAssets } from '../images/assets';
import { Icon } from '../ui/icons';
import { figureAdditions, type FigureSpec } from './ai/dsl';
import { renderFigureSvg } from './ai/svg';
import {
  clampViewerPan,
  clampViewerZoom,
  fitViewerZoom,
  panViewerBy,
  stepViewerZoom,
  zoomViewerAt,
  VIEWER_MAX_ZOOM,
  VIEWER_MIN_ZOOM,
  type ViewerView,
} from './viewerMath';

export interface FigureViewerRequest {
  /** 顶部标题，例如「题图」「解析图」「AI 生图预览」 */
  title: string;
  /** 规则矢量图的绘图描述（有它就用 SVG 矢量渲染） */
  spec?: FigureSpec;
  /** 解析图基于题图增补时，用于还原底图的题图描述 */
  stemSpec?: FigureSpec;
  /** 位图来源：直接给 canvas（预览 / 生图模型结果） */
  canvas?: HTMLCanvasElement;
  /** 位图来源：本机资源库里的题图 assetId */
  assetId?: string;
  /** 来源类型（用于顶部标签） */
  engine?: 'spec' | 'image';
  width?: number;
  height?: number;
  /** 可选补充说明（例如 AI 作图摘要） */
  note?: string;
}

type ActiveRequest = FigureViewerRequest & { seq: number };

let seq = 0;
let current: ActiveRequest | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};

export function openFigureViewer(req: FigureViewerRequest) {
  current = { ...req, seq: ++seq };
  emit();
}

export function closeFigureViewer() {
  if (!current) return;
  current = null;
  emit();
}

/** 白板上的图片元素（AI 原题配图 / 手绘转图 / 普通插图）单独放大查看。 */
export function openBoardImageViewer(el: ImageEl) {
  const fig = el.figure;
  const engine = fig?.engine ?? (fig?.spec ? 'spec' : undefined);
  openFigureViewer({
    title: fig ? (fig.origin === 'ai-source' ? '原题配图' : '手绘转图') : '白板插图',
    spec: engine === 'spec' ? fig?.spec : undefined,
    assetId: el.assetId,
    engine,
    width: el.naturalW,
    height: el.naturalH,
    note: fig?.summary,
  });
}

interface ViewState extends ViewerView {
  fit: boolean;
}

interface VectorImage {
  svg: string;
  width: number;
  height: number;
}

export function FigureViewerHost() {
  const req = useSyncExternalStore(subscribe, () => current);
  if (!req) return null;
  return <FigureViewer key={req.seq} req={req} onClose={closeFigureViewer} />;
}

function FigureViewer({ req, onClose }: { req: ActiveRequest; onClose: () => void }) {
  useSyncExternalStore(subscribeAssets, assetsVersion);
  const dialogRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [vp, setVp] = useState({ w: 0, h: 0 });
  const [view, setView] = useState<ViewState>({ zoom: 1, tx: 0, ty: 0, fit: true });
  const viewRef = useRef<ViewState>(view);
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{ id: number; x: number; y: number; tx: number; ty: number } | null>(null);

  const commit = useCallback((next: ViewState) => {
    viewRef.current = next;
    setView(next);
  }, []);

  const vector = useMemo<VectorImage | null>(() => {
    if (!req.spec) return null;
    try {
      const stem = req.stemSpec && figureAdditions(req.stemSpec, req.spec) ? req.stemSpec : undefined;
      const svg = renderFigureSvg(req.spec, undefined, stem);
      const m = /^<svg[^>]*\bwidth="([\d.]+)"[^>]*\bheight="([\d.]+)"/.exec(svg);
      const width = m ? Number(m[1]) : req.width ?? 0;
      const height = m ? Number(m[2]) : req.height ?? 0;
      if (!(width > 0 && height > 0)) return null;
      return { svg, width, height };
    } catch {
      return null;
    }
  }, [req]);

  const asset = req.assetId ? getImageSource(req.assetId) : null;
  const rasterSource = req.canvas ?? (asset?.state === 'ready' ? asset.source : undefined);
  const natW = Math.max(1, vector ? vector.width : req.canvas ? req.canvas.width : asset?.state === 'ready' && asset.source ? asset.source.width : req.width || 1200);
  const natH = Math.max(1, vector ? vector.height : req.canvas ? req.canvas.height : asset?.state === 'ready' && asset.source ? asset.source.height : req.height || 800);

  useEffect(() => {
    if (vector) return;
    const c = canvasRef.current;
    if (!c || !rasterSource) return;
    c.width = natW;
    c.height = natH;
    const ctx = c.getContext('2d');
    if (!ctx) return;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, natW, natH);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(rasterSource, 0, 0, natW, natH);
  }, [vector, rasterSource, natW, natH]);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      const w = Math.round(r.width);
      const h = Math.round(r.height);
      if (w > 0 && h > 0) setVp((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const fitView = useCallback(() => {
    if (!(vp.w > 0 && vp.h > 0)) return;
    const zoom = fitViewerZoom(vp.w, vp.h, natW, natH);
    commit({ zoom, tx: (vp.w - natW * zoom) / 2, ty: (vp.h - natH * zoom) / 2, fit: true });
  }, [vp.w, vp.h, natW, natH, commit]);

  useEffect(() => {
    if (!(vp.w > 0 && vp.h > 0)) return;
    const cur = viewRef.current;
    if (cur.fit) fitView();
    else commit({ ...clampViewerPan(cur, vp.w, vp.h, natW, natH), fit: false });
  }, [vp.w, vp.h, natW, natH, fitView, commit]);

  const zoomAt = useCallback(
    (nextZoom: number, ax: number, ay: number, fit = false) => {
      if (!(vp.w > 0 && vp.h > 0)) return;
      const next = zoomViewerAt(viewRef.current, clampViewerZoom(nextZoom), ax, ay, vp.w, vp.h, natW, natH);
      commit({ ...next, fit });
    },
    [vp.w, vp.h, natW, natH, commit],
  );

  const zoomStep = useCallback(
    (dir: 1 | -1) => {
      const cur = viewRef.current;
      const next = stepViewerZoom(cur.zoom, dir);
      if (Math.abs(next - cur.zoom) < 1e-4) return;
      zoomAt(next, vp.w / 2, vp.h / 2, false);
    },
    [vp.w, vp.h, zoomAt],
  );

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const rect = el.getBoundingClientRect();
      const ax = e.clientX - rect.left;
      const ay = e.clientY - rect.top;
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
      const dy = Math.max(-120, Math.min(120, e.deltaY * unit));
      const factor = Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.0018));
      const cur = viewRef.current;
      const nextZoom = clampViewerZoom(cur.zoom * factor);
      if (Math.abs(nextZoom - cur.zoom) < 1e-5) return;
      const next = zoomViewerAt(cur, nextZoom, ax, ay, vp.w, vp.h, natW, natH);
      commit({ ...next, fit: false });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [vp.w, vp.h, natW, natH, commit]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const k = e.key;
      if (k === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        onClose();
        return;
      }
      if (k === '+' || k === '=') {
        e.preventDefault();
        e.stopImmediatePropagation();
        zoomStep(1);
        return;
      }
      if (k === '-' || k === '_') {
        e.preventDefault();
        e.stopImmediatePropagation();
        zoomStep(-1);
        return;
      }
      if (k === '0') {
        e.preventDefault();
        e.stopImmediatePropagation();
        fitView();
        return;
      }
      if (k === '1') {
        e.preventDefault();
        e.stopImmediatePropagation();
        zoomAt(1, vp.w / 2, vp.h / 2, false);
        return;
      }
      if (k === 'ArrowLeft' || k === 'ArrowRight' || k === 'ArrowUp' || k === 'ArrowDown') {
        e.preventDefault();
        e.stopImmediatePropagation();
        const cur = viewRef.current;
        if (!(natW * cur.zoom > vp.w + 0.5 || natH * cur.zoom > vp.h + 0.5)) return;
        const step = 64;
        const dx = k === 'ArrowLeft' ? step : k === 'ArrowRight' ? -step : 0;
        const dy = k === 'ArrowUp' ? step : k === 'ArrowDown' ? -step : 0;
        const next = panViewerBy(cur, dx, dy, vp.w, vp.h, natW, natH);
        commit({ ...next, fit: false });
        return;
      }
      if (k === 'Tab') {
        const root = dialogRef.current;
        if (root) {
          const items = Array.from(root.querySelectorAll<HTMLElement>('button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])')).filter((el) => el.offsetParent !== null);
          const first = items[0];
          const last = items[items.length - 1];
          const active = document.activeElement as HTMLElement | null;
          if (first && last) {
            if (e.shiftKey && (active === first || active === root || !root.contains(active))) {
              e.preventDefault();
              last.focus();
            } else if (!e.shiftKey && (active === last || !root.contains(active))) {
              e.preventDefault();
              first.focus();
            }
          }
        }
        e.stopImmediatePropagation();
        return;
      }
      e.stopImmediatePropagation();
    };
    const onKeyUp = (e: KeyboardEvent) => {
      e.stopImmediatePropagation();
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
    };
  }, [vp.w, vp.h, natW, natH, zoomStep, fitView, zoomAt, commit, onClose]);

  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    dialogRef.current?.focus({ preventScroll: true });
    return () => {
      if (prev && document.contains(prev) && typeof prev.focus === 'function') prev.focus({ preventScroll: true });
    };
  }, []);

  const canPan = natW * view.zoom > vp.w + 0.5 || natH * view.zoom > vp.h + 0.5;

  const onStagePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (!canPan) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, tx: viewRef.current.tx, ty: viewRef.current.ty };
    setDragging(true);
  };
  const onStagePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    const cur = viewRef.current;
    const next = panViewerBy({ zoom: cur.zoom, tx: d.tx, ty: d.ty }, e.clientX - d.x, e.clientY - d.y, vp.w, vp.h, natW, natH);
    commit({ ...next, fit: false });
  };
  const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (drag.current?.id !== e.pointerId) return;
    drag.current = null;
    setDragging(false);
    if (e.currentTarget.hasPointerCapture?.(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  };
  const onStageDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const el = stageRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const cur = viewRef.current;
    if (cur.fit) zoomAt(clampViewerZoom(Math.max(1, cur.zoom * 2)), e.clientX - rect.left, e.clientY - rect.top, false);
    else fitView();
  };

  const pct = Math.round(view.zoom * 100);
  const isVector = !!vector;
  const badge = isVector ? '规则矢量图' : req.engine === 'image' ? '生图模型' : '图片';
  const note = req.note?.trim() || (isVector ? '矢量图 · 放大后文字与线条保持清晰' : req.engine === 'image' ? '生图模型图片 · 放大清晰度受原图分辨率限制' : '');

  return (
    <div
      className="choice-backdrop fig-viewer-backdrop"
      role="presentation"
      onPointerDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div ref={dialogRef} className="fig-viewer" role="dialog" aria-modal="true" aria-label={`${req.title} · 放大查看`} tabIndex={-1}>
        <header className="fig-viewer-head">
          <div className="fig-viewer-title">
            <span>{req.title}</span>
            <span
              className={`fig-viewer-badge ${isVector ? 'is-vector' : ''}`}
              title={isVector ? '由绘图描述实时重绘，放大后文字与线条仍保持清晰' : '位图图片，放大清晰度受原始像素限制'}
            >
              {badge}
            </span>
          </div>
          <span className="fig-viewer-hint">滚轮缩放 · 拖动平移 · 双击切换 · Esc 关闭</span>
          <button type="button" className="icon-btn fig-viewer-close" aria-label="关闭放大查看" title="关闭（Esc）" onClick={onClose}>
            <Icon name="close" size={18} />
          </button>
        </header>
        <div
          ref={stageRef}
          className={`fig-viewer-stage ${dragging ? 'is-dragging' : canPan ? 'can-pan' : ''}`}
          onPointerDown={onStagePointerDown}
          onPointerMove={onStagePointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onDoubleClick={onStageDoubleClick}
        >
          {vector ? (
            <div
              className="fig-viewer-content"
              style={{
                width: natW * view.zoom,
                height: natH * view.zoom,
                transform: `translate(${view.tx}px, ${view.ty}px)`,
                visibility: vp.w > 0 ? 'visible' : 'hidden',
              }}
            >
              <div className="fig-viewer-svg" dangerouslySetInnerHTML={{ __html: vector.svg }} />
            </div>
          ) : rasterSource ? (
            <div
              className="fig-viewer-content"
              style={{
                width: natW * view.zoom,
                height: natH * view.zoom,
                transform: `translate(${view.tx}px, ${view.ty}px)`,
                visibility: vp.w > 0 ? 'visible' : 'hidden',
              }}
            >
              <canvas ref={canvasRef} className="fig-viewer-raster" width={natW} height={natH} />
            </div>
          ) : asset?.state === 'loading' ? (
            <div className="fig-viewer-state">
              <span className="spinner" /> 正在读取图片…
            </div>
          ) : (
            <div className="fig-viewer-state">图片无法从本机读取</div>
          )}
        </div>
        <footer className="fig-viewer-foot">
          <div className="fig-viewer-controls">
            <button type="button" className="fig-viewer-btn" onClick={() => zoomStep(-1)} disabled={view.zoom <= VIEWER_MIN_ZOOM + 0.005} title="缩小（-）" aria-label="缩小">
              <Icon name="minus" size={16} />
            </button>
            <button type="button" className="fig-viewer-pct" onClick={() => zoomAt(1, vp.w / 2, vp.h / 2, false)} title="恢复到 100% 原始比例（1）">
              {pct}%
            </button>
            <button type="button" className="fig-viewer-btn" onClick={() => zoomStep(1)} disabled={view.zoom >= VIEWER_MAX_ZOOM - 0.005} title="放大（+）" aria-label="放大">
              <Icon name="plus" size={16} />
            </button>
            <span className="fig-viewer-sep" />
            <button type="button" className={`fig-viewer-btn is-text ${view.fit ? 'is-on' : ''}`} onClick={fitView} title="适应窗口（0）">
              适应窗口
            </button>
            <button type="button" className={`fig-viewer-btn is-text ${!view.fit && Math.abs(view.zoom - 1) < 0.005 ? 'is-on' : ''}`} onClick={() => zoomAt(1, vp.w / 2, vp.h / 2, false)} title="原始大小 100%（1）">
              1:1
            </button>
          </div>
          {note && (
            <span className="fig-viewer-note" title={note}>
              {note}
            </span>
          )}
        </footer>
      </div>
    </div>
  );
}
