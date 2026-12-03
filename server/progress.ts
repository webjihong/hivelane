/**
 * 진행률과 AI 기준 기간 실측(플랫폼 공통).
 * - 일(지시 하나) 단위로 team_progress 에 시작·계획·일한 시간·표시 값을 남긴다(재시작 뒤에도 유지).
 * - 끝나면 work_runs 에 「예상 분 · 실제 AI 분 · 사람 기다림 분 · 비용」을 남기고, 다음 일의 PM 에게 비슷한 과거 실측을 근거로 준다.
 */
import { bus } from './bus.ts';
import type { Store, TeamRow } from './store.ts';
import { computeProgress, parseEstMin, progressWorthy, type ProgPhase, type ProgStep } from '../shared/progress.ts';
import type { TeamProgressView } from '../shared/types.ts';
import { nowIso, truncate } from './util.ts';

interface Row { team_id: string; title: string; started_at: string; planned_at: string | null; done_at: string | null; status: string | null; active_ms: number; run_since: number | null; shown: number; reported: number | null; note: string | null; cost_start: number }
export interface WorkRun { id: number; team_id: string; org_id: string | null; title: string; est_min: number | null; ai_min: number; wait_min: number; cost_usd: number; steps: number; status: string; started_at: string; finished_at: string }

const row = (store: Store, teamId: string) => store.db.prepare('SELECT * FROM team_progress WHERE team_id = ?').get(teamId) as Row | undefined;
const activeOf = (r: Row, now: number) => r.active_ms + (r.run_since != null ? Math.max(0, now - r.run_since) : 0);

/** 진행 중인 일이 없으면 새 일을 시작한다. 새로 시작했으면 PM 에게 줄 「AI 실측 근거」 글을 돌려준다 */
export function beginJob(store: Store, team: TeamRow, title: string, now = Date.now()): string | null {
  const r = row(store, team.id);
  if (r && !r.done_at) return null;
  const ts = nowIso();
  store.db.prepare(`INSERT INTO team_progress (team_id, title, started_at, planned_at, done_at, status, active_ms, run_since, shown, reported, note, reported_at, cost_start, updated_at)
    VALUES (@id, @title, @ts, NULL, NULL, NULL, 0, @rs, 0, NULL, NULL, NULL, @cost, @ts)
    ON CONFLICT(team_id) DO UPDATE SET title = @title, started_at = @ts, planned_at = NULL, done_at = NULL, status = NULL, active_ms = 0, run_since = @rs, shown = 0, reported = NULL, note = NULL, reported_at = NULL, cost_start = @cost, updated_at = @ts`)
    .run({ id: team.id, title: truncate(title.trim(), 200), ts, rs: team.state === 'running' ? now : null, cost: team.cost_usd });
  bus.changed('team');
  return estimateBasis(store, team.org_id ?? null, title);
}

/** set_plan: 단계와 단계별 AI 예상 분. 다시 계획해도 표시 값은 줄지 않는다 */
export function planJob(store: Store, team: TeamRow, items: string[], est?: (number | null)[], now = Date.now()): void {
  if (!row(store, team.id) || row(store, team.id)!.done_at) beginJob(store, team, items[0] ?? team.name, now);
  const ests = items.map((t, i) => (est?.[i] != null && est[i]! > 0 ? est[i]! : parseEstMin(t)));
  store.setChecklist(team.id, items, ests);
  store.db.prepare('UPDATE team_progress SET planned_at = ?, updated_at = ? WHERE team_id = ?').run(nowIso(), nowIso(), team.id);
  markCurrent(store, team.id, now);
}

/** 할 일 체크 뒤: 새 「지금 단계」에 시작 시각(일한 시간 기준)을 찍는다 */
export function markCurrent(store: Store, teamId: string, now = Date.now()): void {
  const r = row(store, teamId);
  if (!r || r.done_at) return;
  const cur = store.db.prepare('SELECT idx, act_start FROM checklist WHERE team_id = ? AND done = 0 ORDER BY idx LIMIT 1').get(teamId) as { idx: number; act_start: number | null } | undefined;
  if (cur && cur.act_start == null) store.db.prepare('UPDATE checklist SET act_start = ? WHERE team_id = ? AND idx = ?').run(activeOf(r, now), teamId, cur.idx);
}

/** report_progress: PM 의 보정(하한으로만 씀, 끝나기 전 99 이하) */
export function reportProgress(store: Store, teamId: string, pct: number, note: string): string {
  const r = row(store, teamId);
  if (!r || r.done_at) return '진행 중인 일이 없다(set_plan 뒤에 쓴다).';
  const v = Math.max(0, Math.min(99, Math.round(pct)));
  store.db.prepare('UPDATE team_progress SET reported = max(coalesce(reported, 0), ?), note = ?, reported_at = ?, updated_at = ? WHERE team_id = ?').run(v, truncate(note.trim(), 200) || null, nowIso(), nowIso(), teamId);
  bus.changed('team');
  return `진행률 ${v}% · ${note}`;
}

/** 일이 끝남(보고·답): 100% 로 고정하고 실측을 남긴다 */
export function endJob(store: Store, team: TeamRow, status: 'done' | 'failed', now = Date.now()): WorkRun | null {
  const r = row(store, team.id);
  if (!r || r.done_at) return null;
  const active = activeOf(r, now);
  const steps = r.planned_at ? store.checklist(team.id) : [];
  const est = steps.length && steps.some((s) => s.est_min) ? steps.reduce((a, s) => a + (s.est_min ?? 0), 0) : null;
  const t = store.getTeam(team.id) ?? team;
  const total = Math.max(0, now - Date.parse(r.started_at));
  const ts = nowIso();
  store.db.prepare('UPDATE team_progress SET done_at = ?, status = ?, active_ms = ?, run_since = NULL, shown = 100, updated_at = ? WHERE team_id = ?').run(ts, status, active, ts, team.id);
  const run = { team_id: team.id, org_id: t.org_id ?? null, project_id: t.project_id, title: r.title, est_min: est, ai_min: Math.round((active / 60_000) * 10) / 10, wait_min: Math.round((Math.max(0, total - active) / 60_000) * 10) / 10, cost_usd: Math.max(0, t.cost_usd - r.cost_start), steps: steps.length, status, started_at: r.started_at, finished_at: ts };
  // 아주 짧은 일(1분 미만·계획 없음)은 근거로 쓸 가치가 없어 남기지 않는다
  if (run.ai_min < 1 && !steps.length) { bus.changed('team'); return null; }
  const id = Number(store.db.prepare(`INSERT INTO work_runs (team_id, org_id, project_id, title, est_min, ai_min, wait_min, cost_usd, steps, status, started_at, finished_at)
    VALUES (@team_id, @org_id, @project_id, @title, @est_min, @ai_min, @wait_min, @cost_usd, @steps, @status, @started_at, @finished_at)`).run(run).lastInsertRowid);
  bus.changed('team');
  return { id, ...run };
}

/** 서버 시작 때: 꺼져 있던 시간을 빼고, 지금 일하는 중인 팀만 시계를 다시 잰다 */
export function restartClocks(store: Store, now = Date.now()): void {
  store.db.prepare(`UPDATE team_progress SET run_since = CASE WHEN (SELECT state FROM teams WHERE id = team_progress.team_id) = 'running' THEN ? ELSE NULL END WHERE done_at IS NULL`).run(now);
}

function phaseOf(team: TeamRow, r: Row): ProgPhase {
  if (r.done_at) return 'done';
  if (team.state === 'running') return 'run';
  if (team.question) return 'wait';
  if (team.state === 'waiting_human') return 'wait';
  if (team.state === 'queued') return 'queued';
  if (['paused', 'down', 'reviving'].includes(team.state)) return 'paused';
  return 'wait';
}

/** 분당 비용(최근 실측) */
function costPerMin(store: Store, orgId: string | null): number | null {
  const r = store.db.prepare('SELECT sum(cost_usd) c, sum(ai_min) m FROM (SELECT cost_usd, ai_min FROM work_runs WHERE coalesce(org_id, \'\') = coalesce(?, \'\') AND ai_min >= 1 ORDER BY id DESC LIMIT 50)').get(orgId) as { c: number | null; m: number | null };
  return r.m && r.m > 0 && r.c != null ? r.c / r.m : null;
}

/** 화면에 줄 진행률. 계산한 표시 값이 오르면 DB 에도 남긴다(재시작 뒤에도 줄지 않게) */
export function progressView(store: Store, team: TeamRow, now = Date.now()): TeamProgressView | null {
  const r = row(store, team.id);
  if (!r) return null;
  const active = activeOf(r, now);
  const steps: ProgStep[] = r.planned_at ? store.checklist(team.id).map((s) => ({ text: s.text, done: s.done, est_min: s.est_min, act_start: s.act_start })) : [];
  const phase = phaseOf(team, r);
  const out = computeProgress({ steps, activeMs: active, shown: r.shown, reported: r.reported, phase });
  if (!r.done_at && out.pct > r.shown) store.db.prepare('UPDATE team_progress SET shown = ? WHERE team_id = ?').run(out.pct, team.id);
  const cpm = out.estTotalMin ? costPerMin(store, team.org_id ?? null) : null;
  const end = r.done_at ? Date.parse(r.done_at) : now;
  return {
    title: r.title, started_at: r.started_at, done_at: r.done_at, status: r.status, phase, steps, active_ms: active, at: now,
    shown: Math.max(r.shown, out.pct), reported: r.reported, note: r.note, pct: out.pct, current: out.current, remaining_min: out.remainingMin,
    est_total_min: out.estTotalMin, est_cost: cpm != null && out.estTotalMin ? Math.round(cpm * out.estTotalMin * 100) / 100 : null,
    wait_min: Math.round(Math.max(0, end - Date.parse(r.started_at) - active) / 60_000),
    worthy: progressWorthy(out.estTotalMin, active),
  };
}

const words = (s: string) => new Set((s.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []).filter((w) => !STOP.has(w)));
const STOP = new Set(['the', 'and', 'for', '해라', '한다', '하라', '지시', '총괄', '사용자', '직접', '그리고', '에서', '으로']);

/** 비슷한 과거 일(같은 조직) 실측 — 단어 겹침으로 고르고, 없으면 최근 것 */
export function similarRuns(store: Store, orgId: string | null, text: string, limit = 5): WorkRun[] {
  const all = store.db.prepare('SELECT * FROM work_runs WHERE coalesce(org_id, \'\') = coalesce(?, \'\') ORDER BY id DESC LIMIT 300').all(orgId) as WorkRun[];
  if (!all.length) return [];
  const q = words(text);
  const scored = all.map((r) => { const w = words(r.title); let n = 0; for (const x of q) if (w.has(x)) n++; return { r, n }; });
  const hits = scored.filter((x) => x.n > 0).sort((a, b) => b.n - a.n || b.r.id - a.r.id).map((x) => x.r);
  return (hits.length ? hits : all).slice(0, limit);
}

/** PM 에게 주는 「AI 기준 실측 근거」(없으면 null) */
export function estimateBasis(store: Store, orgId: string | null, text: string): string | null {
  const runs = similarRuns(store, orgId, text);
  if (!runs.length) return null;
  const ratios = (store.db.prepare('SELECT ai_min * 1.0 / est_min r FROM work_runs WHERE coalesce(org_id, \'\') = coalesce(?, \'\') AND est_min > 0 ORDER BY id DESC LIMIT 50').all(orgId) as { r: number }[]).map((x) => x.r).sort((a, b) => a - b);
  const med = ratios.length ? ratios[Math.floor(ratios.length / 2)]! : null;
  const lines = runs.map((r) => `- ${truncate(r.title, 80)} · 예상 ${r.est_min != null ? `${Math.round(r.est_min)}분` : '없음'} → 실제 AI ${Math.round(r.ai_min)}분${r.wait_min >= 1 ? ` + 사람 기다림 ${Math.round(r.wait_min)}분` : ''} · $${r.cost_usd.toFixed(2)}`);
  return `## AI 기준 실측(이 조직의 비슷한 과거 일 · 예상 근거로 써라)\n${lines.join('\n')}${med != null ? `\n- 최근 예상 대비 실제 AI 시간 중앙값: ${med.toFixed(2)}배` : ''}`;
}
