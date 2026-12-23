/**
 * 턴 실패가 「로그인이 풀림」인가 — 네트워크·서버 오류와 가린다.
 * - sure: 다시 로그인해야만 풀리는 문구(실측: 「Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login`…」)
 * - maybe: 인증 거절이지만 일시적일 수 있음(401 · 토큰 갱신 겹침) → 부르는 쪽이 로그인 상태를 확인한다
 * - no: 그 밖(네트워크·5xx·한도·과부하 등). 인증 문구가 섞여 있어도 네트워크 문제로 보이면 no
 */
const NETWORK = /ECONN|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|EPIPE|ENETUNREACH|fetch failed|network|socket hang up|connection (error|refused|reset|closed)|unable to connect|timed?[ -]?out|overloaded|rate.?limit|\b(429|5\d\d)\b|temporarily|unavailable|internal server error/i;
const SURE = /login reached its time limit|cannot be renewed|claude auth login|run \/login|not logged in|token (has been |was |is )?revoked|invalid_grant|(sign|log) ?in again/i;
const MAYBE = /failed to authenticate|authentication_(error|failed)|\b401\b|unauthori[sz]ed|token has expired/i;

export function authVerdict(error: string | null | undefined, flagged = false): 'sure' | 'maybe' | 'no' {
  const s = error ?? '';
  if (NETWORK.test(s)) return 'no';
  if (SURE.test(s)) return 'sure';
  return flagged || MAYBE.test(s) ? 'maybe' : 'no';
}
