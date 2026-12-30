/**
 * 진행률과 AI 기준 기간 실측(플랫폼 공통).
 * - 일(지시 하나) 단위로 team_progress 에 시작·계획·일한 시간·표시 값을 남긴다(재시작 뒤에도 유지).
 * - 끝나면 work_runs 에 「예상 분 · 실제 AI 분 · 사람 기다림 분 · 비용」을 남기고, 다음 일의 PM 에게 비슷한 과거 실측을 근거로 준다.
 */
import { bus } from './bus.ts';
import type { Store, TeamRow } from './store.ts';
import { computeProgress, NOMINAL_STEP_MIN, parseEstMin, progressWorthy, type ProgPhase, type ProgStep } from '../shared/progress.ts';
import type { SplitView } from '../shared/split.ts';
import { setLanes } from './split.ts';
import type { TeamProgressView, TemplateRole } from '../shared/types.ts';
import { nowIso, truncate } from './util.ts';
import { costShown } from './costShow.ts';
import { keepReview, timeSpent } from './teams/timeSpent.ts';
import { compositionLabel } from '../shared/roles.ts';

interface Row { team_id: string; title: string; started_at: string; planned_at: string | null; done_at: string | null; status: string | null; active_ms: number; run_since: number | null; shown: number; reported: number | null; note: string | null; cost_start: number }
export interface WorkRun { id: number; team_id: string; org_id: string | null; title: string; est_min: number | null; ai_min: number; wait_min: number; cost_usd: number; steps: number; status: string; started_at: string; finished_at: string; spent?: string | null; roles?: string | null; work_type?: string | null; split?: string | null }

const row = (store: Store, teamId: string) => store.db.prepare('SELECT * FROM team_progress WHERE team_id = ?').get(teamId) as Row | undefined;
const activeOf = (r: Row, now: number) => r.active_ms + (r.run_since != null ? Math.max(0, now - r.run_since) : 0);

/** 진행 중인 일이 없으면 새 일을 시작한다. 새로 시작했으면 PM 에게 줄 「AI 실측 근거」 글을 돌려준다 */
export function beginJob(store: Store, team: TeamRow, title: string, now = Date.now()): string | null {
  const r = row(store, team.id);
  if (r && !r.done_at) return null;
  const ts = nowIso();
  store.db.prepare(`INSERT INTO team_progress (team_id, title, started_at, planned_at, done_at, status, active_ms, run_since, shown, reported, note, reported_at, cost_start, updated_at)
    VALUES (@id, @title, @ts, NULL, NULL, NULL, 0, @rs, 0, NULL, NULL, NULL, @cost, @ts)
    ON CONFLICT(team_id) DO UPDATE SET title = @title, started_at = @ts, planned_at = NULL, done_at = NULL, status = 'fresh', active_ms = 0, run_since = @rs, shown = 0, reported = NULL, note = NULL, reported_at = NULL, cost_start = @cost, updated_at = @ts`)
    .run({ id: team.id, title: truncate(title.trim(), 200), ts, rs: team.state === 'running' ? now : null, cost: team.cost_usd });
  bus.changed('team');
  return estimateBasis(store, team.org_id ?? null, title);
}

/**
 * 이 일의 할 일 목록으로 볼 수 있나: 이번 일에서 set_plan 했거나, 이 기능 전부터 이어 하는 일(지난 일 기록 없음 · status 가 'fresh' 가 아님)에 남은 할 일이 있을 때.
 * 지난 일이 끝난 뒤 새로 시작한 일(status 'fresh')은 새 계획 전까지 지난 목록을 쓰지 않는다.
 */
function listInUse(r: Row, list: { done: boolean }[]): boolean {
  return !!r.planned_at || (!r.done_at && r.status !== 'fresh' && list.some((s) => !s.done));
}

/** set_plan 의 단계별 AI 예상 분: est_min 또는 할 일 글의 「~N분」. 하나라도 없으면 그 번호들을 돌려준다(도구가 거절) */
export function planEstimates(items: string[], est?: (number | null)[]): { ests: (number | null)[]; missing: number[] } {
  const ests = items.map((t, i) => (est?.[i] != null && est[i]! > 0 ? est[i]! : parseEstMin(t)));
  return { ests, missing: ests.flatMap((e, i) => (e == null || !(e > 0) ? [i] : [])) };
}

/** 이번 일에서 아직 계획을 세우지 않았나 */
export const firstPlan = (store: Store, teamId: string): boolean => { const r = row(store, teamId); return !r || !!r.done_at || !r.planned_at; };

/** set_plan: 단계와 단계별 AI 예상 분. 다시 계획해도 표시 값은 줄지 않는다 */
export function planJob(store: Store, team: TeamRow, items: string[], est?: (number | null)[], now = Date.now(), todos?: number[][]): void {
  const fresh = !row(store, team.id) || !!row(store, team.id)!.done_at;
  // 같은 일 안에서 다시 계획하면(예상 채우기·단계 추가) 이미 끝낸 같은 할 일은 끝낸 채로 둔다
  const key = (t: string) => t.replace(/\(?\s*(?:AI\s*)?[~약≈]?\s*\d+(?:\.\d+)?\s*(?:분|min)\s*\)?/gi, '').replace(/\s+/g, ' ').trim();
  const doneBefore = fresh ? new Set<string>() : new Set(store.checklist(team.id).filter((s) => s.done).map((s) => key(s.text)));
  if (fresh) beginJob(store, team, items[0] ?? team.name, now);
  const { ests } = planEstimates(items, est);
  store.setChecklist(team.id, items, ests, todos);
  items.forEach((t, i) => { if (doneBefore.has(key(t))) store.checkItem(team.id, i, true); });
  store.db.prepare('UPDATE team_progress SET planned_at = ?, updated_at = ? WHERE team_id = ?').run(nowIso(), nowIso(), team.id);
  markCurrent(store, team.id, now);
}

/**
 * 예상 없는 계획(예전 계획·재시작 전부터 이어 하는 일)으로 일하는 중이면, 이 일에서 한 번만 PM 에게 채우라고 알릴 글.
 * (작업 방해 최소: 다음 턴 프롬프트에 한 줄 붙이고, 같은 일에선 다시 알리지 않는다)
 */
export function estimateNudge(store: Store, teamId: string): string | null {
  const r = row(store, teamId);
  if (!r || r.done_at) return null;
  const list = store.checklist(teamId);
  if (!listInUse(r, list) || !list.some((s) => !s.done && !(s.est_min! > 0))) return null;
  const flag = `est-nudge:${teamId}:${r.started_at}`;
  if (store.getKv<boolean>(flag, false)) return null;
  store.setKv(flag, true);
  return '[플랫폼] 지금 계획에 단계별 AI 예상 분이 빠져 있다. 하던 일을 계속하되, 다음 단계로 넘어가기 전에 같은 할 일 목록으로 set_plan 을 다시 호출해 단계마다 AI 예상 분(est_min)을 채워라(이미 끝낸 같은 할 일은 끝낸 채로 남는다). 사람 작업일이 아니라 AI 가 실제로 일하는 분이다.';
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
  let spent: string | null = null;
  try { const s = timeSpent(store.db, team.id, r.started_at, ts, now); spent = s ? JSON.stringify({ ...s, handoff_list: keepReview(s.handoff_list, 10) }) : null; } catch { /* 실측은 덤 */ }
  const teamRoles = store.getKv<TemplateRole[]>(`roles:${team.id}`, []);
  const comp = store.getKv<{ work_type?: string | null; split?: SplitView | null } | null>(`compose:${team.id}`, null);
  const sp = comp?.split;
  const run = { team_id: team.id, org_id: t.org_id ?? null, project_id: t.project_id, title: r.title, est_min: est, spent, roles: teamRoles.length ? compositionLabel(teamRoles) : null,
    work_type: comp?.work_type ?? null, split: sp ? JSON.stringify({ mode: sp.mode, ways: sp.ways, ...(sp.group ? { group: sp.group } : {}) }) : null, ai_min: Math.round((active / 60_000) * 10) / 10, wait_min: Math.round((Math.max(0, total - active) / 60_000) * 10) / 10, cost_usd: Math.max(0, t.cost_usd - r.cost_start), steps: steps.length, status, started_at: r.started_at, finished_at: ts };
  // 직속 팀은 다음 일에 지난 일의 갈래(파일 제한·나눔 기록)가 이어지지 않게 지운다
  if (t.lifetime === 'standing') { setLanes(store, team.id, null); if (sp) store.setKv(`compose:${team.id}`, { ...comp, split: null }); }
  // 아주 짧은 일(1분 미만·계획 없음)은 근거로 쓸 가치가 없어 남기지 않는다
  if (run.ai_min < 1 && !steps.length) { bus.changed('team'); return null; }
  const id = Number(store.db.prepare(`INSERT INTO work_runs (team_id, org_id, project_id, title, est_min, ai_min, wait_min, cost_usd, steps, status, started_at, finished_at, spent, roles, work_type, split)
    VALUES (@team_id, @org_id, @project_id, @title, @est_min, @ai_min, @wait_min, @cost_usd, @steps, @status, @started_at, @finished_at, @spent, @roles, @work_type, @split)`).run(run).lastInsertRowid);
  bus.changed('team');
  return { id, ...run };
}

/** 서버 시작 때: 꺼져 있던 시간을 빼고, 지금 일하는 중인 팀만 시계를 다시 잰다 */
export function restartClocks(store: Store, now = Date.now()): void {
  // 꺼지기 전까지 일한 시간은 살린다: 시계가 돌던 일은 그 팀의 마지막 활동 시각까지 더한다
  const rows = store.db.prepare('SELECT p.team_id, p.run_since, t.last_activity_at FROM team_progress p LEFT JOIN teams t ON t.id = p.team_id WHERE p.done_at IS NULL AND p.run_since IS NOT NULL').all() as { team_id: string; run_since: number; last_activity_at: string | null }[];
  for (const r of rows) {
    const last = r.last_activity_at ? Math.min(Date.parse(r.last_activity_at), now) : r.run_since;
    store.db.prepare('UPDATE team_progress SET active_ms = active_ms + ? WHERE team_id = ?').run(Math.max(0, last - r.run_since), r.team_id);
  }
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

/** 지금(또는 마지막) 일의 「시간을 어디에 썼나」 — 팀 화면용 */
export function jobSpent(store: Store, teamId: string, now = Date.now()) {
  const r = row(store, teamId);
  if (!r) return null;
  try { return timeSpent(store.db, teamId, r.started_at, r.done_at, now); } catch { return null; }
}

/** 단계당 AI 분(과거 실측): 이 팀 → 이 조직 → 없으면 NOMINAL_STEP_MIN */
export function perStepMin(store: Store, team: TeamRow): number {
  const q = (where: string, arg: string | null) => store.db.prepare(`SELECT sum(ai_min) m, sum(steps) n FROM (SELECT ai_min, steps FROM work_runs WHERE ${where} AND steps > 0 ORDER BY id DESC LIMIT 30)`).get(arg) as { m: number | null; n: number | null };
  for (const r of [q('team_id = ?', team.id), q("coalesce(org_id, '') = coalesce(?, '')", team.org_id ?? null)]) if (r.m && r.n) return Math.max(1, Math.round((r.m / r.n) * 10) / 10);
  return NOMINAL_STEP_MIN;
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
  // 계획이 없더라도(재시작 전부터 이어 하는 일 등) 남은 할 일이 있으면 그 목록으로 보여 준다
  const list = store.checklist(team.id);
  const useList = listInUse(r, list);
  // 예상이 빠진 단계는 임시 예상(이 팀 → 이 조직 과거 실측의 단계당 평균, 없으면 5분)
  const guess = useList && list.some((s) => !(s.est_min! > 0)) ? perStepMin(store, team) : null;
  const steps: ProgStep[] = useList ? list.map((s) => ({ text: s.text, done: s.done, est_min: s.est_min! > 0 ? s.est_min : guess, act_start: s.act_start })) : [];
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
    provisional: guess != null,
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
  const lines = runs.map((r) => `- ${truncate(r.title, 80)} · 예상 ${r.est_min != null ? `${Math.round(r.est_min)}분` : '없음'} → 실제 AI ${Math.round(r.ai_min)}분${r.wait_min >= 1 ? ` + 사람 기다림 ${Math.round(r.wait_min)}분` : ''}${r.roles ? ` · 구성 ${r.roles}` : ''}${costShown() ? ` · $${r.cost_usd.toFixed(2)}` : ''}`);
  return `## AI 기준 실측(이 조직의 비슷한 과거 일 · 예상 근거로 써라)\n${lines.join('\n')}${med != null ? `\n- 최근 예상 대비 실제 AI 시간 중앙값: ${med.toFixed(2)}배` : ''}`;
}
