/**
 * AI 탭(총괄 대화·팀 채널)에서 입력칸 밖에 있을 때 아무 글자나 치면 대화 입력창으로 — 그 글자부터 들어가게.
 * keydown 에서 포커스만 옮기고 기본 동작은 막지 않는다(글자·한글 조합이 새 입력창으로 이어진다 · 첫 글자 누락·자모 깨짐 없음).
 * 예외: 이미 다른 입력칸·터미널 · 글자를 고른 중 · ⌘/Ctrl/⌥ 조합 · 창(대화 상자)이 떠 있음 · 글자가 아닌 키.
 */
import { typingTarget } from './shortcuts.ts';

/** 이 키를 입력창으로 넘길지(순수 함수 · 테스트용) */
export function shouldRedirect(e: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'isComposing' | 'keyCode'>, ctx: { typing: boolean; selection: boolean; dialog: boolean; aiScreen: boolean }): boolean {
  if (!ctx.aiScreen || ctx.typing || ctx.selection || ctx.dialog) return false;
  if (e.metaKey || e.ctrlKey || e.altKey) return false;
  // 한글 등 조합 시작(Process / 229)도 넘긴다 — 포커스가 바뀐 입력창에서 조합이 이어진다
  if (e.key === 'Process' || e.keyCode === 229) return true;
  if (e.key === '?' ) return false; // 단축키 도움말
  return e.key.length === 1 && e.key !== ' ';
}

/** 앱 전역에서 한 번 부른다. aiScreen: 지금 화면이 총괄 대화·팀 채널인가 */
export function redirectTyping(e: KeyboardEvent, aiScreen: boolean): boolean {
  const el = document.querySelector<HTMLTextAreaElement>('textarea[data-type-target]');
  if (!el || el.disabled || !el.offsetParent) return false;
  const sel = getSelection();
  const ok = shouldRedirect(e, { aiScreen, typing: !!typingTarget(document.activeElement), selection: !!sel && !sel.isCollapsed && !!sel.toString(), dialog: !!document.querySelector('[role="dialog"]') });
  if (!ok) return false;
  el.focus();
  const n = el.value.length;
  el.setSelectionRange(n, n);
  return true;
}
