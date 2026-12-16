/** 비용 증분 기록 · 과거 비용 재계산(전후·되돌리기) · 예산 상한 계산 */
import { describe, expect, it } from 'vitest';
import { costStep, deltasOf, parseResultCost, recalcCosts, revertCostRecalc } from '../server/costRecalc.ts';
import { testEnv } from './helpers.ts';

const agentOf = (store: ReturnType<typeof testEnv>['store'], team_id: string | null) => store.insertAgent({ team_id, role_key: 'dev', role_name: '개발', model: 'opus', run_mode: 'session', system_prompt: '', allowed_tools: [] });

describe('증분 규칙', () => {
  it('같은 세션: 이번 − 이전 · 세션 바뀜/누적액 감소: 이번 값 전체', () => {
    expect(costStep(null, 's1', 2)).toBe(2);
    expect(costStep({ session: 's1', total: 2 }, 's1', 5)).toBe(3);
    expect(costStep({ session: 's1', total: 5 }, 's2', 1.5)).toBe(1.5);
    expect(costStep({ session: 's1', total: 5 }, 's1', 1)).toBe(1);
    expect(costStep({ session: 's1', total: 5 }, null, 4)).toBe(4);
    expect(deltasOf([1, 3, 6, 2, 2.5])).toEqual([1, 2, 3, 2, 0.5]);
  });
  it('결과 기록 본문: 새 형식(누적 $)·영어(total $)·예전 형식', () => {
    expect(parseResultCost('턴 완료 · $0.500 (누적 $12.250) · 3턴')).toBe(12.25);
    expect(parseResultCost('Turn done · $0.5 (total $8.1) · 3 turns')).toBe(8.1);
    expect(parseResultCost('턴 완료 · $198.751 · 69턴')).toBe(198.751);
    expect(parseResultCost('실패')).toBeNull();
  });
  it('store.costDelta: 같은 세션 여러 턴의 증분 합 = 마지막 누적액 · 세션 바뀌면 새로 · 예산 계산용 세션 누적액', () => {
    const { store } = testEnv();
    const a = agentOf(store, null);
    const ds = [1, 3, 6].map((t) => store.costDelta(a.id, 's1', t));
    expect(ds).toEqual([1, 2, 3]);
    expect(ds.reduce((x, y) => x + y, 0)).toBe(6);
    expect(store.sessionCostOf(a.id, 's1')).toBe(6);
    expect(store.sessionCostOf(a.id, 's-other')).toBe(0);
    expect(store.costDelta(a.id, 's2', 0.4)).toBe(0.4);
    expect(store.costDelta(a.id, 's2', 0.3)).toBe(0.3); // 누적액이 줄면(새 프로세스) 그 값 전체
  });
});

describe('과거 비용 재계산', () => {
  function seed() {
    const env = testEnv();
    const { store } = env;
    const team = store.insertTeam({ name: '쿠폰', project_id: null, budget_usd: 8 });
    const dev = agentOf(store, team.id);
    const pm = agentOf(store, team.id);
    const ev = (agent: string, body: string, at: string) => store.db.prepare("INSERT INTO agent_events (agent_id, team_id, kind, name, body, created_at) VALUES (?, ?, 'result', NULL, ?, ?)").run(agent, team.id, body, at);
    // dev: 한 세션에서 누적 1 → 3 → 6, 새 세션 2 · pm: 누적 0.5 → 1
    ev(dev.id, '턴 완료 · $1.000 · 3턴', '2026-12-16T01:00:00.000Z');
    ev(dev.id, '턴 완료 · $3.000 · 3턴', '2026-12-16T02:00:00.000Z');
    ev(dev.id, '턴 완료 · $6.000 · 3턴', '2026-12-16T03:00:00.000Z');
    ev(dev.id, '턴 완료 · $2.000 · 3턴', '2026-12-16T04:00:00.000Z');
    ev(pm.id, '턴 완료 · $0.500 · 3턴', '2026-12-16T01:30:00.000Z');
    ev(pm.id, '턴 완료 · $1.000 · 3턴', '2026-12-16T03:30:00.000Z');
    // 예전 방식으로 기록된 값(누적액을 통째로 더함)
    store.db.prepare('UPDATE agents SET cost_usd = ?, session_id = ? WHERE id = ?').run(12, 'dev-s2', dev.id);
    store.db.prepare('UPDATE agents SET cost_usd = ? WHERE id = ?').run(1.5, pm.id);
    store.db.prepare('UPDATE teams SET cost_usd = ? WHERE id = ?').run(13.5, team.id);
    // 기록이 모두 정리된 옛 에이전트
    const old = agentOf(store, null);
    store.db.prepare('UPDATE agents SET cost_usd = ? WHERE id = ?').run(100, old.id);
    // 작업 기록: 02:30~03:45 (dev 6−3=3, pm 1−0.5=0.5)
    store.db.prepare("INSERT INTO work_runs (team_id, org_id, project_id, title, est_min, ai_min, wait_min, cost_usd, steps, status, started_at, finished_at) VALUES (?, NULL, NULL, 'x', NULL, 5, 0, 7, 1, 'done', '2026-12-16T02:30:00.000Z', '2026-12-16T03:45:00.000Z')").run(team.id);
    store.db.prepare("INSERT INTO work_runs (team_id, org_id, project_id, title, est_min, ai_min, wait_min, cost_usd, steps, status, started_at, finished_at) VALUES (?, NULL, NULL, 'y', NULL, 5, 0, 4, 1, 'done', '2026-12-15T00:00:00.000Z', '2026-12-15T01:00:00.000Z')").run(team.id);
    return { ...env, team, dev, pm, old };
  }

  it('팀·팀원·작업 기록을 증분으로 · 다시 계산 불가는 원래 값 유지 + 표시 · 세션 기준도 맞춤', () => {
    const { store, team, dev, pm, old } = seed();
    const r = recalcCosts(store)!;
    const cost = (id: string) => (store.db.prepare('SELECT cost_usd FROM agents WHERE id = ?').get(id) as { cost_usd: number }).cost_usd;
    expect(cost(dev.id)).toBe(8); // 1 + 2 + 3 + 2
    expect(cost(pm.id)).toBe(1);
    expect(cost(old.id)).toBe(100);
    expect(r.agents.find((a) => a.id === old.id)!.note).toMatch(/다시 계산 불가/);
    expect(store.getTeam(team.id)!.cost_usd).toBe(9);
    const wr = store.db.prepare('SELECT title, cost_usd FROM work_runs ORDER BY id').all() as { title: string; cost_usd: number }[];
    expect(wr).toEqual([{ title: 'x', cost_usd: 3.5 }, { title: 'y', cost_usd: 4 }]);
    expect(r.workRuns.find((w) => w.old === 4)!.note).toMatch(/다시 계산 불가/);
    // 지금 세션 기준이 마지막 누적액 → 다음 턴은 증분만
    expect(store.costDelta(dev.id, 'dev-s2', 2.25)).toBe(0.25);
    // 예산 상한에 걸려 있던 팀 목록(13.5 ≥ 8)
    expect(r.budgetHits).toEqual([expect.objectContaining({ id: team.id, budget: 8, old: 13.5, new: 9 })]);
    // 한 번만
    expect(recalcCosts(store)).toBeNull();
  });

  it('되돌리기: 원래 값으로 · 다시 시작해도 또 계산하지 않음', () => {
    const { store, team, dev } = seed();
    recalcCosts(store);
    expect(revertCostRecalc(store)).toBeGreaterThan(0);
    expect(store.getTeam(team.id)!.cost_usd).toBe(13.5);
    expect((store.db.prepare('SELECT cost_usd FROM agents WHERE id = ?').get(dev.id) as { cost_usd: number }).cost_usd).toBe(12);
    expect((store.db.prepare("SELECT cost_usd FROM work_runs WHERE title = 'x'").get() as { cost_usd: number }).cost_usd).toBe(7);
    expect(recalcCosts(store)).toBeNull();
  });
});
