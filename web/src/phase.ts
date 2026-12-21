/**
 * 「생각 중」 아래 한 줄 — 지금 무엇을 하고 / 무엇을 기다리는지 정확히 구분한다.
 * 우선순위: 허락 카드 대기 → 무거운 명령 차례 → 답 받음·마무리 대기 → 백그라운드 작업 → 도구 실행 중 → 모델 차례(다음 단계 생각).
 * 옛 서버(phase 없음)는 행동 목록(끝나지 않은 행동·마지막 끝난 시각)으로만 판단한다.
 */
import type { AgentPhase, McpApprovalView, TurnStep } from '../../shared/types.ts';

export type StatusKind = 'approval' | 'heavy' | 'background' | 'finishing' | 'tool' | 'model';
export interface Status { kind: StatusKind; icon: string; title: string; since: number | null; n?: number | null; approvalId?: string; slow?: boolean; after?: boolean }

/** 모델 차례가 이만큼 넘게 이어지면 「응답이 오래 걸립니다」 */
export const SLOW_MS = 5 * 60_000;

const ms = (iso: string | null | undefined): number | null => { const v = iso ? Date.parse(iso) : NaN; return Number.isFinite(v) ? v : null; };
const first = (s: string, n = 70) => { const l = s.split('\n').map((x) => x.trim()).find(Boolean) ?? ''; return l.length > n ? `${l.slice(0, n - 1)}…` : l; };

export function statusOf(o: { phase?: AgentPhase | null; steps?: TurnStep[]; approvals?: McpApprovalView[]; turnSince?: string | null; now: number; stepName?: (s: TurnStep) => string }): Status {
  const { phase, steps = [], approvals = [], now } = o;
  const ap = [...approvals].sort((a, b) => a.created_at.localeCompare(b.created_at))[0];
  if (ap) return { kind: 'approval', icon: '⏳', title: first(`${ap.label} · ${ap.tool.replace(/^mcp__[^_]+__/, '')}${ap.preview ? ` — ${ap.preview}` : ''}`), since: ms(ap.created_at), approvalId: ap.id };
  if (phase?.kind === 'heavy') return { kind: 'heavy', icon: '⏳', title: phase.detail ?? '', since: ms(phase.since), n: phase.n ?? null };
  if (phase?.kind === 'finishing') return { kind: 'finishing', icon: '✅', title: '', since: ms(phase.since), slow: now - (ms(phase.since) ?? now) > 60_000 };
  if (phase?.kind === 'background') return { kind: 'background', icon: '⏳', title: '', since: ms(phase.since), n: phase.n ?? null };
  const running = [...steps].reverse().find((s) => s.end == null);
  if (running && phase?.kind !== 'model') return { kind: 'tool', icon: '▶', title: o.stepName ? o.stepName(running) : running.tool, since: ms(running.at) };
  if (phase?.kind === 'tool' || phase?.kind === 'gate') return { kind: 'tool', icon: '▶', title: phase.detail ?? '', since: ms(phase.since) };
  // 모델 차례: 마지막 행동이 끝난 때부터(없으면 턴 시작·상태 시작)
  const lastEnd = steps.reduce<number | null>((m, s) => { const e = ms(s.end); return e != null && (m == null || e > m) ? e : m; }, null);
  const since = lastEnd ?? ms(phase?.since) ?? ms(o.turnSince);
  return { kind: 'model', icon: '💭', title: '', since, slow: since != null && now - since > SLOW_MS, after: lastEnd != null };
}
