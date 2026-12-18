// 线性图标（24×24，描边），保持克制统一。
const P: Record<string, string> = {
  pen: 'M4 20l4-1 11-11-3-3L5 16l-1 4zM14 6l3 3',
  eraser: 'M8 20h12M5.5 14.5l7-7a2 2 0 012.8 0l2.2 2.2a2 2 0 010 2.8L11 19H8l-2.5-2.5a1.4 1.4 0 010-2z',
  select: 'M6 4l12 7-5.5 1.5L10 18 6 4z',
  lasso: 'M12 5c4.4 0 8 2 8 4.5S16.4 14 12 14 4 12 4 9.5 7.6 5 12 5zM7 13c-1 1.5-.5 3 1 3.5s1.5 2 .5 3.5',
  line: 'M5 19L19 5',
  arrow: 'M5 19L19 5M10 5h9v9',
  rect: 'M4.5 6.5h15v11h-15z',
  ellipse: 'M12 6c4.4 0 8 2.7 8 6s-3.6 6-8 6-8-2.7-8-6 3.6-6 8-6z',
  text: 'M5 6h14M12 6v13M9 19h6',
  hand: 'M8 12V6.5a1.5 1.5 0 013 0V11m0-5.5V5a1.5 1.5 0 013 0v6m0-4.5a1.5 1.5 0 013 0V14c0 3.5-2.5 6-6 6h-1c-2.2 0-3.6-1-4.8-2.6L5 13.8a1.5 1.5 0 012.4-1.8L8 12.8',
  undo: 'M9 7L5 11l4 4M5 11h9a5 5 0 010 10h-2',
  redo: 'M15 7l4 4-4 4M19 11h-9a5 5 0 000 10h2',
  menu: 'M5 12h.01M12 12h.01M19 12h.01',
  present: 'M4 5h16v11H4zM12 16v4M8 20h8',
  exit: 'M15 5h4v14h-4M10 8l-4 4 4 4M6 12h10',
  plus: 'M12 5v14M5 12h14',
  minus: 'M5 12h14',
  close: 'M6 6l12 12M18 6L6 18',
  spark: 'M13 3.5L6 13.2h6l-1 7.3 7-9.7h-6l1-7.3z',
  trash: 'M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12',
  image: 'M4 5h16v14H4zM4 16l5-5 4 4 2-2 5 5',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  refresh: 'M19 8a8 8 0 10.8 6M19 4v4h-4',
  edit: 'M4 20h4L19 9l-4-4L4 16v4z',
  link: 'M10 14a4 4 0 005.7 0l3-3a4 4 0 00-5.7-5.7l-1 1M14 10a4 4 0 00-5.7 0l-3 3a4 4 0 005.7 5.7l1-1',
  eye: 'M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12zM12 15a3 3 0 100-6 3 3 0 000 6z',
  zoom: 'M10.5 4.5a6 6 0 100 12 6 6 0 000-12zM15 15l4.5 4.5M10.5 8v5M8 10.5h5',
  history: 'M4 12a8 8 0 108-8 8 8 0 00-6.3 3M4 4v4h4M12 8v4l3 2',
  help: 'M12 21a9 9 0 100-18 9 9 0 000 18zM9.6 9.2a2.5 2.5 0 014.9.6c0 1.7-2.5 2.2-2.5 3.7M12 16.8h.01',
  paper: 'M7 3.5h7l4 4v13H7zM14 3.5v4h4M9.5 11.5h6M9.5 14.5h6M9.5 17.5h4',
  bank: 'M4 6.5C4 5.1 7.6 4 12 4s8 1.1 8 2.5S16.4 9 12 9 4 7.9 4 6.5zM4 6.5v5.5c0 1.4 3.6 2.5 8 2.5s8-1.1 8-2.5V6.5M4 12v5.5C4 18.9 7.6 20 12 20s8-1.1 8-2.5V12',
  mask: 'M4 4h16v16H4zM4 4l16 16M12 4l8 8M4 12l8 8',
  branch: 'M6 4v16M6 12h6a4 4 0 004-4V6M16 6l-2 2M16 6l2 2M6 16h8a3 3 0 013 3v1',
  tree: 'M4 5h6v4H4zM14 10h6v4h-6zM14 17h6v3h-6zM7 9v10h7M7 12h7',
  layout: 'M4 5h6v5H4zM14 5h6v3h-6zM14 11h6v3h-6zM14 17h6v3h-6zM10 7.5h4M10 7.5v5h4M10 12.5v6h4',
  grip: 'M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01',
  more: 'M6 12h.01M12 12h.01M18 12h.01',
  back: 'M15 6l-6 6 6 6',
  chevron: 'M6 9l6 6 6-6',
  download: 'M12 4v11M7 10l5 5 5-5M5 20h14',
  class: 'M3 5h18v11H3zM8 20h8M12 16v4M7 9l3 3 4-4 3 3',
  settings: 'M4 7h10M18 7h2M14 5v4M4 17h4M12 17h8M8 15v4M4 12h12M20 12h0M16 10v4',
  cpu: 'M7 7h10v10H7zM9 4v3M15 4v3M9 17v3M15 17v3M4 9h3M4 15h3M17 9h3M17 15h3',
  shield: 'M12 3.5l7 3v5.5c0 4.5-3 7.5-7 8.5-4-1-7-4-7-8.5V6.5l7-3z',
  chevronRight: 'M9 6l6 6-6 6',
  folder: 'M3.5 6.5a2 2 0 012-2h4.2l2 2h6.8a2 2 0 012 2v9a2 2 0 01-2 2h-13a2 2 0 01-2-2v-11z',
  play: 'M7 5.5l11 6.5-11 6.5v-13z',
  pause: 'M7 5h3.5v14H7zM13.5 5H17v14h-3.5z',
  file: 'M7 3.5h7l4 4v13H7zM14 3.5v4h4',
  tag: 'M4 11V5.5A1.5 1.5 0 015.5 4H11l8.5 8.5a1.5 1.5 0 010 2.1l-4.9 4.9a1.5 1.5 0 01-2.1 0L4 11zM8.5 8.5h.01',
  star: 'M12 3.5l2.6 5.3 5.9.8-4.3 4.1 1 5.8L12 16.7 6.8 19.5l1-5.8-4.3-4.1 5.9-.8L12 3.5z',
  graph: 'M5.5 6.5a2 2 0 100 4 2 2 0 000-4zM18.5 5.5a2 2 0 100 4 2 2 0 000-4zM12 16.5a2 2 0 100 4 2 2 0 000-4zM7.4 8.2l9.2-.6M6.6 10.2l4.4 6.6M17.5 9.2l-4.4 7.6',
  swap: 'M7 8h11M14 4l4 4-4 4M17 16H6M10 12l-4 4 4 4',
  heart: 'M12 20.3l-1.4-1.3C5.6 14.5 2.5 11.7 2.5 8.2A4.7 4.7 0 017.2 3.5c1.6 0 3.1.8 4 2a5.1 5.1 0 014-2 4.7 4.7 0 014.7 4.7c0 3.5-3.1 6.3-8.1 10.8L12 20.3z',
};

export function Icon({ name, size = 20, strokeWidth = 1.7 }: { name: keyof typeof P | string; size?: number; strokeWidth?: number }) {
  const d = P[name] ?? '';
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ display: 'block', flexShrink: 0 }}
      aria-hidden="true"
    >
      <path d={d} />
    </svg>
  );
}
