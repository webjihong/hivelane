/** 팀 사이 선행 조건(다른 팀 기다림): 충족·실패·순환·재시작·지시·풀기 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { TurnHandle, TurnResult, TurnSpec } from '../server/agents/runner.ts';
import { NullNotifier } from '../server/notify/index.ts';
import { HeavySlots } from '../server/po/slots.ts';
import { DEFAULT_BLOCKED, DEFAULT_HEAVY } from '../server/store.ts';
import { ConflictError, Orchestrator } from '../server/teams/orchestrator.ts';
import { NO_PR_GRACE_MS, TeamWaits } from '../server/teams/waits.ts';
import type { PrView, ProposalWait } from '../shared/types.ts';
import { testEnv } from './helpers.ts';

type Script = (spec: TurnSpec, n: number) => Partial<TurnResult> | void | Promise<void>;
const OK: TurnResult = { ok: true, text: '', subtype: 'success', sessionId: 's1', costUsd: 0, contextTokens: 100, interrupted: false } as unknown as TurnResult;

function setup() {
  const { cfg, store } = testEnv();
  const dir = mkdtempSync(join(tmpdir(), 'hl-w-'));
  const pj = store.insertProject({ name: 'web', path: dir, base_ref: 'main', deps_strategy: 'none', heavy_patterns: DEFAULT_HEAVY, blocked_patterns: DEFAULT_BLOCKED, memory_paths: [], default_template_id: null });
  const prompts: { team: string; prompt: string }[] = [];
  const scripts = new Map<string, Script>();
  const prs: PrView[] = [];
  const lookups: string[] = [];
  let found: 'OPEN' | 'CLOSED' | 'MERGED' | 'NONE' | null = null;
  const notifier = new NullNotifier();
  const make = () => {
    const runner = { runTurn: async (spec: TurnSpec, _h: TurnHandle) => { const id = spec.team!.id; prompts.push({ team: id, prompt: spec.prompt }); const r = await scripts.get(id)?.(spec, prompts.filter((p) => p.team === id).length); return { ...OK, ...(r ?? {}) }; } };
    const orch = new Orchestrator({ cfg, store, runner, slots: new HeavySlots(1), notifier });
    const waits = new TeamWaits({ store, orch, prs: () => prs, lookup: async (_p, n) => { lookups.push(`#${n}`); return found; } });
    return { orch, waits };
  };
  const a = make();
  const team = (name: string, after?: ProposalWait[], orch = a.orch) => {
    const p = store.insertProposal({ project_id: null, title: name, instruction: name, brief: name, template_id: null, roles: [{ key: 'pm', name: '개발', model: 'opus', mode: 'session', tools: 'pm', role: 'dev' }], priority: 'normal', budget_usd: null, note: '', after });
    const t = orch.createFromProposal(p.id);
    return t.id;
  };
  const st = (id: string) => store.getTeam(id)!;
  const events = (type: string) => store.pendingPoEvents().filter((e) => e.type === type);
  const pr = (n: number, state: PrView['state'], teamId: string | null) => { const i = prs.findIndex((x) => x.number === n); const v = { project_id: pj.id, number: n, state, team_id: teamId } as PrView; if (i >= 0) prs[i] = v; else prs.push(v); };
  return { store, pj, ...a, make, team, st, events, prompts, scripts, pr, prs, lookups, setFound: (v: typeof found) => { found = v; }, notifier };
}
const tools = (s: TurnSpec) => s.toolsImpl as unknown as { waitForTeam(a: object): string; report(st: string, sum: string): string };

describe('다른 팀 기다림', () => {
  it('제안의 선행 조건: 앞 팀 완료 보고 전에는 시작하지 않고, 완료하면 결과를 받아 이어서 시작', async () => {
    const e = setup();
    const A = e.team('A'); const B = e.team('B', [{ team_id: A, cond: 'done', name: 'A', note: 'A 의 타입을 쓴다' }]);
    expect(e.st(B)).toMatchObject({ state: 'paused', pause_kind: 'deps' });
    expect(e.store.teamView(e.st(B)).waiting_on).toMatchObject([{ team_id: A, name: 'A', cond: 'done', blocked: false }]);
    await e.orch.start(B); // 엔진이 잘못 불러도 시작하지 않는다
    expect(e.st(B).state).toBe('paused');
    e.scripts.set(A, (s) => { tools(s).report('done', 'A 결과 요약'); });
    await e.orch.start(A); await e.orch.idle();
    expect(e.st(B)).toMatchObject({ state: 'queued', pause_kind: null });
    e.scripts.set(B, (s) => { tools(s).report('done', 'B 끝'); });
    await e.orch.start(B); await e.orch.idle();
    const p = e.prompts.find((x) => x.team === B)!.prompt;
    expect(p).toContain('기다리던 다른 팀 조건이 풀렸다'); expect(p).toContain('A 결과 요약'); expect(p).toContain('A 의 타입을 쓴다'); expect(p).toContain('## 업무');
  });

  it('PM 이 일하다 기다림: 턴을 끝내면 사람을 부르지 않고 쉬고, 풀리면 같은 대화로 이어서', async () => {
    const e = setup();
    const A = e.team('A'); const B = e.team('B');
    e.scripts.set(B, (s, n) => { if (n === 1) expect(tools(s).waitForTeam({ team: 'A', reason: 'API 필요' })).toContain('등록했다'); else tools(s).report('done', '끝'); });
    await e.orch.start(B); await e.orch.idle();
    expect(e.st(B)).toMatchObject({ state: 'paused', pause_kind: 'deps', question: null });
    expect(e.prompts.filter((p) => p.team === B)).toHaveLength(1); // report 재촉 없음
    expect(e.events('stall')).toHaveLength(0); expect(e.events('ask_human')).toHaveLength(0);
    e.scripts.set(A, (s) => { tools(s).report('done', 'A'); });
    await e.orch.start(A); await e.orch.idle();
    await e.orch.start(B); await e.orch.idle();
    expect(e.prompts.filter((p) => p.team === B)[1]!.prompt).toContain('기다린 이유·이어서 할 일: API 필요');
    expect(e.st(B).state).toBe('waiting_human'); // 완료 보고 → 종료 확인
  });

  it('순환·자기 자신·없는 팀·직속 팀 완료·끝난 팀은 거절', () => {
    const e = setup();
    const A = e.team('A'); const B = e.team('B'); const C = e.team('C');
    const S = e.orch.createStanding({ name: 'S', project_id: null, template_id: 'tpl-ops', brief: '' }).id;
    e.waits.register(B, { on: A }, '총괄'); e.waits.register(C, { on: B }, '총괄');
    expect(() => e.waits.register(A, { on: C }, '총괄')).toThrow(/순환/);
    expect(() => e.waits.register(A, { on: A }, '총괄')).toThrow(ConflictError);
    expect(() => e.waits.register(A, { on: '없음' }, '총괄')).toThrow(/그런 팀이 없습니다/);
    expect(() => e.waits.register(A, { on: S }, '총괄')).toThrow(/직속 팀은 끝나지/);
    e.store.updateTeam(C, { state: 'failed' });
    expect(() => e.waits.register(A, { on: C }, '총괄')).toThrow(/이미 끝난/);
    expect(e.waits.register(B, { on: A }, '총괄').status).toBe('waiting'); // 같은 것은 한 번만
    expect(e.store.teamWaits(B)).toHaveLength(1);
  });

  it('선행 팀 실패 → 총괄 사건 한 번(기다림 유지), 다시 살아 완료하면 저절로 풀림', async () => {
    const e = setup();
    const A = e.team('A'); const B = e.team('B', [{ team_id: A, cond: 'done', name: 'A' }]);
    await e.orch.cancel(A);
    expect(e.events('dep_failed')).toHaveLength(1); e.waits.tick(); e.waits.tick();
    expect(e.events('dep_failed')).toHaveLength(1);
    expect(e.st(B)).toMatchObject({ state: 'paused', pause_kind: 'deps' });
    expect(e.store.teamWaits(B)[0]).toMatchObject({ blocked: true });
    e.store.updateTeam(A, { state: 'queued' }); e.waits.tick();
    expect(e.store.teamWaits(B)[0]).toMatchObject({ blocked: false });
    e.store.updateTeam(A, { state: 'done' }); e.waits.tick();
    expect(e.st(B).state).toBe('queued');
  });

  it('선행 팀을 완료 없이 정리(보관)하면 막힘 사건', async () => {
    const e = setup();
    const A = e.team('A'); e.team('B', [{ team_id: A, cond: 'done', name: 'A' }]);
    await e.orch.closeTask(A);
    expect(JSON.parse(e.events('dep_failed')[0]!.payload).why).toContain('보관');
  });

  it('PR 병합: 열린 PR 에 묶이고 병합되면 풀림 · 닫히면 막힘 · 목록에 없으면 직접 확인', async () => {
    const e = setup();
    const A = e.team('A'); const B = e.team('B'); const C = e.team('C');
    for (const x of [A, B, C]) e.store.updateTeam(x, { project_id: e.pj.id });
    e.pr(7, 'OPEN', A);
    e.waits.register(B, { on: A, cond: 'pr_merged' }, '총괄');
    expect(e.store.teamWaits(B)[0]!.pr).toBe(7);
    e.waits.tick(); expect(e.st(B).pause_kind).toBe('deps');
    e.pr(7, 'CLOSED', A); e.waits.tick();
    expect(e.events('dep_failed')).toHaveLength(1);
    e.pr(7, 'MERGED', A); e.waits.tick();
    expect(e.st(B).state).toBe('queued');
    // 목록에 없는 PR 번호
    e.setFound('MERGED'); e.waits.register(C, { pr: 3 }, '총괄'); expect(e.st(C).pause_kind).toBe('deps');
    await new Promise((r) => setTimeout(r, 5)); e.waits.tick();
    expect(e.st(C).state).toBe('queued'); expect(e.lookups).toContain('#3');
  });

  it('PR 병합: 앞으로 만들 PR 을 기다리고, 팀이 PR 없이 완료하면 유예 뒤 막힘', () => {
    const e = setup();
    const A = e.team('A'); const B = e.team('B'); const C = e.team('C');
    for (const x of [A, B, C]) e.store.updateTeam(x, { project_id: e.pj.id });
    e.pr(5, 'MERGED', A); // 예전에 병합된 PR 은 세지 않는다
    e.waits.register(B, { on: A, cond: 'pr_merged' }, '총괄');
    e.waits.tick(); expect(e.st(B).pause_kind).toBe('deps');
    e.store.updateTeam(A, { state: 'done', finished_at: new Date().toISOString() });
    e.waits.tick(); expect(e.events('dep_failed')).toHaveLength(0);
    e.waits.tick(Date.now() + NO_PR_GRACE_MS + 1000); expect(e.events('dep_failed')).toHaveLength(1);
    e.pr(9, 'MERGED', A); e.waits.tick(); expect(e.st(B).state).toBe('queued');
  });

  it('서버 재시작: 기다림이 유지되고, 꺼진 동안 끝난 선행 팀도 잡아 이어서', async () => {
    const e = setup();
    const A = e.team('A'); const B = e.team('B', [{ team_id: A, cond: 'done', name: 'A' }]);
    const re = e.make(); re.orch.recover();
    expect(e.st(B)).toMatchObject({ state: 'paused', pause_kind: 'deps' });
    e.store.updateTeam(A, { state: 'done' }); re.waits.tick();
    expect(e.st(B).state).toBe('queued');
    // 전하기 전에 또 재시작해도 알림은 남는다
    const re2 = e.make(); e.scripts.set(B, (s) => { tools(s).report('done', 'x'); });
    await re2.orch.start(B); await re2.orch.idle();
    expect(e.prompts.at(-1)!.prompt).toContain('기다리던 다른 팀 조건이 풀렸다');
  });

  it('기다리는 팀에 온 지시는 바로 처리하고 다시 기다린다 · 사용자 재개는 기다림을 푼다 · 총괄 취소도 이어서', async () => {
    const e = setup();
    const A = e.team('A'); const B = e.team('B');
    e.scripts.set(B, (s, n) => { if (n === 1) tools(s).waitForTeam({ team: A }); });
    await e.orch.start(B); await e.orch.idle();
    expect(e.orch.message(B, '문서도 고쳐', 'user')).toBe('delivered'); await e.orch.idle();
    expect(e.prompts.at(-1)!.prompt).toContain('문서도 고쳐');
    expect(e.st(B)).toMatchObject({ state: 'paused', pause_kind: 'deps' });
    e.scripts.set(B, (s) => { tools(s).report('done', 'x'); });
    await e.orch.resume(B, 'user'); await e.orch.idle();
    expect(e.prompts.at(-1)!.prompt).toContain('기다리지 않기로 함(사용자)');
    expect(e.store.teamWaits(B)).toHaveLength(0);
    const C = e.team('C', [{ team_id: A, cond: 'done', name: 'A' }]);
    expect(e.waits.cancel(C, null, '총괄')).toBe(1); expect(e.st(C).state).toBe('queued');
  });

  it('조건이 여럿이면 모두 풀려야 이어서 · 사용자가 직접 멈춘 팀은 풀려도 켜지 않음', async () => {
    const e = setup();
    const A = e.team('A'); const A2 = e.team('A2');
    const B = e.team('B', [{ team_id: A, cond: 'done', name: 'A' }, { team_id: A2, cond: 'done', name: 'A2' }]);
    e.store.updateTeam(A, { state: 'done' }); e.waits.tick(); expect(e.st(B).pause_kind).toBe('deps');
    await e.orch.pause(B, 'user', '잠깐');
    e.store.updateTeam(A2, { state: 'done' }); e.waits.tick();
    expect(e.st(B)).toMatchObject({ state: 'paused', pause_kind: 'user' });
    await e.orch.resume(B, 'user'); expect(e.st(B).state).toBe('queued');
  });

  it('승인 전 제안을 기다림: 거절되면 막힘, 승인되면 그 팀으로 이어짐', () => {
    const e = setup();
    const mk = (title: string) => e.store.insertProposal({ project_id: null, title, instruction: '', brief: '', template_id: null, roles: [], priority: 'normal', budget_usd: null, note: '' }).id;
    const p1 = mk('앞'); const p2 = mk('앞2');
    const B = e.team('B', [{ proposal_id: p1, cond: 'done', name: '앞' }]);
    const C = e.team('C', [{ proposal_id: p2, cond: 'done', name: '앞2' }]);
    e.store.updateProposal(p1, { status: 'rejected' }); e.waits.tick();
    expect(e.store.teamWaits(B)[0]!.blocked).toBe(true);
    const a = e.orch.createFromProposal(p2); e.waits.tick();
    expect(e.store.teamWaits(C)[0]!.team_id).toBe(a.id);
    e.store.updateTeam(a.id, { state: 'done' }); e.waits.tick(); expect(e.st(C).state).toBe('queued');
  });

  it('직속 팀: 쉬면서 기다리다 풀리면 깨어난다', async () => {
    const e = setup();
    const A = e.team('A'); const S = e.orch.createStanding({ name: 'S', project_id: null, template_id: 'tpl-ops', brief: '' }).id;
    e.waits.register(S, { on: A, note: '통합 확인' }, '총괄');
    expect(e.st(S).state).toBe('idle');
    e.store.updateTeam(A, { state: 'done' }); e.waits.tick(); await new Promise((r) => setTimeout(r, 10)); await e.orch.idle();
    expect(e.prompts.at(-1)).toMatchObject({ team: S }); expect(e.prompts.at(-1)!.prompt).toContain('통합 확인');
  });
});
