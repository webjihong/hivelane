/**
 * 떠 있는 패널의 크기 손잡이(공통 부품) — 왼쪽 가장자리(너비) · 위쪽 가장자리(높이) · 왼쪽 위 모서리(둘 다).
 * 오른쪽 아래에 붙은 패널용(왼쪽·위로 끌면 커짐). 끄는 동안 target 요소의 CSS 변수(--w/--h 이름은 지정)를 바로 바꿔 실시간 반영,
 * 놓으면 onSave(너비, 높이). 두 번 누르면 onReset. 휴대폰 폭에서는 CSS 로 숨긴다(.rz).
 */
import { t } from './i18n.ts';

export interface SizeLimits { minW: number; minH: number; maxW: number; maxH: number }
/** 최소 420×200, 최대 화면 폭 90%·높이 85% */
export const limits = (): SizeLimits => ({ minW: 420, minH: 200, maxW: Math.round(window.innerWidth * 0.9), maxH: Math.round(window.innerHeight * 0.85) });
export const clampSize = (w: number | null, h: number | null, l: SizeLimits = limits()): { w: number | null; h: number | null } => ({
  w: w == null ? null : Math.round(Math.min(l.maxW, Math.max(l.minW, w))),
  h: h == null ? null : Math.round(Math.min(l.maxH, Math.max(l.minH, h))),
});

export function ResizeHandles({ target, wVar, hVar, onSave, onReset }: {
  /** 크기를 재고 변수를 바꿀 요소 찾기(손잡이 요소에서) */
  target: (handle: HTMLElement) => { varEl: HTMLElement; box: HTMLElement } | null;
  wVar: string; hVar: string;
  onSave: (w: number | null, h: number | null) => void;
  onReset: () => void;
}) {
  const start = (e: React.PointerEvent<HTMLDivElement>, dir: 'w' | 'h' | 'wh') => {
    if (e.button !== 0) return;
    const el = e.currentTarget;
    const tg = target(el);
    if (!tg) return;
    e.preventDefault();
    el.setPointerCapture(e.pointerId);
    const r = tg.box.getBoundingClientRect();
    const sx = e.clientX; const sy = e.clientY;
    let w: number | null = dir === 'h' ? null : r.width;
    let h: number | null = dir === 'w' ? null : r.height;
    document.body.classList.add(`rz-dragging-${dir}`);
    const move = (ev: PointerEvent) => {
      const c = clampSize(dir === 'h' ? null : r.width + (sx - ev.clientX), dir === 'w' ? null : r.height + (sy - ev.clientY));
      w = c.w; h = c.h;
      if (w != null) tg.varEl.style.setProperty(wVar, `${w}px`);
      if (h != null) tg.varEl.style.setProperty(hVar, `${h}px`);
    };
    const up = () => {
      el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up); el.removeEventListener('pointercancel', up);
      document.body.classList.remove(`rz-dragging-${dir}`);
      onSave(w, h);
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  };
  const tip = t('끌어서 크기 조절 · 두 번 누르면 기본 크기');
  return (
    <>
      <div className="rz rz-l" role="separator" aria-orientation="vertical" aria-label={t('너비 조절')} title={tip} onPointerDown={(e) => start(e, 'w')} onDoubleClick={onReset} />
      <div className="rz rz-t" role="separator" aria-orientation="horizontal" aria-label={t('높이 조절')} title={tip} onPointerDown={(e) => start(e, 'h')} onDoubleClick={onReset} />
      <div className="rz rz-tl" aria-label={t('크기 조절')} title={tip} onPointerDown={(e) => start(e, 'wh')} onDoubleClick={onReset} />
    </>
  );
}
