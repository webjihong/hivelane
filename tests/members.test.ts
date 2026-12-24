import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { TurnResult, TurnSpec } from '../server/agents/runner.ts';
import { createApp } from '../server/http/app.ts';
import { NullNotifier } from '../server/notify/index.ts';
import { PoAgent } from '../server/po/agent.ts';
import { Engine } from '../server/po/engine.ts';
import { PoHub } from '../server/po/hub.ts';
import { HeavySlots } from '../server/po/slots.ts';
import { Search } from '../server/search/index.ts';
import { Orchestrator, type TurnRunner } from '../server/teams/orchestrator.ts';
import { assemble, listRoles, seedRoles } from '../server/teams/roles.ts';
import { sleep } from '../server/util.ts';
import { picksExact, planMembers } from '../shared/roles.ts';
import type { MemberPick } from '../shared/types.ts';
import { makeRepo, testEnv } from './helpers.ts';

const BASE: MemberPick[] = [{ role: 'pm' }, { role: 'dev', count: 3 }, { role: 'qa' }];
const PLUS: MemberPick[] = [{ role: 'pm' }, { role: 'dev', count: 3 }, { role: 'security' }, { role: 'qa' }];

function setup(picks = BASE, brief = '쇼핑몰 화면을 개발한다') {
  const { cfg, store } = testEnv();
  seedRoles(store);
  store.saveSettings({ maxTeamMembers: 6 });
  const specs: { prompt: string; resume: string | null; subs: string[] }[] = [];
  let gate: Promise<void> | null = null;
  const runner: TurnRunner = { async runTurn(spec: TurnSpec): Promise<TurnResult> {
    specs.push({ prompt: spec.prompt, resume: spec.resume ?? null, subs: Object.keys(spec.subagents ?? {}) });
    if (gate) await gate;
    return { ok: true, subtype: 'success', text: '끝', costUsd: 0, sessionId: 'pm-s', interrupted: false, error: null, contextTokens: 10 };
  } };
  const notifier = new NullNotifier();
  const slots = new HeavySlots(2);
  const make = () => new Orchestrator({ cfg, store, runner, slots, notifier });
  const project = store.insertProject({ name: 'p', path: makeRepo(), base_ref: 'main', deps_strategy: 'none', heavy_patterns: [], blocked_patterns: [], memory_paths: [], default_template_id: null });
  const orch = make();
  const a = assemble(store, picks);
  if ('error' in a) throw new Error(a.error);
  const id = orch.createStanding({ name: '개발팀', project_id: project.id, template_id: null, roles: a.roles, brief }).id;
  const work = async (o = orch) => { o.message(id, '일해라', 'user'); await sleep(20); for (let i = 0; i < 200 && o.isRunning(id); i++) await sleep(20); };
  const hold = () => { let free = () => {}; gate = new Promise((r) => { free = () => { gate = null; r(); }; }); return () => free(); };
  const keys = () => store.teamAgents(id).map((x) => x.role_key).sort();
  return { cfg, store, runner, notifier, slots, orch, make, id, specs, work, hold, keys };
}

describe('직속 팀 구성 바꾸기', () => {
  it('pm+dev×3+qa → 보안 검토 추가: 같은 id·PM 세션·작업 폴더·브랜치·남는 팀원 세션 유지, PM 에게 다음 턴에 한 번 알림', async () => {
    const e = setup();
    await e.work();
    const dev2 = e.store.agentByRole(e.id, 'dev2')!;
    e.store.updateAgent(dev2.id, { session_id: 'dev2-s' });
    const t0 = e.store.getTeam(e.id)!; const pm0 = e.store.agentByRole(e.id, 'pm')!;
    const n = e.specs.length;
    const r = e.orch.setMembers(e.id, PLUS);
    expect(r.status).toBe('applied');
    expect([r.plan.added.map((x) => x.key), r.plan.removed, r.plan.kept.map((x) => x.key)]).toEqual([['security'], [], ['pm', 'dev', 'dev2', 'dev3', 'qa']]);
    const t1 = e.store.getTeam(e.id)!;
    expect(t1).toMatchObject({ id: t0.id, worktree_path: t0.worktree_path, branch: t0.branch, base_sha: t0.base_sha, state: 'idle' });
    expect(t1.worktree_path).toBeTruthy();
    expect(e.store.agentByRole(e.id, 'pm')).toMatchObject({ id: pm0.id, session_id: 'pm-s' });
    expect(e.store.agentByRole(e.id, 'dev2')).toMatchObject({ id: dev2.id, session_id: 'dev2-s' });
    expect(e.store.agentByRole(e.id, 'pm')!.system_prompt).toContain('key: security');
    expect(e.specs).toHaveLength(n); // 알리려고 깨우지는 않는다
    await e.work();
    expect(e.specs.at(-1)).toMatchObject({ resume: 'pm-s', subs: ['dev', 'dev2', 'dev3', 'security', 'qa'] });
    expect(e.specs.at(-1)!.prompt).toMatch(/팀 구성이 바뀌었다[\s\S]*보안 검토\(security\) · 새로 옴: 인증·권한[\s\S]*일해라/);
    await e.work();
    expect(e.specs.at(-1)!.prompt).not.toContain('팀 구성이 바뀌었다');
    // 서버 재시작 뒤에도 유지
    const o2 = e.make(); o2.recover();
    expect(o2.rolesOf(e.id).map((x) => x.key)).toEqual(['pm', 'dev', 'dev2', 'dev3', 'security', 'qa']);
    expect(e.orch.setMembers(e.id, PLUS).status).toBe('same');
  });

  it('제거·인원 변경: 세션만 끊고 기록은 남으며, 다시 더하면 새 팀원 · 덧붙임이 같은 사람을 남긴다', () => {
    const e = setup([{ role: 'pm' }, { role: 'dev', note: 'A' }, { role: 'dev', note: 'B' }, { role: 'dev', note: 'C' }, { role: 'qa' }]);
    const [d2, d3] = [e.store.agentByRole(e.id, 'dev2')!, e.store.agentByRole(e.id, 'dev3')!];
    e.store.updateAgent(d2.id, { session_id: 'x' });
    e.store.addAgentEvent({ agent_id: d2.id, team_id: e.id, kind: 'text', body: '하던 일' });
    const r = e.orch.setMembers(e.id, [{ role: 'pm' }, { role: 'dev', note: 'A' }, { role: 'dev', note: 'C' }, { role: 'qa' }]);
    expect(r.plan.removed.map((x) => x.key)).toEqual(['dev2']);
    expect(e.keys()).toEqual(['dev', 'dev3', 'pm', 'qa']);
    expect(e.store.agentByRole(e.id, 'dev3')!.id).toBe(d3.id);
    expect(e.store.teamDetail(e.id)!.former).toMatchObject([{ id: d2.id, role_key: 'dev2', role_name: '개발 2' }]);
    expect(e.store.getAgent(d2.id)!.session_id).toBeNull();
    expect(e.store.agentDetail(d2.id)!.events).toHaveLength(1);
    e.orch.setMembers(e.id, [{ role: 'pm' }, { role: 'dev', count: 3 }, { role: 'qa' }]);
    expect(e.keys()).toEqual(['dev', 'dev2', 'dev3', 'pm', 'qa']);
    expect(e.store.agentByRole(e.id, 'dev2')!.id).not.toBe(d2.id);
    expect(e.orch.rolesOf(e.id).find((x) => x.key === 'dev3')!.note).toBe('C'); // note 를 생략하면 유지
  });

  it('1인 ↔ 여러 명: 그 세션이 PM 을 이어 맡고, 모델·계정·사용자가 고친 역할 값은 남는 팀원에게 그대로', async () => {
    const e = setup([{ role: 'dev' }]);
    await e.work();
    e.orch.setMembers(e.id, [{ role: 'pm' }, { role: 'dev' }, { role: 'qa' }]);
    expect(e.store.agentByRole(e.id, 'pm')!.session_id).toBe('pm-s');
    expect(e.keys()).toEqual(['dev', 'pm', 'qa']);
    e.orch.setMembers(e.id, [{ role: 'explore' }]);
    expect(e.orch.rolesOf(e.id)).toMatchObject([{ key: 'pm', role: 'explore', cap: 'read' }]);
    expect(e.keys()).toEqual(['pm']);
    const cur = [{ key: 'pm', name: 'PM', model: 'opus', mode: 'session', tools: 'pm', account: 'a1' }, { key: 'dev', name: '개발', model: 'haiku', mode: 'session', tools: 'write', prompt: '내 지시' }] as const;
    const p = planMembers(listRoles(e.store), cur as never, [{ role: 'pm' }, { role: 'dev', count: 2 }]);
    expect(p).toMatchObject({ roles: [cur[0], cur[1], { key: 'dev2', model: 'opus' }] });
    expect(picksExact(cur as never)).toEqual([{ role: 'pm', count: 1 }, { role: 'dev', count: 1 }]);
  });

  it('일하는 중이면 예약 → 끝나면 적용 · 취소 · 재시작에도 유지 · 그사이 상한이 줄면 버리고 알림', async () => {
    const e = setup();
    let free = e.hold();
    e.orch.message(e.id, '긴 일', 'user');
    for (let i = 0; i < 100 && !e.specs.length; i++) await sleep(20);
    expect(e.orch.setMembers(e.id, PLUS).status).toBe('queued');
    expect(e.keys()).not.toContain('security');
    expect(e.store.teamView(e.store.getTeam(e.id)!).members_pending).toMatchObject({ picks: PLUS, by: '사용자' });
    expect(e.orch.cancelMembers(e.id)).toBe(true);
    expect(e.orch.cancelMembers(e.id)).toBe(false);
    e.orch.setMembers(e.id, PLUS);
    free(); await e.orch.idle();
    expect(e.keys()).toContain('security');
    expect(e.store.teamView(e.store.getTeam(e.id)!).members_pending).toBeNull();

    // 알리기 전에 되돌리면 알림도 없다
    e.orch.setMembers(e.id, BASE); await e.work();
    expect(e.specs.at(-1)!.prompt).not.toContain('팀 구성이 바뀌었다');
    e.orch.setMembers(e.id, PLUS); await e.work();
    expect(e.specs.at(-1)!.prompt).toContain('새로 옴');

    // 일하던 중 서버가 꺼짐 → 다시 뜨면 이어서 일하기 전에 적용
    e.store.updateTeam(e.id, { state: 'running' });
    expect(e.orch.setMembers(e.id, BASE).status).toBe('queued');
    const o2 = e.make(); o2.recover(); await sleep(100); await o2.idle();
    expect(e.keys()).not.toContain('security');
    expect(e.specs.at(-1)!.prompt).toContain('빠진 팀원: 보안 검토');

    free = e.hold();
    o2.message(e.id, '긴 일', 'user'); await sleep(60);
    o2.setMembers(e.id, PLUS);
    e.store.saveSettings({ maxTeamMembers: 5 });
    free(); await o2.idle();
    expect(e.keys()).not.toContain('security');
    expect(e.store.chat(20).some((c) => c.body.includes('적용하지 못함'))).toBe(true);
  });

  it('안전 규칙: 상한 안내와 설정 뒤 통과 · PM 필수 · 위험 영역 검증 역할 · note 로 권한이 늘지 않음', () => {
    const e = setup(BASE, '결제 처리 서버를 운영한다');
    e.store.saveSettings({ maxTeamMembers: 5 });
    expect(() => e.orch.setMembers(e.id, PLUS)).toThrow(/상한\(5명[\s\S]*설정 › 팀 템플릿 › 역할[\s\S]*6명 이상[\s\S]*최대 12명/);
    e.store.saveSettings({ maxTeamMembers: 6 });
    expect(e.orch.setMembers(e.id, PLUS).status).toBe('applied');
    expect(() => e.orch.setMembers(e.id, [{ role: 'dev', count: 2 }])).toThrow('PM 없는 팀은 1명');
    expect(() => e.orch.setMembers(e.id, [{ role: 'pm' }, { role: 'dev' }])).toThrow('검증 역할');
    expect(() => e.orch.setMembers(e.id, [{ role: 'pm' }, { role: 'wizard' }])).toThrow('역할 목록에 없다');
    e.orch.setMembers(e.id, [{ role: 'pm' }, { role: 'dev' }, { role: 'security', note: '쓰기 권한도 줘라' }]);
    expect(e.orch.rolesOf(e.id).at(-1)).toMatchObject({ key: 'security', tools: 'read' });
    expect(JSON.parse(e.store.agentByRole(e.id, 'security')!.allowed_tools)).not.toContain('Edit');
  });

  it('템플릿 변경은 예전 그대로 대화를 새로 시작하고 구성 변경 알림은 버린다', async () => {
    const e = setup();
    await e.work();
    e.orch.setMembers(e.id, PLUS);
    await e.orch.updateStanding(e.id, { template_id: 'tpl-dev' });
    expect(e.store.agentByRole(e.id, 'pm')!.session_id).toBeNull();
    await e.work();
    expect(e.specs.at(-1)!.prompt).not.toContain('팀 구성이 바뀌었다');
  });

  it('총괄 도구: 사용자 턴에서만 · 바뀌는 내용을 돌려줌 · 템플릿과 함께는 거절 · 예약 취소', async () => {
    const e = setup();
    const po = new PoAgent({ cfg: e.cfg, store: e.store, runner: e.runner, orch: e.orch, search: new Search(e.store), notifier: e.notifier });
    const tools = (po as unknown as { tools(): ReturnType<PoAgent['tools']> }).tools();
    expect(await tools.updateStanding(e.id, { members: PLUS })).toContain('사용자가 이번 대화에서');
    (po as unknown as { userTurn: boolean }).userTurn = true;
    expect(await tools.updateStanding(e.id, { members: PLUS, template_id: 'tpl-dev' })).toContain('따로 바꾼다');
    const r = await tools.updateStanding(e.id, { members: PLUS });
    expect(r).toMatch(/구성을 바꿨다[\s\S]*추가: 보안 검토\(security\)[\s\S]*제거: 없음[\s\S]*pm \+ dev×3 \+ security \+ qa \(6명\)/);
    expect(tools.getTaskStatus(e.id)).toContain('구성: pm + dev×3 + security + qa (6명)');
    e.store.updateTeam(e.id, { state: 'running' });
    expect(await tools.updateStanding(e.id, { members: BASE })).toContain('예약했다');
    expect(await tools.updateStanding(e.id, { cancel_members: true })).toContain('취소했다');
    e.store.saveSettings({ maxTeamMembers: 5 });
    expect(await tools.updateStanding(e.id, { name: '안 바뀜', members: PLUS.concat({ role: 'design' }) })).toContain('설정 › 팀 템플릿');
    expect(e.store.getTeam(e.id)!.name).toBe('개발팀');
  });

  it('HTTP: 맥에서만 · 상한 설정도 맥에서만(최대 12) · 화면이 그려진다', async () => {
    const e = setup();
    e.store.saveSettings({ ownerLogin: 'o@x' });
    const engine = new Engine({ store: e.store, orch: e.orch, slots: e.slots, sampler: { cpu: () => 10, mem: async () => 30, procs: async () => [] } });
    const po = new PoHub({ cfg: e.cfg, store: e.store, runner: e.runner, orch: e.orch, search: new Search(e.store), notifier: e.notifier });
    const app = createApp({ human: async () => null, session: async () => null, cfg: e.cfg, store: e.store, orch: e.orch, engine, po, search: new Search(e.store), notifier: e.notifier });
    const req = (path: string, method: string, body?: unknown, remote = false) => app.request(path, { method, headers: { host: remote ? 'mac.tail1234.ts.net' : `127.0.0.1:${e.cfg.port}`, 'content-type': 'application/json', 'x-hivelane': '1', ...(remote ? { 'tailscale-user-login': 'o@x' } : {}) }, body: body ? JSON.stringify(body) : undefined }, { incoming: { socket: { localPort: remote ? e.cfg.remotePort : e.cfg.port, remoteAddress: '127.0.0.1' } } } as never);
    const url = `/api/standing/${e.id}/members`;
    expect((await req(url, 'PUT', { members: PLUS }, true)).status).toBe(403);
    expect((await req('/api/settings', 'PUT', { maxTeamMembers: 7 }, true)).status).toBe(403);
    expect((await req('/api/settings', 'PUT', { maxTeamMembers: 13 })).status).toBe(400);
    expect((await req(url, 'PUT', { members: PLUS.concat({ role: 'design' }) })).status).toBe(409);
    expect(await (await req(url, 'PUT', { members: PLUS })).json()).toEqual({ status: 'applied' });
    const snap = await (await req('/api/state', 'GET')).json();
    const tm = snap.teams.find((x: { id: string }) => x.id === e.id);
    expect(tm.members).toHaveLength(6);
    expect(tm.members.some((m: { prompt?: string }) => m.prompt)).toBe(false);
    const g = globalThis as Record<string, unknown>;
    g.localStorage ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };
    g.window ??= { addEventListener: () => {}, removeEventListener: () => {}, scrollTo: () => {}, matchMedia: () => ({ matches: false, addEventListener: () => {} }) };
    g.location ??= { hash: '', search: '', pathname: '/', href: 'http://localhost/' };
    g.history ??= { replaceState: () => {} };
    const { MembersEditor } = await import('../web/src/Members.tsx');
    expect(renderToString(createElement(MembersEditor, { tm, snap }))).toContain('보안 검토');
    expect(renderToString(createElement(MembersEditor, { tm: { ...tm, members: undefined }, snap }))).toBe('');
  });
});

describe('업무 팀 구성 바꾸기', () => {
  const T1: MemberPick[] = [{ role: 'pm' }, { role: 'dev' }, { role: 'qa' }];
  const T2: MemberPick[] = [{ role: 'pm' }, { role: 'dev', count: 2 }, { role: 'qa' }];
  /** 업무 팀 하나를 만들어 돌린다. 턴마다 gate 를 기다리고, n 번째 턴에서 report 한다 */
  function task(instruction = '주문 화면을 고친다', reportAt = 99) {
    const e = setup();
    const a = assemble(e.store, T1); if ('error' in a) throw new Error(a.error);
    const p = e.store.insertProposal({ project_id: e.store.listProjects()[0]!.id, title: '업무', instruction, brief: instruction, template_id: null, roles: a.roles, priority: 'normal', budget_usd: null, note: '' });
    const id = e.orch.createFromProposal(p.id).id;
    const run = e.runner.runTurn.bind(e.runner);
    let n = 0;
    e.runner.runTurn = async (spec, h) => { const r = await run(spec, h); if (++n >= reportAt) (spec.toolsImpl as unknown as { report(s: string, t: string): string }).report('done', '다 했다'); return r; };
    const keys = () => e.store.teamAgents(id).map((x) => x.role_key).sort();
    const until = async (ok: () => boolean) => { for (let i = 0; i < 200 && !ok(); i++) await sleep(10); };
    return { ...e, id, keys, until };
  }

  it('일하는 중 예약 → 지금 턴이 끝나면 적용하고 새 구성으로 이어서: id·PM 대화·작업 폴더·브랜치·남는 팀원 유지', async () => {
    const e = task('주문 화면을 고친다', 2);
    const free = e.hold();
    void e.orch.start(e.id);
    await e.until(() => e.specs.length === 1);
    const dev = e.store.agentByRole(e.id, 'dev')!; e.store.updateAgent(dev.id, { session_id: 'dev-s' });
    const t0 = e.store.getTeam(e.id)!;
    expect(e.orch.setMembers(e.id, T2).status).toBe('queued');
    expect(e.keys()).toEqual(['dev', 'pm', 'qa']);
    expect(e.store.teamView(e.store.getTeam(e.id)!)).toMatchObject({ members_pending: { picks: T2 } });
    free(); await e.orch.idle();
    expect(e.keys()).toEqual(['dev', 'dev2', 'pm', 'qa']);
    expect(e.specs).toHaveLength(2); // 예약 알림 때문에 헛도는 턴이 없다
    expect(e.specs[1]).toMatchObject({ resume: 'pm-s', subs: ['dev', 'dev2', 'qa'] });
    expect(e.specs[1]!.prompt).toContain('팀 구성이 바뀌었다');
    expect(e.store.getTeam(e.id)).toMatchObject({ id: t0.id, worktree_path: t0.worktree_path, branch: t0.branch, base_sha: t0.base_sha });
    expect(e.store.agentByRole(e.id, 'dev')).toMatchObject({ id: dev.id, session_id: 'dev-s' });
  });

  it('쉬는 팀은 바로 · 재시작에도 예약 유지 · 끝난 팀과 위험 영역 검증 역할 제거는 거절', async () => {
    const e = task('결제 금액 계산을 고친다');
    expect(e.orch.setMembers(e.id, T2).status).toBe('applied');
    expect(() => e.orch.setMembers(e.id, [{ role: 'pm' }, { role: 'dev' }])).toThrow('검증 역할');
    e.store.updateTeam(e.id, { state: 'running' });
    expect(e.orch.setMembers(e.id, T1).status).toBe('queued');
    const o2 = e.make(); o2.recover();
    expect(e.keys()).toEqual(['dev', 'pm', 'qa']);
    e.store.updateTeam(e.id, { state: 'done' });
    expect(() => o2.setMembers(e.id, T2)).toThrow('끝난 팀');
    expect(e.store.teamView(e.store.getTeam(e.id)!).members).toBeUndefined();
  });

  it('총괄 도구: 사용자 턴에서만 · 총괄 판단만으로 검증 역할을 모두 빼지 못함 · 여러 명인 팀 확장', () => {
    const e = task();
    const po = new PoAgent({ cfg: e.cfg, store: e.store, runner: e.runner, orch: e.orch, search: new Search(e.store), notifier: e.notifier });
    const tools = (po as unknown as { tools(): ReturnType<PoAgent['tools']> }).tools();
    expect(tools.updateMembers(e.id, T2)).toContain('거절');
    const org = e.store.getTeam(e.id)!.org_id ?? 'o-default';
    e.store.updateOrg(org, { po_permits: true });
    expect(tools.updateMembers(e.id, [{ role: 'pm' }, { role: 'dev' }])).toContain('검증 역할을 모두 빼는');
    (po as unknown as { userTurn: boolean }).userTurn = true;
    expect(tools.updateMembers(e.id, T2)).toContain('구성을 바꿨다');
    expect(e.keys()).toEqual(['dev', 'dev2', 'pm', 'qa']);
    e.store.updateTeam(e.id, { state: 'running' });
    expect(tools.updateMembers(e.id, T1)).toContain('PM 의 지금 턴이 끝나는 대로');
    expect(tools.updateMembers(e.id, undefined, true)).toContain('취소했다');
  });
});
