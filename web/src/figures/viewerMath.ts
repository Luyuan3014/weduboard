// 题图放大查看的纯缩放/平移计算（不依赖 DOM，可在 Node 下验证）。
export const VIEWER_MIN_ZOOM = 0.25;
export const VIEWER_MAX_ZOOM = 6;
export const VIEWER_ZOOM_STOPS = [0.25, 0.33, 0.5, 0.67, 0.75, 1, 1.25, 1.5, 2, 2.5, 3, 4, 5, 6] as const;

export interface ViewerView {
  zoom: number;
  tx: number;
  ty: number;
}

export function clampViewerZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1;
  return Math.min(VIEWER_MAX_ZOOM, Math.max(VIEWER_MIN_ZOOM, zoom));
}

/** 让整张图完整落在视口内（四周留 pad 像素边距）的缩放比例。 */
export function fitViewerZoom(vw: number, vh: number, natW: number, natH: number, pad = 24): number {
  if (!(vw > 0 && vh > 0 && natW > 0 && natH > 0)) return 1;
  const availW = Math.max(1, vw - pad * 2);
  const availH = Math.max(1, vh - pad * 2);
  return clampViewerZoom(Math.min(availW / natW, availH / natH));
}

/** 按预设档位步进放大/缩小；到达边界时停在最大/最小档。 */
export function stepViewerZoom(current: number, dir: 1 | -1): number {
  const z = clampViewerZoom(current);
  const eps = 0.005;
  if (dir > 0) {
    const next = VIEWER_ZOOM_STOPS.find((s) => s > z + eps);
    return next ?? VIEWER_MAX_ZOOM;
  }
  const prev = [...VIEWER_ZOOM_STOPS].reverse().find((s) => s < z - eps);
  return prev ?? VIEWER_MIN_ZOOM;
}

/** 限制平移范围：图比视口小时居中；比视口大时不露出视口外的空白。 */
export function clampViewerPan(view: ViewerView, vw: number, vh: number, natW: number, natH: number): ViewerView {
  const rw = natW * view.zoom;
  const rh = natH * view.zoom;
  const tx = rw <= vw + 0.5 ? (vw - rw) / 2 : Math.min(0, Math.max(vw - rw, view.tx));
  const ty = rh <= vh + 0.5 ? (vh - rh) / 2 : Math.min(0, Math.max(vh - rh, view.ty));
  return { zoom: view.zoom, tx, ty };
}

/** 以视口内 (ax, ay) 为锚点缩放：锚点下的图像内容保持不动。 */
export function zoomViewerAt(view: ViewerView, nextZoom: number, ax: number, ay: number, vw: number, vh: number, natW: number, natH: number): ViewerView {
  const z0 = clampViewerZoom(view.zoom);
  const z1 = clampViewerZoom(nextZoom);
  const k = z1 / z0;
  return clampViewerPan({ zoom: z1, tx: ax - (ax - view.tx) * k, ty: ay - (ay - view.ty) * k }, vw, vh, natW, natH);
}

export function panViewerBy(view: ViewerView, dx: number, dy: number, vw: number, vh: number, natW: number, natH: number): ViewerView {
  return clampViewerPan({ zoom: view.zoom, tx: view.tx + dx, ty: view.ty + dy }, vw, vh, natW, natH);
}
