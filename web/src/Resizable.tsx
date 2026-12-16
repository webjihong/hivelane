/**
 * 떠 있는 창·패널의 크기·위치(공통 부품) — 네 변·네 모서리 크기 손잡이 + 머리 막대로 끌어 옮기기(가장자리 스냅).
 * 위치는 화면 오른쪽·아래에서의 거리(right·bottom)로 다룬다. 끄는 동안 apply(지오메트리)로 바로 반영, 놓으면 onSave.
 * 휴대폰 폭에서는 CSS 로 손잡이를 숨긴다(.rz).
 */
import { t } from './i18n.ts';

export interface Geo { right: number; bottom: number; w: number; h: number }
export interface SizeLimits { minW: number; minH: number; maxW: number; maxH: number }
/** 최소 420×200, 최대 화면 폭 90%·높이 85% */
export const limits = (): SizeLimits => ({ minW: 420, minH: 200, maxW: Math.round(window.innerWidth * 0.9), maxH: Math.round(window.innerHeight * 0.85) });
export const clampSize = (w: number | null, h: number | null, l: SizeLimits = limits()): { w: number | null; h: number | null } => ({
  w: w == null ? null : Math.round(Math.min(l.maxW, Math.max(l.minW, w))),
  h: h == null ? null : Math.round(Math.min(l.maxH, Math.max(l.minH, h))),
});
/** 화면 안으로(그리고 가장자리 가까우면 붙이기) */
export const SNAP = 20;
export function fitGeo(g: Geo, vw: number, vh: number, snap = 0): Geo {
  let right = Math.min(Math.max(0, g.right), Math.max(0, vw - g.w));
  let bottom = Math.min(Math.max(0, g.bottom), Math.max(0, vh - g.h));
  if (snap) {
    if (right < snap) right = 0; else if (vw - g.w - right < snap) right = Math.max(0, vw - g.w);
    if (bottom < snap) bottom = 0; else if (vh - g.h - bottom < snap) bottom = Math.max(0, vh - g.h);
  }
  return { ...g, right: Math.round(right), bottom: Math.round(bottom) };
}

type Dir = 'l' | 'r' | 't' | 'b' | 'tl' | 'tr' | 'bl' | 'br';
const CURSOR: Record<Dir, string> = { l: 'ew', r: 'ew', t: 'ns', b: 'ns', tl: 'nwse', br: 'nwse', tr: 'nesw', bl: 'nesw' };

/** 손잡이 방향 → 새 지오메트리(순수 함수 · 테스트용). dx·dy 는 포인터 이동량 */
export function resizeGeo(g0: Geo, dir: Dir, dx: number, dy: number, l: SizeLimits): Geo {
  let { right, bottom, w, h } = g0;
  if (dir.includes('l')) w = g0.w - dx;
  if (dir.includes('r')) w = g0.w + dx;
  if (dir.includes('t')) h = g0.h - dy;
  if (dir.includes('b')) h = g0.h + dy;
  w = Math.round(Math.min(l.maxW, Math.max(l.minW, w)));
  h = Math.round(Math.min(l.maxH, Math.max(l.minH, h)));
  // 오른쪽·아래 변을 끌면 그쪽 거리가 줄어든다(왼쪽·위 변은 반대쪽이 고정)
  if (dir.includes('r')) right = Math.max(0, g0.right - (w - g0.w));
  if (dir.includes('b')) bottom = Math.max(0, g0.bottom - (h - g0.h));
  return { right, bottom, w, h };
}

/** 포인터 끌기 공통: 놓을 때까지 move(dx, dy), 끝나면 done */
function drag(e: React.PointerEvent<HTMLElement>, cursor: string, move: (dx: number, dy: number) => void, done: () => void): void {
  const el = e.currentTarget;
  el.setPointerCapture(e.pointerId);
  const sx = e.clientX; const sy = e.clientY;
  document.body.style.setProperty('--drag-cursor', cursor);
  document.body.classList.add('rz-dragging');
  const mv = (ev: PointerEvent) => move(ev.clientX - sx, ev.clientY - sy);
  const up = () => { el.removeEventListener('pointermove', mv); el.removeEventListener('pointerup', up); el.removeEventListener('pointercancel', up); document.body.classList.remove('rz-dragging'); done(); };
  el.addEventListener('pointermove', mv); el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up);
}

/** 네 변·네 모서리 크기 손잡이 */
export function ResizeHandles({ geo, apply, onSave, onReset }: { geo: () => Geo; apply: (g: Geo) => void; onSave: (g: Geo) => void; onReset: () => void }) {
  const start = (e: React.PointerEvent<HTMLDivElement>, dir: Dir) => {
    if (e.button !== 0) return;
    e.preventDefault(); e.stopPropagation();
    const g0 = geo(); const l = limits();
    let g = g0;
    drag(e, `${CURSOR[dir]}-resize`, (dx, dy) => { g = resizeGeo(g0, dir, dx, dy, l); apply(g); }, () => onSave(g));
  };
  const tip = t('끌어서 크기 조절 · 두 번 누르면 기본 크기');
  return (
    <>
      {(['l', 'r', 't', 'b', 'tl', 'tr', 'bl', 'br'] as Dir[]).map((d) => (
        <div key={d} className={`rz rz-${d}`} role={d.length === 1 ? 'separator' : undefined} aria-orientation={d.length === 1 ? (d === 'l' || d === 'r' ? 'vertical' : 'horizontal') : undefined}
          aria-label={d.length === 1 ? (d === 'l' || d === 'r' ? t('너비 조절') : t('높이 조절')) : t('크기 조절')} title={tip} onPointerDown={(e) => start(e, d)} onDoubleClick={onReset} />
      ))}
    </>
  );
}

/** 머리 막대로 끌어 옮기기(버튼 위에서는 시작 안 함 · 화면 밖으로 못 나감 · 가장자리 가까우면 붙음) */
export function startMove(e: React.PointerEvent<HTMLElement>, geo: () => Geo, apply: (g: Geo) => void, onSave: (g: Geo) => void): void {
  if (e.button !== 0 || (e.target as HTMLElement).closest('button, a, input, textarea, select')) return;
  e.preventDefault();
  const g0 = geo();
  let g = g0;
  drag(e, 'move', (dx, dy) => { g = fitGeo({ ...g0, right: g0.right - dx, bottom: g0.bottom - dy }, window.innerWidth, window.innerHeight, SNAP); apply(g); }, () => onSave(g));
}
