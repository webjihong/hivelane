/**
 * 한 턴의 행동(도구 호출) 목록 — agent_events 의 tool_use 와 그 뒤 tool_result/tool_error 를 차례로 짝지어
 * 시작·끝 시각(ms 단위 ISO)과 성공 여부, 표시 제목(기록 첫 줄)·원문(「$ 」 줄, 가림)·오류 첫 줄을 만든다.
 * 화면 「생각 중」 카드·끝난 턴 요약에 쓴다.
 */
import type { TurnStep } from '../../shared/types.ts';
import { redactSecrets } from '../../shared/stepTitle.ts';
import type { Store } from '../store.ts';

/** tool_use 기록 본문 → 제목·원문 */
export function parseStepBody(body: string | null): { title: string | null; detail: string | null } {
  const lines = (body ?? '').split('\n');
  const title = lines[0]?.trim() || null;
  const i = lines.findIndex((l) => l.startsWith('$ '));
  const detail = i >= 0 ? redactSecrets(lines.slice(i).join('\n').slice(2)).slice(0, 400) || null : null;
  return { title: title ? title.slice(0, 120) : null, detail };
}
/** 오류 본문 → 첫 줄(가림 · 짧게) */
export function errLine(body: string | null): string | null {
  const l = (body ?? '').split('\n').map((x) => x.trim()).find(Boolean);
  return l ? redactSecrets(l.replace(/^<tool_use_error>|<\/tool_use_error>$/g, '')).slice(0, 160) : null;
}

export function turnSteps(store: Store, agentId: string, sinceIso: string): TurnStep[] {
  const rows = store.db.prepare("SELECT kind, name, body, created_at FROM agent_events WHERE agent_id = ? AND created_at >= ? AND kind IN ('tool_use', 'tool_result', 'tool_error') ORDER BY id").all(agentId, sinceIso) as { kind: string; name: string | null; body: string | null; created_at: string }[];
  return pairSteps(rows);
}

/** 순수: 기록 줄 → 행동(도구 결과는 호출 순서대로 온다) */
export function pairSteps(rows: { kind: string; name: string | null; body: string | null; created_at: string }[]): TurnStep[] {
  const steps: TurnStep[] = [];
  const open: TurnStep[] = [];
  for (const r of rows) {
    if (r.kind === 'tool_use') {
      const { title, detail } = parseStepBody(r.body);
      const s: TurnStep = { tool: r.name ?? '?', at: r.created_at, end: null, ok: null, title, detail, err: null };
      open.push(s);
      // 진행 알림(report_progress)은 카드 맨 위 「지금 하는 일」로 보이므로 행동 목록엔 넣지 않는다(짝 맞추기엔 남김)
      if (!/__report_progress$/.test(s.tool)) steps.push(s);
      continue;
    }
    const s = open.shift();
    if (s) { s.end = r.created_at; s.ok = r.kind === 'tool_result'; if (!s.ok) s.err = errLine(r.body); }
  }
  return steps;
}
