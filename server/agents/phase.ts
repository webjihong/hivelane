/**
 * 에이전트별 지금 상태(메모리 · 화면 「생각 중」 한 줄) — 실행기가 메인 세션 기준으로 기록하고, 턴이 끝나면 지운다.
 * 저장소·총괄이 함께 읽으므로 실행기와 따로 둔다(순환 import 방지).
 */
import type { AgentPhase } from '../../shared/types.ts';

const PHASES = new Map<string, AgentPhase>();
export const agentPhase = (agentId: string): AgentPhase | null => PHASES.get(agentId) ?? null;
export function setPhase(agentId: string, kind: AgentPhase['kind'] | null, detail?: string | null, n?: number | null): void {
  if (!kind) { PHASES.delete(agentId); return; }
  PHASES.set(agentId, { kind, since: new Date().toISOString(), ...(detail ? { detail } : {}), ...(n != null ? { n } : {}) });
}
