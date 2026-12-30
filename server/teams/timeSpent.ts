/**
 * 「시간을 어디에 썼나」 — 팀이 일(지시 하나)에 쓴 시간을 도구 실행 기록(runs)으로 나눈다.
 * - 첫 파일 수정까지: 일 시작 → 처음 파일을 고친 도구(Edit·Write·파일을 쓰는 Bash) 시작
 * - 넘김: PM 이 팀원에게 맡긴 횟수(Agent·Task·delegate)와 각 넘김의 걸린 시간·첫 움직임까지 지연
 * - 무거운 명령 줄: 무거운 명령이 자리를 기다린 시간
 * - 도구 실행 vs 모델 응답: 팀원별로 도구가 도는 시간, 그 사이(앞 도구 끝 → 다음 도구 시작)를 모델 응답 대기로 본다
 * 팀원별 합이라 여러 명이 함께 일하면 벽시계 시간보다 클 수 있다.
 */
import type { DB } from '../db/index.ts';
import type { TimeSpent } from '../../shared/types.ts';

/** 앞 n개만 남기되, 대개 마지막인 독립 검토는 잘리지 않게 한다 */
export function keepReview(list: TimeSpent['handoff_list'], n: number): TimeSpent['handoff_list'] {
  const last = list.slice(n).filter((h) => h.to === 'review').pop();
  return last ? [...list.slice(0, n - 1), last] : list.slice(0, n);
}
interface RunRow { agent_id: string; tool: string; command: string | null; status: string | null; waited_ms: number; started_at: string; ended_at: string | null }

const HANDOFF = new Set(['Agent', 'Task', 'mcp__hivelane__delegate']);
const EDIT = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
/** 파일을 쓰는 Bash(셸로 고치는 팀원이 많다): sed -i · perl -pi · python 으로 쓰기 · cat/tee > 파일 · git apply · 확장자 있는 파일로 리다이렉트 */
const BASH_WRITE = /\bsed\s+(-[a-zA-Z]*\s+)*-i\b|\bperl\s+-[a-z]*i|\bgit\s+apply\b|\bapply_patch\b|\btee\s+(-a\s+)?[\w./-]+\.\w+|\.write_text\(|open\([^)]*['"][wa]['"]|(?:^|[^0-9&>])>>?\s*['"]?[\w./-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|py|go|rs|java|kt|swift|css|scss|html|yml|yaml|sql|sh|txt|vue)\b/;
const MAX_TOOL_MS = 30 * 60_000;
const MAX_GAP_MS = 10 * 60_000;

export function isEditRun(tool: string, command: string | null): boolean {
  if (EDIT.has(tool)) return true;
  return tool === 'Bash' && !!command && BASH_WRITE.test(command);
}

const ms = (s: string) => Date.parse(s.endsWith('Z') || s.includes('+') ? s : `${s}Z`);
const min = (x: number) => Math.round((x / 60_000) * 10) / 10;

/** 팀 하나의 [from, to] 구간 시간 분해. 기록이 없으면 null */
export function timeSpent(db: DB, teamId: string, from: string, to: string | null = null, now = Date.now()): TimeSpent | null {
  const start = ms(from);
  const end = to ? ms(to) : now;
  const runs = db.prepare('SELECT agent_id, tool, command, status, waited_ms, started_at, ended_at FROM runs WHERE team_id = ? AND started_at >= ? AND started_at <= ? ORDER BY id').all(teamId, from, to ?? new Date(now).toISOString()) as RunRow[];
  if (!runs.length) return null;
  const parents = new Map((db.prepare('SELECT id, parent_agent_id, role_key FROM agents WHERE team_id = ?').all(teamId) as { id: string; parent_agent_id: string | null; role_key: string }[]).map((a) => [a.id, a]));
  const dur = (r: RunRow) => Math.min(MAX_TOOL_MS, Math.max(0, (r.ended_at ? ms(r.ended_at) : Math.min(end, now)) - ms(r.started_at)));

  const firstEdit = runs.find((r) => isEditRun(r.tool, r.command));
  let queue = 0, tool = 0, model = 0;
  const handoffs: TimeSpent['handoff_list'] = [];
  const byAgent = new Map<string, RunRow[]>();
  for (const r of runs) {
    queue += Math.max(0, r.waited_ms);
    if (!byAgent.has(r.agent_id)) byAgent.set(r.agent_id, []);
    byAgent.get(r.agent_id)!.push(r);
    if (HANDOFF.has(r.tool)) {
      const s0 = ms(r.started_at);
      // 넘김 뒤 다른 팀원이 처음 도구를 쓴 때까지 = 팀원이 맥락을 잡고 움직이기까지 걸린 시간
      const next = runs.find((x) => x.agent_id !== r.agent_id && ms(x.started_at) >= s0);
      handoffs.push({ to: (r.status === 'ok' || r.command !== 'review' ? r.command : null) ?? (next ? (parents.get(next.agent_id)?.role_key ?? '?') : '?'), min: min(dur(r)), lag_sec: next ? Math.round((ms(next.started_at) - s0) / 1000) : null });
    } else {
      tool += Math.max(0, dur(r) - Math.max(0, r.waited_ms));
    }
  }
  for (const list of byAgent.values()) {
    let prevEnd: number | null = null;
    for (const r of list) {
      const s0 = ms(r.started_at);
      if (prevEnd != null && s0 > prevEnd) model += Math.min(MAX_GAP_MS, s0 - prevEnd);
      const e = r.ended_at ? ms(r.ended_at) : s0 + dur(r);
      prevEnd = prevEnd == null ? e : Math.max(prevEnd, e);
    }
  }
  return {
    total_min: min(Math.max(0, end - start)),
    first_edit_min: firstEdit ? min(Math.max(0, ms(firstEdit.started_at) - start)) : null,
    handoffs: handoffs.length,
    handoff_min: min(handoffs.reduce((a, h) => a + h.min * 60_000, 0)),
    handoff_lag_min: min(handoffs.reduce((a, h) => a + (h.lag_sec ?? 0) * 1000, 0)),
    handoff_list: keepReview(handoffs, 20),
    queue_min: min(queue),
    tool_min: min(tool),
    model_min: min(model),
    agents: byAgent.size,
  };
}
