/** 휴대폰 폭·화면 키보드 — 휴대폰에서만 다르게 보일 때 쓴다 */
import { useEffect, useState } from 'react';

const MOBILE = '(max-width: 760px)';
const isMobile = (): boolean => typeof matchMedia === 'function' && matchMedia(MOBILE).matches;
export function useMobile(): boolean {
  const [m, setM] = useState(isMobile);
  useEffect(() => { const q = matchMedia(MOBILE); const h = () => setM(q.matches); q.addEventListener('change', h); return () => q.removeEventListener('change', h); }, []);
  return m;
}

/** 이만큼 넘게 줄면 화면 키보드로 본다(주소 막대가 접히는 폭보다 크게) */
const KB_MIN = 150;
/** 글 칸에 커서가 있고 보이는 높이가 크게 줄었으면 키보드가 올라온 것 */
export const keyboardUp = (o: { typing: boolean; full: number; seen: number }): boolean => o.typing && o.full - o.seen > KB_MIN;

export function useKeyboard(): boolean {
  const [up, setUp] = useState(false);
  useEffect(() => {
    const vv = window.visualViewport;
    // 브라우저마다 배치 높이까지 줄이거나(안드로이드 일부) 보이는 높이만 줄인다(아이폰) → 이 폭에서 본 가장 큰 높이와 비교
    let width = innerWidth; let full = innerHeight;
    const check = () => {
      if (innerWidth !== width) { width = innerWidth; full = 0; }
      full = Math.max(full, innerHeight);
      const el = document.activeElement;
      const typing = el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && !['button', 'checkbox', 'radio', 'range', 'file'].includes(el.type));
      setUp(keyboardUp({ typing, full, seen: vv ? vv.height * vv.scale : innerHeight }));
    };
    const later = () => setTimeout(check, 0); // focusout 때는 아직 다음 칸이 정해지지 않았다
    check();
    addEventListener('resize', check); vv?.addEventListener('resize', check);
    document.addEventListener('focusin', check); document.addEventListener('focusout', later);
    return () => { removeEventListener('resize', check); vv?.removeEventListener('resize', check); document.removeEventListener('focusin', check); document.removeEventListener('focusout', later); };
  }, []);
  return up;
}

/** 누름인가 — 손가락이 움직였으면(밀기) 아니다. 키보드·보조 기기로 누르면(detail 0) 항상 누름 */
export const isTap = (from: { x: number; y: number } | null, e: { clientX: number; clientY: number; detail: number }): boolean => !from || e.detail === 0 || Math.hypot(e.clientX - from.x, e.clientY - from.y) <= 10;
