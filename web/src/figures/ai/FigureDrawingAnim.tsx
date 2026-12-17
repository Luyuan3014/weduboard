// AI 生图等待动效：通用画布光感扫描 + 抽象构图框呼吸动画（不预设任何学科图形，避免误导）。
import { useEffect, useState } from 'react';

export function FigureDrawingAnim({
  message,
  onStop,
  compact = false,
  engine = 'spec',
}: {
  message?: string;
  onStop?: () => void;
  compact?: boolean;
  engine?: 'spec' | 'image';
}) {
  const [elapsedMs, setElapsedMs] = useState(0);

  useEffect(() => {
    const t0 = performance.now();
    const id = window.setInterval(() => setElapsedMs(performance.now() - t0), 250);
    return () => window.clearInterval(id);
  }, []);

  const sec = (elapsedMs / 1000).toFixed(1);

  return (
    <div className={`fig-anim-card ${compact ? 'is-compact' : ''} ${engine === 'image' ? 'is-image-mode' : ''}`}>
      <div className="fig-anim-stage" aria-hidden="true">
        <div className="fig-anim-aurora a1" />
        <div className="fig-anim-aurora a2" />
        <div className="fig-anim-scan" />
        <div className="fig-anim-frame">
          <div className="fig-anim-corners">
            <span className="c tl" />
            <span className="c tr" />
            <span className="c bl" />
            <span className="c br" />
          </div>
          <div className="fig-anim-emblem">
            <svg className="fig-anim-icon" viewBox="0 0 64 64" fill="none">
              {/* 柔和的抽象星芒与环轨，不带任何数学坐标或几何题元素 */}
              <circle className="fig-anim-orbit" cx="32" cy="32" r="22" />
              <circle className="fig-anim-orbit-dot" cx="32" cy="10" r="2.6" />
              <path
                className="fig-anim-star"
                d="M32 16 C33.8 25.2 38.8 30.2 48 32 C38.8 33.8 33.8 38.8 32 48 C30.2 38.8 25.2 33.8 16 32 C25.2 30.2 30.2 25.2 32 16 Z"
              />
              <circle className="fig-anim-spark s1" cx="49" cy="17" r="2" />
              <circle className="fig-anim-spark s2" cx="15" cy="46" r="1.7" />
            </svg>
          </div>
          <div className="fig-anim-bars">
            <span className="b b1" />
            <span className="b b2" />
            <span className="b b3" />
          </div>
        </div>
      </div>
      <div className="fig-anim-foot">
        <span className="spinner" />
        <div className="fig-anim-info">
          <strong role="status">{message || '正在准备绘图请求…'}</strong>
          <small>
            {engine === 'image' ? '生图模型直接绘制' : '规则绘图'} · 已耗时 {sec}s
          </small>
        </div>
        {onStop && (
          <button type="button" className="btn-plain btn-sm" onClick={onStop}>
            停止
          </button>
        )}
      </div>
    </div>
  );
}
