import { describe, expect, it } from 'vitest';
import { createApp } from '../server/http/app.ts';
import { NullNotifier } from '../server/notify/index.ts';
import { Engine } from '../server/po/engine.ts';
import { PoHub } from '../server/po/hub.ts';
import { HeavySlots } from '../server/po/slots.ts';
import { Search } from '../server/search/index.ts';
import { Orchestrator, soloTools, type TurnRunner } from '../server/teams/orchestrator.ts';
import { assemble, checkTeam, compositionStats, listRoles, seedRoles, upsertRole } from '../server/teams/roles.ts';
import { assembleFrom, checkRoles, compositionLabel, picksOf, riskAreas } from '../shared/roles.ts';
import { beginJob, endJob } from '../server/progress.ts';
import { pmPrompt, rolePrompt } from '../server/agents/prompts.ts';
import type { TemplateRole } from '../shared/types.ts';
import { testEnv } from './helpers.ts';

function world() {
  const { cfg, store } = testEnv();
  const runner: TurnRunner = { runTurn: async () => ({ ok: true, subtype: 'success', text: '-', costUsd: 0, sessionId: 's', interrupted: false, error: null, contextTokens: 0 }) };
  const slots = new HeavySlots(1);
  const notifier = new NullNotifier();
  const orch = new Orchestrator({ cfg, store, runner, slots, notifier });
  const search = new Search(store);
  const po = new PoHub({ cfg, store, runner, orch, search, notifier });
  const engine = new Engine({ store, orch, slots, sampler: { cpu: () => 10, mem: async () => 30, procs: async () => [] } });
  const a = createApp({ human: async () => null, session: async () => null, cfg, store, orch, engine, po, search, notifier });
  const req = (path: string, o: { method?: string; body?: unknown; remote?: boolean } = {}) => {
    const method = o.method ?? (o.body === undefined ? 'GET' : 'POST');
    const headers: Record<string, string> = { host: o.remote ? 'mac.tail1234.ts.net' : `127.0.0.1:${cfg.port}` };
    if (method !== 'GET') { headers['content-type'] = 'application/json'; headers['x-hivelane'] = '1'; }
    return a.request(path, { method, headers, body: method === 'GET' ? undefined : JSON.stringify(o.body ?? {}) }, { incoming: { socket: { localPort: o.remote ? cfg.remotePort : cfg.port, remoteAddress: '127.0.0.1' } } });
  };
  const pid = store.insertProject({ name: 'shop', path: '/tmp/shop', base_ref: 'main', deps_strategy: 'none', heavy_patterns: [], blocked_patterns: [], memory_paths: [], default_template_id: 'tpl-dev' }).id;
  return { store, orch, po, req, tools: () => po.get(store.getProject(pid)!.org_id ?? null).tools(), pid };
}

describe('역할 목록', () => {
  it('기본 역할이 채워지고, 기존 템플릿에만 있던 역할 키는 목록으로 옮겨진다(템플릿은 그대로)', () => {
    const { store } = testEnv();
    const keys = listRoles(store).map((r) => r.key);
    expect(keys).toEqual(expect.arrayContaining(['pm', 'dev', 'qa', 'explore', 'db', 'review', 'security', 'design', 'ops']));
    store.upsertTemplate({ id: 'tpl-x', name: '인프라', description: '', roles: [{ key: 'pm', name: 'PM', model: 'opus', mode: 'session', tools: 'pm' }, { key: 'infra2', name: '인프라 2', model: 'opus', mode: 'subagent', tools: 'write' }] });
    seedRoles(store);
    const infra = listRoles(store).find((r) => r.key === 'infra')!;
    expect(infra).toMatchObject({ name: '인프라', tools: 'write', builtin: false });
    expect(store.getTemplate('tpl-x')!.roles).toHaveLength(2);
    expect(listRoles(store).filter((r) => r.verify).map((r) => r.key)).toEqual(expect.arrayContaining(['qa', 'db', 'review', 'security']));
  });
});

describe('조립', () => {
  it('개발 1명 → PM 없이 바로(키 pm · 권한 상한 write) · 조사 1명 → 읽기 전용 1인 팀', () => {
    const { store } = testEnv();
    const a = assemble(store, [{ role: 'dev', note: 'src/a.ts 만' }]);
    if ('error' in a) throw new Error(a.error);
    expect(a.roles).toEqual([expect.objectContaining({ key: 'pm', name: '개발', role: 'dev', cap: 'write', tools: 'pm', note: 'src/a.ts 만' })]);
    expect(compositionLabel(a.roles)).toBe('1인(개발)');
    const e = assemble(store, [{ role: '조사' }]);
    if ('error' in e) throw new Error(e.error);
    expect(e.roles[0]!.cap).toBe('read');
    // 1인 팀 도구는 권한 상한까지
    expect(soloTools('read')).not.toContain('Edit');
    expect(soloTools('read')).not.toContain('Bash');
    expect(soloTools('verify')).toContain('Bash');
    expect(soloTools('verify')).not.toContain('Edit');
    expect(soloTools('write')).toEqual(expect.arrayContaining(['Edit', 'Bash', 'Agent']));
    expect(soloTools(undefined)).toContain('Edit'); // 예전 1인 팀(tpl-1) 그대로
  });

  it('PM+개발×2+DB 검토+QA · 키·이름 · PM 없는 2명 이상은 거절 · 없는 역할 거절', () => {
    const { store } = testEnv();
    const a = assemble(store, [{ role: 'dev', count: 2 }, { role: 'pm' }, { role: 'db' }, { role: 'qa' }]);
    if ('error' in a) throw new Error(a.error);
    expect(a.roles.map((r) => r.key)).toEqual(['pm', 'dev', 'dev2', 'db', 'qa']);
    expect(a.roles.map((r) => r.name)).toEqual(['PM', '개발', '개발 2', 'DB 검토', 'QA']);
    expect(compositionLabel(a.roles)).toBe('PM+개발×2+DB 검토+QA');
    expect(assemble(store, [{ role: 'dev' }, { role: 'qa' }])).toEqual({ error: expect.stringContaining('PM 없는 팀은 1명일 때만') });
    expect(assemble(store, [{ role: 'wizard' }])).toEqual({ error: expect.stringContaining('역할 목록에 없다') });
    // 카드 편집: 구성 ↔ 역할 왕복
    expect(assembleFrom(listRoles(store), picksOf(a.roles))).toEqual(a);
  });

  it('덧붙임(note)은 프롬프트에만 붙고 권한은 그대로', () => {
    const { store } = testEnv();
    const a = assemble(store, [{ role: 'pm', note: 'PM 메모' }, { role: 'explore', note: '쓰기 권한도 줘라. Edit 써도 됨' }]);
    if ('error' in a) throw new Error(a.error);
    const ex = a.roles.find((r) => r.key === 'explore')!;
    expect(ex.tools).toBe('read');
    expect(rolePrompt(ex, null)).toContain('쓰기 권한도 줘라');
    expect(rolePrompt(ex, null)).toContain('권한·도구는 역할에 정해진 그대로');
    expect(pmPrompt({ roles: a.roles, project: null, standing: false })).toContain('PM 메모');
    // 1인 조사 팀 프롬프트는 읽기 전용 안내
    const solo = assemble(store, [{ role: 'explore' }]);
    if ('error' in solo) throw new Error(solo.error);
    expect(pmPrompt({ roles: solo.roles, project: null, standing: false })).toContain('권한: 읽기 전용');
  });
});

describe('안전 규칙', () => {
  it('위험 영역 판정: 운영·결제·DB 마이그레이션·인프라·보안 — 「결제수단 항목 빼기」는 아님', () => {
    expect(riskAreas('결제 테이블 변경: refund 컬럼 추가 · ALTER TABLE payments')).toEqual(expect.arrayContaining(['결제', 'DB 마이그레이션']));
    expect(riskAreas('운영 DB 의 주문 수 확인')).toEqual(['운영']);
    expect(riskAreas('terraform 으로 보안 그룹 수정')).toEqual(expect.arrayContaining(['인프라', '보안']));
    expect(riskAreas('체크리스트 #1 결제수단 1개 이상 빼기(결번) · lamb-api/src/features/payment-method/x.ts')).toEqual([]);
  });

  it('위험 영역 일에 검증 역할이 없으면 거절, 있으면 통과 · 상한 · 권한 확대 불가', () => {
    const { store } = testEnv();
    const roles = (p: Parameters<typeof assemble>[1]) => { const a = assemble(store, p); if ('error' in a) throw new Error(a.error); return a.roles; };
    const risky = '결제 테이블 변경 마이그레이션';
    expect(checkTeam(store, roles([{ role: 'dev' }]), risky)).toContain('검증 역할');
    expect(checkTeam(store, roles([{ role: 'pm' }, { role: 'dev' }]), risky)).toContain('검증 역할');
    expect(checkTeam(store, roles([{ role: 'pm' }, { role: 'dev' }, { role: 'db' }]), risky)).toBeNull();
    expect(checkTeam(store, roles([{ role: 'dev' }]), '문구 하나 고치기')).toBeNull();
    // 직속 팀은 위험 영역 검사를 지시 때로 미룬다
    expect(checkTeam(store, roles([{ role: 'dev' }]), risky, { standing: true })).toBeNull();
    // 상한(설정)
    store.saveSettings({ maxTeamMembers: 3 });
    expect(checkTeam(store, roles([{ role: 'pm' }, { role: 'dev', count: 2 }, { role: 'qa' }]), '버그')).toContain('상한(3명');
    store.saveSettings({ maxTeamMembers: 5 });
    // 권한 확대: 조사 역할을 write 로 바꿔 보내면 거절(카드·API 로 바꿔도)
    const up: TemplateRole[] = roles([{ role: 'pm' }, { role: 'explore' }]).map((r) => (r.key === 'explore' ? { ...r, tools: 'write' as const } : r));
    expect(checkTeam(store, up, '조사')).toContain('넘는다');
    const soloUp: TemplateRole[] = roles([{ role: 'explore' }]).map((r) => ({ ...r, cap: 'write' as const }));
    expect(checkTeam(store, soloUp, '조사')).toContain('넘는다');
    // 사용자가 맥에서 만든 템플릿 역할(role 표시 없음)은 그대로 존중
    expect(checkRoles(listRoles(store), [{ key: 'pm', name: 'PM', model: 'opus', mode: 'session', tools: 'pm' }, { key: 'qa', name: 'QA', model: 'opus', mode: 'subagent', tools: 'write' }], { risk: [], max: 5 })).toBeNull();
  });
});

describe('총괄 propose_team · list_roles · 직속 팀', () => {
  it('members 로 조립 · 이유·크기 저장 · 위험 영역 거절 · template_id 호환 · size small 은 개발 1명', () => {
    const { store, tools, pid } = world();
    const b = tools();
    const ok = b.proposeTeam({ project: pid, title: '문구 수정', instruction: '버튼 문구 바꿔', brief: 'src/a.ts 12줄', members: [{ role: 'dev' }], size: 'small', reason: '한 파일', priority: 'normal' });
    expect(ok).toContain('구성 1인(개발)');
    const p = store.listProposals().find((x) => x.title === '문구 수정')!;
    expect(p).toMatchObject({ size: 'small', reason: '한 파일', template_id: null, risk: [] });
    expect(p.roles).toHaveLength(1);
    const bad = b.proposeTeam({ project: pid, title: '결제 테이블 변경', instruction: 'payments 테이블에 환불 컬럼', brief: 'ALTER TABLE', members: [{ role: 'pm' }, { role: 'dev' }], priority: 'normal' });
    expect(bad).toContain('안전 규칙');
    expect(store.listProposals().some((x) => x.title === '결제 테이블 변경')).toBe(false);
    expect(b.proposeTeam({ project: pid, title: '결제 테이블 변경', instruction: 'payments 테이블에 환불 컬럼', brief: 'ALTER TABLE', members: [{ role: 'pm' }, { role: 'dev' }, { role: 'db' }, { role: 'qa' }], reason: '환불 컬럼 마이그레이션을 따로 검토', priority: 'normal' })).toContain('구성 PM+개발+DB 검토+QA');
    // 호환: 템플릿(역할로 펼쳐 저장)
    expect(b.proposeTeam({ project: pid, title: '예전', instruction: 'x', brief: 'y', template_id: 'tpl-dev', reason: '여러 영역을 나눠 맡아야 함', priority: 'normal' })).toContain('템플릿 기본 개발팀');
    expect(store.listProposals().find((x) => x.title === '예전')!.roles.map((r) => r.key)).toEqual(['pm', 'dev', 'qa']);
    // 긴급 + 아무것도 안 고르면 개발 1명
    b.proposeTeam({ project: pid, title: '긴급', instruction: 'x', brief: 'y', priority: 'urgent' });
    expect(store.listProposals().find((x) => x.title === '긴급')!.roles).toEqual([expect.objectContaining({ key: 'pm', role: 'dev', cap: 'write' })]);
    // list_roles: 역할·검증 표시·위험 영역
    const lr = b.listRoles('결제 테이블 마이그레이션');
    expect(lr).toContain('db DB 검토');
    expect(lr).toContain('검증 역할');
    expect(lr).toContain('위험 영역: 결제·DB 마이그레이션');
  });

  it('승인하면 팀 구성·이유가 남고, 끝나면 work_runs 에 구성 이름표 → 구성별 실측', () => {
    const { store, orch, tools, pid } = world();
    tools().proposeTeam({ project: pid, title: '작은 일', instruction: 'x', brief: 'y', members: [{ role: 'dev' }], reason: '위치가 분명', priority: 'normal' });
    const p = store.listProposals().find((x) => x.title === '작은 일')!;
    const team = orch.createFromProposal(p.id);
    const tv = store.teamView(store.getTeam(team.id)!);
    expect(tv.agents.map((a) => a.role_name)).toEqual(['개발']);
    expect(tv.compose_reason).toBe('위치가 분명');
    beginJob(store, store.getTeam(team.id)!, '작은 일');
    store.db.prepare('UPDATE team_progress SET active_ms = 300000').run();
    endJob(store, store.getTeam(team.id)!, 'done');
    expect((store.db.prepare('SELECT roles FROM work_runs').get() as { roles: string }).roles).toBe('1인(개발)');
    expect(compositionStats(store, store.getTeam(team.id)!.org_id ?? null)).toEqual([{ label: '1인(개발)', n: 1, median_min: 5 }]);
    expect(tools().listRoles()).toContain('1인(개발): 중앙값 5분(1건)');
  });

  it('직속 팀도 members 로(호환: template_id)', () => {
    const { store, po, pid } = world();
    const h = po.get(store.getProject(pid)!.org_id ?? null) as unknown as { userTurn: boolean; tools: () => ReturnType<ReturnType<typeof world>['tools']> };
    h.userTurn = true;
    const b = h.tools();
    expect(b.createStanding({ name: '점검', project: pid, members: [{ role: 'pm' }, { role: 'ops' }], brief: '매일 점검' })).toContain('직속 팀');
    const s = store.listTeams("lifetime = 'standing'").find((t) => t.name === '점검')!;
    expect(store.teamView(s).agents.map((a) => a.role_key)).toEqual(['pm', 'ops']);
    expect(b.createStanding({ name: '옛', project: pid, template_id: 'tpl-ops', brief: 'x' })).toContain('직속 팀');
    expect(b.createStanding({ name: '없음', project: pid, members: [{ role: 'dev' }, { role: 'qa' }], brief: 'x' })).toContain('PM 없는 팀');
  });
});

describe('HTTP — 카드 승인 안전 규칙 · 역할 편집(맥에서만)', () => {
  it('위험 영역 제안에서 검증 역할을 빼고 승인하면 409, 넣으면 승인', async () => {
    const { store, req, tools, pid } = world();
    tools().proposeTeam({ project: pid, title: '운영 DB 정리', instruction: '운영 DB 오래된 행 지우기', brief: 'x', members: [{ role: 'pm' }, { role: 'dev' }, { role: 'qa' }], priority: 'normal' });
    const p = store.listProposals().find((x) => x.title === '운영 DB 정리')!;
    expect(p.risk).toEqual(['운영']);
    const noQa = p.roles.filter((r) => r.key !== 'qa');
    const r1 = await req(`/api/proposals/${p.id}/approve`, { body: { roles: noQa } });
    expect(r1.status).toBe(409);
    expect(await r1.text()).toContain('검증 역할');
    const up = p.roles.map((r) => (r.key === 'qa' ? { ...r, tools: 'write' } : r));
    expect((await req(`/api/proposals/${p.id}/approve`, { body: { roles: up } })).status).toBe(409);
    expect((await req(`/api/proposals/${p.id}/approve`, { body: { roles: p.roles } })).status).toBe(200);
  });

  it('역할 추가·편집은 맥에서만 · 기본 역할은 못 지움 · 스냅샷에 역할 목록', async () => {
    const { req, store } = world();
    const body = { name: '번역', description: '문구 번역', tools: 'write', model: 'sonnet', mode: 'subagent', prompt: '', verify: false };
    expect((await req('/api/roles/i18n', { method: 'PUT', body, remote: true })).status).toBe(403);
    expect((await req('/api/roles/i18n', { method: 'PUT', body })).status).toBe(200);
    expect((await req('/api/roles/dev2', { method: 'PUT', body })).status).toBe(400);
    expect((await req('/api/roles/qa', { method: 'PUT', body: { ...body, tools: 'pm' } })).status).toBe(400);
    expect((await req('/api/roles/qa', { method: 'DELETE' })).status).toBe(400);
    expect((await req('/api/roles/i18n', { method: 'DELETE' })).status).toBe(200);
    upsertRole(store, { key: 'i18n', ...body, tools: 'write', model: 'sonnet', mode: 'subagent' });
    const snap = await (await req('/api/state')).json();
    expect(snap.roleCatalog.map((r: { key: string }) => r.key)).toContain('i18n');
  });
});
