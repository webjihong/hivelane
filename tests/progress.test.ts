import { describe, expect, it } from 'vitest';
import { computeProgress, parseEstMin, progressWorthy, type ProgStep } from '../shared/progress.ts';
import { beginJob, endJob, estimateBasis, estimateNudge, markCurrent, planEstimates, planJob, progressView, reportProgress, restartClocks } from '../server/progress.ts';
import { DEFAULT_BLOCKED, DEFAULT_HEAVY } from '../server/store.ts';
import { makeRepo, testEnv } from './helpers.ts';

const MIN = 60_000;
const step = (est: number | null, done = false, act_start: number | null = null): ProgStep => ({ text: 's', done, est_min: est, act_start });

describe('진행률 계산(순수 함수)', () => {
  it('단계별 AI 예상 분으로 가중한 완료 비율', () => {
    // 10분 + 30분 단계 중 10분짜리만 끝 → 25%
    expect(computeProgress({ steps: [step(10, true), step(30, false, 0)], activeMs: 0, shown: 0, reported: null, phase: 'run' }).pct).toBe(25);
    // 예상이 없으면 같은 무게
    expect(computeProgress({ steps: [step(null, true), step(null), step(null), step(null)], activeMs: 0, shown: 0, reported: null, phase: 'run' }).pct).toBe(25);
  });

  it('진행 중 단계는 일한 시간으로 보간하되 그 단계의 90% 에서 멈춘다', () => {
    const s = [step(10, false, 0), step(10)];
    expect(computeProgress({ steps: s, activeMs: 5 * MIN, shown: 0, reported: null, phase: 'run' }).pct).toBe(25); // 단계 절반 = 전체 25%
    expect(computeProgress({ steps: s, activeMs: 60 * MIN, shown: 0, reported: null, phase: 'run' }).pct).toBe(45); // 단계 상한 90% = 전체 45%
  });

  it('끝나기 전엔 100 이 되지 않고(모두 체크·보정 100 이어도 99), 완료면 100', () => {
    expect(computeProgress({ steps: [step(5, true), step(5, true)], activeMs: 0, shown: 0, reported: null, phase: 'run' }).pct).toBe(99);
    expect(computeProgress({ steps: [step(5, false, 0)], activeMs: 0, shown: 0, reported: 100, phase: 'run' }).pct).toBe(99);
    expect(computeProgress({ steps: [step(5, false, 0)], activeMs: 0, shown: 40, reported: null, phase: 'done' }).pct).toBe(100);
  });

  it('줄지 않는다: 이전 표시 값·PM 보정값을 하한으로 쓴다(재계획으로 단계가 늘어도)', () => {
    // 재계획: 5단계 중 1개 끝 → 원래 20% 지만 전에 60% 를 보였으면 60
    const re = [step(5, true), step(5, false, 0), step(5), step(5), step(5)];
    expect(computeProgress({ steps: re, activeMs: 0, shown: 60, reported: null, phase: 'run' }).pct).toBe(60);
    expect(computeProgress({ steps: re, activeMs: 0, shown: 0, reported: 70, phase: 'run' }).pct).toBe(70);
  });

  it('남은 시간(AI 분)과 전체 예상', () => {
    const r = computeProgress({ steps: [step(10, true), step(20, false, 0), step(10)], activeMs: 5 * MIN, shown: 0, reported: null, phase: 'run' });
    expect(r.estTotalMin).toBe(40);
    expect(r.remainingMin).toBe(25); // 20-5 + 10
    expect(r.current).toBe(1);
  });

  it('보여 줄 기준: 예상 10분 이상 또는 실제 10분 넘게 일함', () => {
    expect(progressWorthy(12, 0)).toBe(true);
    expect(progressWorthy(5, 3 * MIN)).toBe(false);
    expect(progressWorthy(null, 11 * MIN)).toBe(true);
  });

  it('할 일 글에서 예상 분 읽기', () => {
    expect(parseEstMin('조사 (AI ~5분)')).toBe(5);
    expect(parseEstMin('화면 ~12분')).toBe(12);
    expect(parseEstMin('그냥 할 일')).toBeNull();
  });
});

function env() {
  const { store } = testEnv();
  const repo = makeRepo();
  const project = store.insertProject({ name: 'demo', path: repo, base_ref: 'main', deps_strategy: 'none', heavy_patterns: DEFAULT_HEAVY, blocked_patterns: DEFAULT_BLOCKED, memory_paths: [], default_template_id: 'tpl-dev' });
  const team = store.insertTeam({ name: 'ops', project_id: project.id, lifetime: 'standing', managed_by: 'user', state: 'idle' } as never);
  return { store, team: store.getTeam(team.id)! };
}

describe('진행률 기록(DB) · 사람 기다림에서 시간 보간 정지 · 실측', () => {
  it('일한 시간만 흐른다: 사람 기다림·멈춤 동안은 멈추고, 재시작해도 표시 값 유지', () => {
    const { store, team } = env();
    const t0 = Date.now();
    beginJob(store, team, '버그 고치기', t0);
    store.progressClock(team.id, true, t0);
    planJob(store, store.getTeam(team.id)!, ['조사', '구현'], [10, 10], t0);
    store.progressClock(team.id, false, t0 + 5 * MIN); // 5분 일하고 질문 → 기다림
    store.updateTeam(team.id, { state: 'waiting_human', question: JSON.stringify({ text: 'q', options: [] }) });
    const w = progressView(store, store.getTeam(team.id)!, t0 + 60 * MIN)!; // 한 시간 기다려도
    expect(w.phase).toBe('wait');
    expect(w.pct).toBe(25);
    expect(Math.round(w.active_ms / MIN)).toBe(5);
    // 재시작해도 줄지 않음
    restartClocks(store, t0 + 61 * MIN);
    expect(progressView(store, store.getTeam(team.id)!, t0 + 61 * MIN)!.pct).toBe(25);
  });

  it('체크하면 다음 단계 보간 시작 · 보정 · 완료 100 · 실측 기록 → 다음 일의 예상 근거', () => {
    const { store, team } = env();
    const t0 = Date.now();
    store.updateTeam(team.id, { state: 'running' });
    beginJob(store, store.getTeam(team.id)!, '알림 중복 제거', t0);
    planJob(store, store.getTeam(team.id)!, ['조사 (AI ~5분)', '구현 (AI ~15분)'], undefined, t0);
    store.checkItem(team.id, 0, true);
    markCurrent(store, team.id, t0 + 5 * MIN);
    expect(reportProgress(store, team.id, 50, '서버 쪽 끝')).toContain('50%');
    const mid = progressView(store, store.getTeam(team.id)!, t0 + 6 * MIN)!;
    expect(mid.pct).toBe(50);
    expect(mid.est_total_min).toBe(20);
    expect(mid.steps[1]!.text).toContain('구현');
    const run = endJob(store, store.getTeam(team.id)!, 'done', t0 + 17 * MIN)!;
    expect(run.ai_min).toBe(17);
    expect(run.est_min).toBe(20);
    expect(progressView(store, store.getTeam(team.id)!)!.pct).toBe(100);
    const basis = estimateBasis(store, team.org_id ?? null, '알림 규칙 바꾸기')!;
    expect(basis).toContain('알림 중복 제거');
    expect(basis).toContain('실제 AI 17분');
    // 새 지시 → 새 일(표시 값 0 부터)
    beginJob(store, store.getTeam(team.id)!, '다음 일', t0 + 20 * MIN);
    expect(progressView(store, store.getTeam(team.id)!, t0 + 20 * MIN)!.pct).toBe(0);
  });
});

describe('계획에는 항상 단계별 AI 예상 분(플랫폼 강제)', () => {
  it('est 누락은 거절, 「~N분」 표기는 인정', () => {
    expect(planEstimates(['조사', '구현'], [3]).missing).toEqual([1]);
    expect(planEstimates(['조사 (AI ~3분)', '구현 ~12분']).missing).toEqual([]);
    expect(planEstimates(['조사', '구현'], [3, 0]).missing).toEqual([1]);
  });

  it('예상 없는 계획은 임시 예상(과거 실측 단계당 평균, 없으면 5분)으로 바로 보여 주고 「임시 예상」 표시', () => {
    const { store, team } = env();
    store.updateTeam(team.id, { state: 'running' });
    beginJob(store, store.getTeam(team.id)!, '예전 계획', Date.now());
    // 예전 방식(예상 없이) 목록
    store.setChecklist(team.id, ['a', 'b', 'c']);
    store.db.prepare('UPDATE team_progress SET planned_at = ? WHERE team_id = ?').run(new Date().toISOString(), team.id);
    const v = progressView(store, store.getTeam(team.id)!)!;
    expect(v.provisional).toBe(true);
    expect(v.est_total_min).toBe(15); // 실측 없음 → 단계당 5분
    expect(v.worthy).toBe(true);
    // 실측이 있으면 그 단계당 평균
    store.db.prepare("INSERT INTO work_runs (team_id, org_id, project_id, title, est_min, ai_min, wait_min, cost_usd, steps, status, started_at, finished_at) VALUES (?, ?, NULL, 'x', 10, 16, 0, 1, 4, 'done', '', '')").run(team.id, team.org_id);
    expect(progressView(store, store.getTeam(team.id)!)!.est_total_min).toBe(12); // 4분 × 3
  });

  it('재시작 전부터 이어 하는 일(계획 기록 없음)도 남은 할 일이 있으면 체크리스트 + 보정값 하한으로 표시 · PM 에게 한 번만 채우라고 알림', () => {
    const { store, team } = env();
    store.setChecklist(team.id, ['a', 'b', 'c', 'd']); // 기능 전 계획
    store.checkItem(team.id, 0, true); store.checkItem(team.id, 1, true);
    store.updateTeam(team.id, { state: 'running' });
    beginJob(store, store.getTeam(team.id)!, '이어 하는 일', Date.now());
    reportProgress(store, team.id, 80, '거의 끝');
    const v = progressView(store, store.getTeam(team.id)!)!;
    expect(v.steps).toHaveLength(4);
    expect(v.pct).toBe(80);
    expect(v.provisional).toBe(true);
    expect(estimateNudge(store, team.id)).toContain('set_plan');
    expect(estimateNudge(store, team.id)).toBeNull(); // 같은 일에선 한 번만
    // 예상을 채워 다시 계획하면 이미 끝낸 같은 할 일은 끝낸 채로
    planJob(store, store.getTeam(team.id)!, ['a', 'b', 'c', 'd', 'e'], [2, 2, 2, 2, 2]);
    expect(store.checklist(team.id).map((s) => s.done)).toEqual([true, true, false, false, false]);
    expect(progressView(store, store.getTeam(team.id)!)!.provisional).toBe(false);
  });

  it('지난 일이 끝난 뒤 새 일은 새 계획 전까지 지난 목록을 쓰지 않는다', () => {
    const { store, team } = env();
    beginJob(store, team, '첫 일');
    planJob(store, store.getTeam(team.id)!, ['a', 'b'], [5, 5]);
    endJob(store, store.getTeam(team.id)!, 'done');
    beginJob(store, store.getTeam(team.id)!, '둘째 일');
    expect(progressView(store, store.getTeam(team.id)!)!.steps).toHaveLength(0);
    expect(estimateNudge(store, team.id)).toBeNull();
  });
});

describe('재시작 때 일한 시간 보존', () => {
  it('시계가 돌던 일은 팀의 마지막 활동 시각까지 일한 시간으로 더한다', () => {
    const { store, team } = env();
    const t0 = Date.now() - 30 * MIN;
    store.updateTeam(team.id, { state: 'running' });
    beginJob(store, store.getTeam(team.id)!, '긴 일', t0);
    store.db.prepare('UPDATE team_progress SET run_since = ? WHERE team_id = ?').run(t0, team.id);
    store.db.prepare('UPDATE teams SET last_activity_at = ? WHERE id = ?').run(new Date(t0 + 12 * MIN).toISOString(), team.id);
    restartClocks(store, t0 + 20 * MIN);
    const v = progressView(store, store.getTeam(team.id)!, t0 + 20 * MIN)!;
    expect(Math.round(v.active_ms / MIN)).toBe(12);
  });
});
