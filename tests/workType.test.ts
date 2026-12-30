import { describe, expect, it } from 'vitest';
import { createApp } from '../server/http/app.ts';
import { NullNotifier } from '../server/notify/index.ts';
import { Engine } from '../server/po/engine.ts';
import { PoHub } from '../server/po/hub.ts';
import { HeavySlots } from '../server/po/slots.ts';
import { Search } from '../server/search/index.ts';
import { Orchestrator, type TurnRunner } from '../server/teams/orchestrator.ts';
import { listRoles, workTypeStats } from '../server/teams/roles.ts';
import { teamToolNames } from '../server/teams/tools.ts';
import { assembleFrom, compositionLabel, defaultPicks, overDefault, wantsReview } from '../shared/roles.ts';
import { beginJob, endJob } from '../server/progress.ts';
import { pmPrompt } from '../server/agents/prompts.ts';
import type { TeamTools } from '../server/teams/tools.ts';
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
  const req = (path: string, o: { body?: unknown } = {}) => {
    const method = o.body === undefined ? 'GET' : 'POST';
    const headers: Record<string, string> = { host: `127.0.0.1:${cfg.port}` };
    if (method !== 'GET') { headers['content-type'] = 'application/json'; headers['x-hivelane'] = '1'; }
    return a.request(path, { method, headers, body: method === 'GET' ? undefined : JSON.stringify(o.body ?? {}) }, { incoming: { socket: { localPort: cfg.port, remoteAddress: '127.0.0.1' } } });
  };
  const pid = store.insertProject({ name: 'shop', path: '/tmp/shop', base_ref: 'main', deps_strategy: 'none', heavy_patterns: [], blocked_patterns: [], memory_paths: [], default_template_id: 'tpl-dev' }).id;
  const org = store.getProject(pid)!.org_id ?? null;
  return { store, orch, po, req, tools: () => po.get(org).tools(), pid, org };
}

const teamTools = (orch: Orchestrator, teamId: string) => (orch as unknown as { toolsFor(id: string): TeamTools }).toolsFor(teamId);

describe('작업 종류 → 기본 구성(공용 규칙)', () => {
  it('모든 종류 = 1인(화면 손질이 크면 디자인) · 위험 영역은 종류와 무관하게 PM+개발+QA', () => {
    expect(defaultPicks('ui')).toEqual([{ role: 'dev' }]);
    expect(defaultPicks('ui', { uiHeavy: true })).toEqual([{ role: 'design' }]);
    expect(defaultPicks('simple')).toEqual([{ role: 'dev' }]);
    expect(defaultPicks('modify')).toEqual([{ role: 'dev' }]);
    expect(defaultPicks('major')).toEqual([{ role: 'dev' }]);
    expect(defaultPicks('new')).toEqual([{ role: 'dev' }]);
    expect(defaultPicks('simple', { risk: ['결제'] }).map((x) => x.role)).toEqual(['pm', 'dev', 'qa']);
  });

  it('기본보다 큰 구성만 이유가 필요하다 · 독립 검토는 큰 일의 고치는 팀에 검증 역할이 없을 때만', () => {
    const { store } = testEnv();
    const cat = listRoles(store);
    const of = (...picks: string[]) => { const a = assembleFrom(cat, picks.map((role) => ({ role }))); if ('error' in a) throw new Error(a.error); return a.roles; };
    for (const w of ['ui', 'simple', 'modify', 'major', 'new'] as const) {
      expect(overDefault(w, of('dev')), w).toBeNull();
      expect(overDefault(w, of('pm', 'dev', 'qa')), w).toContain('1인(개발)');
      expect(overDefault(w, of('pm', 'dev', 'qa'), ['운영']), w).toBeNull();
      expect(wantsReview(cat, w, of('dev')), w).toBe(w === 'major' || w === 'new');
    }
    expect(overDefault('new', of('pm', 'dev', 'db', 'qa'), ['DB 마이그레이션'])).toContain('위험 영역');
    expect(wantsReview(cat, 'new', of('pm', 'dev', 'qa'))).toBe(false);
    expect(wantsReview(cat, 'new', of('explore'))).toBe(false);
    expect(wantsReview(cat, 'new', of('pm', 'dev'))).toBe(true);
  });
});

describe('총괄 propose_team · work_type', () => {
  it('members 가 없으면 종류의 기본 구성 · 기본보다 큰 members 는 구체적인 reason 이 없으면 거절', () => {
    const { store, tools, pid } = world();
    const b = tools();
    expect(b.proposeTeam({ project: pid, title: '버튼 색', instruction: '버튼 색 바꿔', brief: 'x', work_type: 'ui', priority: 'normal' })).toContain('작업 종류 UI 수정 · 구성 1인(개발)');
    expect(b.proposeTeam({ project: pid, title: '설정 화면 전면 개편', instruction: 'x', brief: 'y', work_type: 'ui', ui_heavy: true, priority: 'normal' })).toContain('1인(디자인)');
    for (const w of ['major', 'new'] as const) expect(b.proposeTeam({ project: pid, title: `알림 ${w}`, instruction: '새 알림 기능 만들어', brief: 'y', work_type: w, priority: 'normal' })).toMatch(/구성 1인\(개발\) \+ 끝에 독립 검토 1회/);
    const multi = { project: pid, title: '다인', instruction: 'x', brief: 'y', members: [{ role: 'pm' }, { role: 'dev' }, { role: 'qa' }], priority: 'normal' as const };
    for (const w of ['simple', 'new'] as const) for (const reason of [undefined, '', '필요함']) expect(b.proposeTeam({ ...multi, work_type: w, reason })).toMatch(/제안하지 않았다[\s\S]*1인\(개발\)/);
    expect(store.listProposals().some((x) => x.title === '다인')).toBe(false);
    expect(b.proposeTeam({ ...multi, work_type: 'new', reason: '서버와 화면을 다른 사람이 확인해야 함' })).toContain('구성 PM+개발+QA');
    expect(store.listProposals().find((x) => x.title === '다인')!.reason).toBe('서버와 화면을 다른 사람이 확인해야 함');
    const p = store.listProposals().find((x) => x.title === '버튼 색')!;
    expect(p.work_type).toBe('ui');
  });

  it('위험 영역: 단순 수정이라도 기본 구성은 PM+개발+QA, 1인으로 고르면 안전 규칙으로 막힌다', () => {
    const { tools, pid } = world();
    const b = tools();
    expect(b.proposeTeam({ project: pid, title: '환불 문구', instruction: '환불 안내 문구 수정', brief: 'x', work_type: 'simple', priority: 'normal' })).toContain('구성 PM+개발+QA');
    expect(b.proposeTeam({ project: pid, title: '결제 1인', instruction: '결제 환불 로직 수정', brief: 'x', work_type: 'simple', members: [{ role: 'dev' }], reason: '작음', priority: 'normal' })).toContain('안전 규칙');
  });
});

describe('카드 — 작업 종류 바꾸기', () => {
  it('승인 때 종류를 바꾸고 사람이 고른 구성으로 승인하면(이유 없이도) 팀·지표에 새 종류가 남는다 · 위험 영역은 1인으로 승인 못 함', async () => {
    const { store, req, tools, pid } = world();
    tools().proposeTeam({ project: pid, title: '목록 정렬', instruction: '목록 정렬 고쳐', brief: 'x', work_type: 'modify', priority: 'normal' });
    const p = store.listProposals().find((x) => x.title === '목록 정렬')!;
    expect(p.roles).toHaveLength(1);
    const a = assembleFrom(listRoles(store), [{ role: 'pm' }, { role: 'dev' }, { role: 'qa' }]);
    if ('error' in a) throw new Error(a.error);
    const r = await req(`/api/proposals/${p.id}/approve`, { body: { roles: a.roles, work_type: 'new' } });
    expect(r.status).toBe(200);
    const team = (await r.json()).team;
    expect(team.agents.map((x: { role_key: string }) => x.role_key)).toEqual(['pm', 'dev', 'qa']);
    expect(team.work_type).toBe('new');
    expect(store.getProposal(p.id)!.work_type).toBe('new');

    tools().proposeTeam({ project: pid, title: '운영 DB 정리', instruction: '운영 DB 오래된 행 지우기', brief: 'x', work_type: 'major', priority: 'normal' });
    const q = store.listProposals().find((x) => x.title === '운영 DB 정리')!;
    const solo = assembleFrom(listRoles(store), defaultPicks('simple'));
    if ('error' in solo) throw new Error(solo.error);
    expect((await req(`/api/proposals/${q.id}/approve`, { body: { roles: solo.roles, work_type: 'simple' } })).status).toBe(409);
  });
});

describe('도중 확장', () => {
  function soloTeam(w: ReturnType<typeof world>) {
    w.tools().proposeTeam({ project: w.pid, title: '검색 고치기', instruction: '검색 결과 순서 고쳐', brief: 'src/search.ts', work_type: 'modify', priority: 'normal' });
    const p = w.store.listProposals().find((x) => x.title === '검색 고치기')!;
    const team = w.orch.createFromProposal(p.id);
    const pm = w.store.agentByRole(team.id, 'pm')!;
    w.store.updateAgent(pm.id, { session_id: 'sess-solo' });
    return { team, pm };
  }

  it('request_expand 는 1인·여러 명 모두 쓰고, 1인 지시문에 쓰는 법이 있다', () => {
    expect(teamToolNames(false, false)).toContain('mcp__hivelane__request_expand');
    expect(teamToolNames(true, false)).toContain('mcp__hivelane__request_expand');
    expect(pmPrompt({ roles: [{ key: 'pm', name: '개발', model: 'opus', mode: 'session', tools: 'pm', role: 'dev', cap: 'write' }], project: null, standing: false })).toContain('request_expand');
  });

  it('요청 → 총괄 사건(30분 안 중복 막음) → 권한 판단 꺼짐이면 확장 카드 → 승인하면 같은 팀·같은 세션이 PM', async () => {
    const w = world();
    const { store, orch, req, tools } = w;
    const { team, pm } = soloTeam(w);
    const tt = teamTools(orch, team.id);
    expect(tt.requestExpand!('하다 보니 API·화면·마이그레이션까지 걸친다', [{ role: 'pm' }, { role: 'dev' }, { role: 'qa' }])).toContain('총괄에게 올렸다');
    expect(tt.requestExpand!('또', [])).toContain('이미');
    const ev = store.pendingPoEvents(w.org).find((e) => e.type === 'expand_request')!;
    expect(ev.team_id).toBe(team.id);
    expect(JSON.parse(ev.payload).reason).toContain('마이그레이션');

    expect(tools().expandTeam(team.id, [{ role: 'dev' }, { role: 'qa' }], '여러 영역에 걸침')).toContain('확장 카드');
    const card = store.listProposals().find((x) => x.expand_team_id === team.id)!;
    expect(card.roles.map((r) => r.key)).toEqual(['pm', 'dev', 'qa']);
    expect(card.work_type).toBe('modify');

    const r = await req(`/api/proposals/${card.id}/approve`, { body: {} });
    expect(r.status).toBe(200);
    expect(store.listTeams().length).toBe(1); // 새 팀이 아니라 같은 팀
    const agents = store.teamAgents(team.id);
    expect(agents.map((a) => a.role_key)).toEqual(['pm', 'dev', 'qa']);
    const pm2 = store.agentByRole(team.id, 'pm')!;
    expect(pm2.id).toBe(pm.id);
    expect(pm2.session_id).toBe('sess-solo');
    expect(pm2.role_name).toBe('PM');
    expect(store.getProposal(card.id)!.status).toBe('approved');
    expect(store.teamView(store.getTeam(team.id)!).compose_reason).toContain('여러 영역에 걸침');
    // 넘김: PM 에게 확장 알림이 간다 · 이제 여러 명이라 전체 구성을 적어야 더 넓힌다
    expect(store.teamDetail(team.id)!.messages.some((m) => m.body.includes('팀이 확장됐다'))).toBe(true);
    expect(teamTools(orch, team.id).requestExpand!('더', [])).toContain('전체 구성');
    expect(() => orch.expandTeam(team.id, [], '사용자')).toThrow('전체 구성');
    expect(orch.expandTeam(team.id, [{ role: 'pm' }, { role: 'dev', count: 2 }, { role: 'qa' }], '사용자', '갈래 둘').map((x) => x.key)).toEqual(['pm', 'dev', 'dev2', 'qa']);
    expect(store.agentByRole(team.id, 'pm')!.session_id).toBe('sess-solo');
    expect(() => orch.expandTeam(team.id, [{ role: 'pm' }, { role: 'dev' }, { role: 'qa' }], '사용자')).toThrow('더하기만');
  });

  it('총괄 권한 판단이 켜진 조직이면 카드 없이 바로 넓힌다 · 위험 영역 1인 팀은 검증 역할 없이 못 넓힌다', () => {
    const w = world();
    const { store, tools } = w;
    store.updateOrg(w.org ?? 'o-default', { po_permits: true });
    const { team } = soloTeam(w);
    expect(tools().expandTeam(team.id, [], '새 기능 규모')).toContain('팀을 넓혔다');
    expect(store.teamAgents(team.id).map((a) => a.role_key)).toEqual(['pm', 'dev', 'qa']);
    expect(store.listProposals().some((x) => x.expand_team_id)).toBe(false);
    expect(compositionLabel(store.getKv(`roles:${team.id}`, []))).toBe('PM+개발+QA');

    // 위험 영역(결제) 1인 팀 — PM+개발만 더하면 검증 역할이 없어 거절
    store.insertProposal({ org_id: w.org, project_id: w.pid, title: '결제 고치기', instruction: '결제 환불 로직', brief: 'x', template_id: null, roles: store.getKv(`roles:${team.id}`, []).slice(0, 1), priority: 'normal', budget_usd: null, note: '', size: null, reason: null, work_type: 'modify' });
    const p = store.listProposals().find((x) => x.title === '결제 고치기')!;
    const solo = assembleFrom(listRoles(store), [{ role: 'dev' }]);
    if ('error' in solo) throw new Error(solo.error);
    const t2 = w.orch.createFromProposal(p.id, { roles: solo.roles });
    expect(tools().expandTeam(t2.id, [{ role: 'pm' }, { role: 'dev' }], '커짐')).toContain('넓히지 않았다');
  });

  it('확장 카드를 거절하면 팀에 「지금 구성으로 계속」을 전한다', async () => {
    const w = world();
    const { store, req, tools } = w;
    const { team } = soloTeam(w);
    tools().expandTeam(team.id, [], '커짐');
    const card = store.listProposals().find((x) => x.expand_team_id === team.id)!;
    expect((await req(`/api/proposals/${card.id}/reject`, { body: {} })).status).toBe(200);
    expect(store.teamDetail(team.id)!.messages.some((m) => m.body.includes('확장을 거절'))).toBe(true);
    expect(store.teamAgents(team.id)).toHaveLength(1);
  });
});

describe('지표 — 작업 종류', () => {
  it('끝나면 work_runs 에 작업 종류가 남고 list_roles 에 작업 종류별(1인/다인) 실측이 보인다', () => {
    const w = world();
    const { store, orch, tools } = w;
    tools().proposeTeam({ project: w.pid, title: '문구', instruction: 'x', brief: 'y', work_type: 'simple', priority: 'normal' });
    const p = store.listProposals().find((x) => x.title === '문구')!;
    const team = orch.createFromProposal(p.id);
    beginJob(store, store.getTeam(team.id)!, '문구');
    store.db.prepare('UPDATE team_progress SET active_ms = 240000').run();
    endJob(store, store.getTeam(team.id)!, 'done');
    expect((store.db.prepare('SELECT work_type FROM work_runs').get() as { work_type: string }).work_type).toBe('simple');
    expect(workTypeStats(store, w.org)).toEqual([{ work_type: 'simple', solo: true, n: 1, median_min: 4 }]);
    expect(tools().listRoles()).toContain('단순 기능 수정 · 1인: 중앙값 4분(1건)');
  });
});
