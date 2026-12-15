/**
 * 한 턴의 행동(도구 호출) 목록 — agent_events 의 tool_use 와 그 뒤 tool_result/tool_error 를 차례로 짝지어
 * 시작·끝 시각과 성공 여부를 만든다(도구 결과는 호출 순서대로 온다). 화면 「생각 중」 카드·끝난 턴 요약에 쓴다.
 */
import type { TurnStep } from '../../shared/types.ts';
import type { Store } from '../store.ts';

export function turnSteps(store: Store, agentId: string, sinceIso: string): TurnStep[] {
  const rows = store.db.prepare("SELECT kind, name, created_at FROM agent_events WHERE agent_id = ? AND created_at >= ? AND kind IN ('tool_use', 'tool_result', 'tool_error') ORDER BY id").all(agentId, sinceIso) as { kind: string; name: string | null; created_at: string }[];
  const steps: TurnStep[] = [];
  const open: TurnStep[] = [];
  for (const r of rows) {
    if (r.kind === 'tool_use') {
      const s: TurnStep = { tool: r.name ?? '?', at: r.created_at, end: null, ok: null };
      open.push(s);
      // 진행 알림(report_progress)은 카드 맨 위 「지금 하는 일」로 보이므로 행동 목록엔 넣지 않는다(짝 맞추기엔 남김)
      if (!/__report_progress$/.test(s.tool)) steps.push(s);
      continue;
    }
    const s = open.shift();
    if (s) { s.end = r.created_at; s.ok = r.kind === 'tool_result'; }
  }
  return steps;
}
