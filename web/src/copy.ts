/**
 * 앱 전체 공통 복사.
 * 1) navigator.clipboard (보안 컨텍스트: https·localhost)
 * 2) 없거나 막히면 예전 방식(textarea + execCommand('copy')) — 휴대폰 Tailscale http 등
 * 3) 그래도 실패하면 「복사 실패 — 직접 선택해 복사」 + 그 값을 선택해 둔다
 * 빈 값은 복사하지 않는다.
 */
import { t } from './i18n.ts';
import { toast } from './store.ts';

import { copyText, type CopyResult } from './copyCore.ts';
export { copyText, type CopyResult };

/** 화면에서 남겨 둔 값을 직접 고를 수 있게 선택 */
function selectEl(el: Element | null | undefined): void {
  if (!el) return;
  try {
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) { el.focus(); el.select(); return; }
    const r = document.createRange(); r.selectNodeContents(el);
    const s = getSelection(); s?.removeAllRanges(); s?.addRange(r);
  } catch { /* 고르기 못 해도 그만 */ }
}

/** 복사 + 토스트. 실패하면 값(또는 그 값을 보여 주는 요소)을 선택해 둔다 */
export async function copyWithToast(text: string | null | undefined, o: { ok?: string; select?: Element | null } = {}): Promise<CopyResult> {
  const r = await copyText(text);
  if (r === 'ok') toast(o.ok ?? t('복사했습니다'), 'good');
  else if (r === 'empty') toast(t('복사할 내용이 없습니다'), 'info');
  else { selectEl(o.select); toast(t('복사 실패 — 직접 선택해 복사하세요'), 'crit'); }
  return r;
}
