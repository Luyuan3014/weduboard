// 在 DOM 中显示一张题图（资源来自本机 assets 库，经内存缓存解码，不生成长期 object URL）。
import { useEffect, useRef, useSyncExternalStore } from 'react';
import type { AiFigureMeta } from '../ai/types';
import { assetsVersion, getImageSource, subscribeAssets } from '../images/assets';
import { Icon } from '../ui/icons';
import type { FigureSpec } from './ai/dsl';
import { openFigureViewer } from './FigureViewer';
import { normalizeFigureScale } from './model';

interface Props {
  assetId: string;
  width: number;
  height: number;
  /** 显示的最大高度（CSS px） */
  maxH?: number;
  /** 题图显示缩放比例（0.4–1.6，默认 1） */
  scale?: number;
  className?: string;
  label?: string;
  /** AI 生图元数据：规则矢量图可用 spec 现场重绘，放大后仍清晰 */
  ai?: AiFigureMeta;
  /** 解析图增补自题图时，用于还原底图的题图描述 */
  stemSpec?: FigureSpec;
  /** 是否显示「放大」按钮（默认显示；嵌在整块可点击按钮里的缩略图可关闭） */
  zoomable?: boolean;
  /** 点击图片本身也放大（卡片里图片参与拖动，默认只用按钮） */
  clickToZoom?: boolean;
}

export function FigureImage({ assetId, width, height, maxH = 260, scale, className, label = '题图', ai, stemSpec, zoomable = true, clickToZoom = false }: Props) {
  useSyncExternalStore(subscribeAssets, assetsVersion);
  const ref = useRef<HTMLCanvasElement>(null);
  const st = getImageSource(assetId);
  useEffect(() => {
    const c = ref.current;
    if (!c || st.state !== 'ready' || !st.source) return;
    const sw = (st.source as { width: number }).width || width;
    const sh = (st.source as { height: number }).height || height;
    c.width = sw;
    c.height = sh;
    const ctx = c.getContext('2d');
    if (!ctx) return;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, sw, sh);
    ctx.drawImage(st.source, 0, 0, sw, sh);
  }, [st.state, st.source, width, height]);

  const ratio = width > 0 && height > 0 ? width / height : 4 / 3;
  const s = normalizeFigureScale(scale);
  const scaledMaxH = Math.round(maxH * s);
  const maxWidth = s < 1 ? `min(${Math.round(scaledMaxH * ratio)}px, ${Math.round(s * 100)}%)` : `${Math.round(scaledMaxH * ratio)}px`;
  const spec = ai?.engine === 'image' ? undefined : ai?.spec;
  const ready = st.state === 'ready';
  const open = () => openFigureViewer({ title: label, spec, stemSpec, assetId, engine: ai?.engine, width, height, note: ai?.summary });

  if (st.state === 'missing' || st.state === 'error')
    return (
      <div className={`figure-box is-missing ${className ?? ''}`} role="img" aria-label={`${label}无法读取`}>
        {label}无法从本机读取{st.state === 'error' ? '（稍后会自动重试）' : '（可能已被清理，请重新挂图）'}
      </div>
    );
  return (
    <div className={`figure-box ${className ?? ''}`} style={{ maxWidth }}>
      {st.state === 'loading' && <span className="muted small">正在读取{label}…</span>}
      <canvas
        ref={ref}
        role="img"
        aria-label={label}
        title={clickToZoom && ready ? '点击放大查看细节' : undefined}
        onClick={clickToZoom && ready ? (e) => { e.stopPropagation(); open(); } : undefined}
        style={{
          display: ready ? 'block' : 'none',
          width: '100%',
          aspectRatio: String(ratio),
          cursor: clickToZoom && ready ? 'zoom-in' : undefined,
        }}
      />
      {zoomable && ready && (
        <button
          type="button"
          className="fig-zoom-btn"
          title={`放大查看${label}细节`}
          aria-label={`放大查看${label}细节`}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => { e.stopPropagation(); open(); }}
        >
          <Icon name="zoom" size={13} />
          {maxH >= 120 && <span>放大</span>}
        </button>
      )}
    </div>
  );
}
