/**
 * 비용($) 표시 켬/끔(설정 showCost) — 구독(Pro·Max) 로그인이면 「API 환산 $」가 실제 청구가 아니라 의미가 적다.
 * 서버 쪽에서는 지시서(보고·예상에 $ 를 쓸지)·과거 실측 근거 글·총괄이 보는 팀 줄에 쓴다. 예산 상한 계산은 그대로.
 */
let getter: () => boolean = () => true;
/** 서버가 시작할 때 설정에서 읽게 연결한다 */
export function setCostShown(fn: () => boolean): void { getter = fn; }
export function costShown(): boolean { try { return getter(); } catch { return true; } }

/**
 * 처음 한 번 기본값 정하기: API 키 계정이 하나라도 있으면 켬, 모두 구독 로그인이면 끔.
 * 로그인 방식(claude auth status 의 authMethod)을 모르면(아직 안 읽힘) null — 다음에 다시 본다.
 */
export function decideShowCost(methods: (string | null | undefined)[], envApiKey: boolean): boolean | null {
  if (envApiKey) return true;
  const known = methods.filter((m): m is string => !!m);
  if (!known.length) return null;
  return known.some((m) => /api|console|key/i.test(m));
}
