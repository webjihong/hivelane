/**
 * 비용 증분 기록 + 과거 비용 재계산.
 *
 * Claude Code 결과의 total_cost_usd 는 「그 세션의 누적액」이다(세션을 이어갈수록 커진다). 예전엔 턴마다 이 누적액을 통째로 더해
 * 팀·팀원·총괄 비용이 크게 부풀었다(조사: tm-ncsngfbb1 기록 $5,881 vs 실제 약 $252).
 * - 지금부터: 에이전트별로 「세션 id + 마지막 누적액」을 두고 이번 값 − 이전 값만 더한다(세션이 바뀌거나 누적액이 줄면 이번 값 전체).
 * - 과거: 남아 있는 결과 기록(agent_events 'result' 의 $값)으로 같은 규칙을 거꾸로 적용해 다시 계산한다.
 *   원래 값은 cost_recalc 표에 남겨 되돌릴 수 있고, 기록이 정리돼 다시 계산할 수 없는 부분은 note 로 표시한다.
 */
import type { Store } from './store.ts';
import { nowIso } from './util.ts';

/** 같은 세션이면 증분, 세션이 바뀌거나 누적액이 줄면(새 프로세스가 0부터 셈) 이번 값 전체 */
export function costStep(prev: { session: string | null; total: number } | null, session: string | null, total: number): number {
  const t = Math.max(0, Number.isFinite(total) ? total : 0);
  if (!prev || !session || prev.session !== session || t < prev.total) return t;
  return t - prev.total;
}

/** 결과 기록 본문에서 누적액(「누적 $x」 우선, 없으면 첫 「$x」 — 예전 기록은 누적액만 적었다) */
export function parseResultCost(body: string): number | null {
  const m = body.match(/누적 \$([0-9.]+)/) ?? body.match(/total \$([0-9.]+)/) ?? body.match(/\$([0-9]+(?:\.[0-9]+)?)/);
  if (!m) return null;
  const v = Number(m[1]);
  return Number.isFinite(v) ? v : null;
}

/** 누적액 목록 → 턴별 증분(세션 경계는 「값이 줄었을 때」로 본다 — 예전 기록엔 세션 id 가 없다) */
export function deltasOf(values: number[]): number[] {
  const out: number[] = [];
  let prev: number | null = null;
  for (const v of values) { out.push(prev == null || v < prev ? v : v - prev); prev = v; }
  return out;
}

interface Ev { agent_id: string; team_id: string | null; body: string; created_at: string }
export interface RecalcSummary {
  at: string;
  agents: { id: string; team_id: string | null; old: number; new: number; note: string | null }[];
  teams: { id: string; name: string; org_id: string | null; old: number; new: number; note: string | null }[];
  workRuns: { id: number; team_id: string; old: number; new: number; note: string | null }[];
  budgetHits: { id: string; name: string; state: string; budget: number; old: number; new: number }[];
}

const r2 = (n: number) => Math.round(n * 1e6) / 1e6;

/** 과거 비용 다시 계산(한 트랜잭션 · 원래 값 cost_recalc 에 보관). 이미 했으면 null */
export function recalcCosts(store: Store, key = 'cost_recalc:v1'): RecalcSummary | null {
  if (store.getKv<string | null>(key, null)) return null;
  const db = store.db;
  const at = nowIso();
  const evs = db.prepare("SELECT agent_id, team_id, body, created_at FROM agent_events WHERE kind = 'result' ORDER BY id").all() as Ev[];
  const byAgent = new Map<string, Ev[]>();
  for (const e of evs) { const l = byAgent.get(e.agent_id) ?? []; l.push(e); byAgent.set(e.agent_id, l); }
  /** 턴별 증분(팀·시각) — work_runs 다시 계산용 */
  const steps: { agent_id: string; team_id: string | null; at: string; delta: number }[] = [];
  const agents = db.prepare('SELECT id, team_id, cost_usd, session_id, created_at FROM agents').all() as { id: string; team_id: string | null; cost_usd: number; session_id: string | null; created_at: string }[];
  const sum: RecalcSummary = { at, agents: [], teams: [], workRuns: [], budgetHits: [] };
  const keep = db.prepare('INSERT INTO cost_recalc (kind, ref, old, new, note, at) VALUES (?, ?, ?, ?, ?, ?)');
  const teamDiff = new Map<string, number>();

  const tx = db.transaction(() => {
    for (const a of agents) {
      const list = byAgent.get(a.id) ?? [];
      const vals = list.map((e) => parseResultCost(e.body)).map((v) => v ?? 0);
      const ds = deltasOf(vals);
      list.forEach((e, i) => steps.push({ agent_id: a.id, team_id: e.team_id, at: e.created_at, delta: ds[i]! }));
      if (!(a.cost_usd > 0)) {
        // 아직 쓴 돈이 없는 에이전트도 세션 기준만 맞춘다
        if (a.session_id && vals.length) db.prepare('UPDATE agents SET cost_session = ?, cost_session_total = ? WHERE id = ?').run(a.session_id, vals[vals.length - 1], a.id);
        continue;
      }
      let next: number; let note: string | null = null;
      const recorded = vals.reduce((x, v) => x + v, 0);
      if (!list.length) { next = a.cost_usd; note = '결과 기록이 모두 정리돼 다시 계산 불가(원래 값 유지)'; }
      else {
        const fresh = ds.reduce((x, d) => x + d, 0);
        // 기록 정리로 앞부분이 빠졌으면 빠진 부분(기록된 값 − 남은 기록 합)은 원래대로 둔다(과대일 수 있음)
        const lost = a.cost_usd - recorded;
        if (lost > 0.01) { next = fresh + lost; note = `앞부분 기록이 정리돼 그 부분 $${lost.toFixed(2)} 는 다시 계산 불가(원래 값 유지)`; }
        else next = fresh;
      }
      next = r2(Math.max(0, next));
      keep.run('agent', a.id, a.cost_usd, next, note, at);
      db.prepare('UPDATE agents SET cost_usd = ? WHERE id = ?').run(next, a.id);
      // 지금 세션의 기준(다음 턴부터 증분이 맞게)
      if (a.session_id && vals.length) db.prepare('UPDATE agents SET cost_session = ?, cost_session_total = ? WHERE id = ?').run(a.session_id, vals[vals.length - 1], a.id);
      sum.agents.push({ id: a.id, team_id: a.team_id, old: a.cost_usd, new: next, note });
      if (a.team_id) teamDiff.set(a.team_id, (teamDiff.get(a.team_id) ?? 0) + (a.cost_usd - next));
    }
    // 팀 = 원래 − 팀원들이 줄어든 만큼
    const teams = db.prepare('SELECT id, name, org_id, cost_usd, budget_usd, state FROM teams').all() as { id: string; name: string; org_id: string | null; cost_usd: number; budget_usd: number | null; state: string }[];
    for (const t of teams) {
      const d = teamDiff.get(t.id);
      if (!d || Math.abs(d) < 1e-6) continue;
      const next = r2(Math.max(0, t.cost_usd - d));
      const note = sum.agents.some((a) => a.team_id === t.id && a.note) ? '일부 팀원 기록이 정리돼 일부만 다시 계산' : null;
      keep.run('team', t.id, t.cost_usd, next, note, at);
      db.prepare('UPDATE teams SET cost_usd = ? WHERE id = ?').run(next, t.id);
      sum.teams.push({ id: t.id, name: t.name, org_id: t.org_id, old: t.cost_usd, new: next, note });
      if (t.budget_usd && t.cost_usd >= t.budget_usd * 0.999) sum.budgetHits.push({ id: t.id, name: t.name, state: t.state, budget: t.budget_usd, old: t.cost_usd, new: next });
    }
    // work_runs: 그 기간 그 팀 결과 증분 합(그 기간 기록이 없으면 그대로 두고 표시)
    const firstOf = new Map<string, string>();
    for (const s of steps) if (s.team_id && !firstOf.has(s.team_id)) firstOf.set(s.team_id, s.at);
    const runs = db.prepare('SELECT id, team_id, cost_usd, started_at, finished_at FROM work_runs').all() as { id: number; team_id: string; cost_usd: number; started_at: string; finished_at: string }[];
    for (const w of runs) {
      if (!(w.cost_usd > 0)) continue;
      const first = firstOf.get(w.team_id);
      let next: number; let note: string | null = null;
      if (!first || first > w.started_at) { next = w.cost_usd; note = '그 기간 결과 기록이 정리돼 다시 계산 불가(원래 값 유지)'; }
      else next = r2(steps.filter((s) => s.team_id === w.team_id && s.at >= w.started_at && s.at <= w.finished_at).reduce((x, s) => x + s.delta, 0));
      if (Math.abs(next - w.cost_usd) < 1e-6 && !note) continue;
      keep.run('work_run', String(w.id), w.cost_usd, next, note, at);
      if (!note) db.prepare('UPDATE work_runs SET cost_usd = ? WHERE id = ?').run(next, w.id);
      sum.workRuns.push({ id: w.id, team_id: w.team_id, old: w.cost_usd, new: next, note });
    }
    // 진행 중 일의 시작 비용(cost_start): 지금 팀 비용 − 그 일 시작 뒤 증분 합
    const progs = db.prepare('SELECT p.team_id, p.started_at, p.cost_start, t.cost_usd FROM team_progress p JOIN teams t ON t.id = p.team_id').all() as { team_id: string; started_at: string; cost_start: number; cost_usd: number }[];
    for (const p of progs) {
      if (!teamDiff.has(p.team_id)) continue;
      const since = steps.filter((s) => s.team_id === p.team_id && s.at >= p.started_at).reduce((x, s) => x + s.delta, 0);
      const next = r2(Math.max(0, p.cost_usd - since));
      if (Math.abs(next - p.cost_start) < 1e-6) continue;
      keep.run('progress', p.team_id, p.cost_start, next, null, at);
      db.prepare('UPDATE team_progress SET cost_start = ? WHERE team_id = ?').run(next, p.team_id);
    }
    store.setKv(key, at);
  });
  tx();
  return sum;
}

/** 재계산 되돌리기(cost_recalc 의 원래 값으로) — 되돌린 개수 */
export function revertCostRecalc(store: Store, key = 'cost_recalc:v1'): number {
  const db = store.db;
  const rows = db.prepare('SELECT kind, ref, old FROM cost_recalc ORDER BY id').all() as { kind: string; ref: string; old: number }[];
  const tx = db.transaction(() => {
    for (const r of rows) {
      if (r.kind === 'agent') db.prepare('UPDATE agents SET cost_usd = ? WHERE id = ?').run(r.old, r.ref);
      else if (r.kind === 'team') db.prepare('UPDATE teams SET cost_usd = ? WHERE id = ?').run(r.old, r.ref);
      else if (r.kind === 'work_run') db.prepare('UPDATE work_runs SET cost_usd = ? WHERE id = ?').run(r.old, Number(r.ref));
      else if (r.kind === 'progress') db.prepare('UPDATE team_progress SET cost_start = ? WHERE team_id = ?').run(r.old, r.ref);
    }
    db.prepare('DELETE FROM cost_recalc').run();
    // 되돌린 뒤 다시 시작해도 또 재계산하지 않게(다시 하려면 이 값을 지운다)
    store.setKv(key, `reverted@${nowIso()}`);
  });
  tx();
  return rows.length;
}
