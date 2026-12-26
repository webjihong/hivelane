/**
 * 새 턴을 시작해도 되나 — 재시작을 기다리며 「새 턴 멈춤」을 켰거나, 막 다시 뜬 서버가 아직 정상 확인을 못 받았으면 멈춘다.
 * 총괄(po/agent.ts)과 팀 루프(teams/orchestrator.ts)가 새 턴 바로 앞에서 본다.
 */
export const restartGate = {
  /** 새 턴을 시작하지 않는다(지금 턴은 끝까지 간다) */
  hold: false,
  /** 방금 다시 떠서 정상 확인을 기다리는 중 — 변경 요청도 받지 않는다(되돌리면 사라지므로) */
  booting: false,
};
