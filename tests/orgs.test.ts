import { describe, expect, it } from 'vitest';
import { applyMigration, mergeAll, migrationDraft } from '../server/orgs.ts';
import { score, startOrder, type PolicyTeam } from '../server/po/policy.ts';
import { PoHub } from '../server/po/hub.ts';
import { NullNotifier } from '../server/notify/index.ts';
import { HeavySlots } from '../server/po/slots.ts';
import { Search } from '../server/search/index.ts';
import { Orchestrator, type TurnRunner } from '../server/teams/orchestrator.ts';
import { DEFAULT_ORG } from '../server/store.ts';
import { testEnv } from './helpers.ts';

const P = (store: ReturnType<typeof testEnv>['store'], name: string) => store.insertProject({ name, path: `/tmp/${name}`, base_ref: 'main', deps_strategy: 'none', heavy_patterns: [], blocked_patterns: [], memory_paths: [], default_template_id: null });

function world() {
  const env = testEnv();
  const { store } = env;
  const lamb = P(store, 'lamb-platform');
  const game = P(store, 'Planet-Driller');
  const hive = P(store, 'Hivelane');
  const infra = store.insertTeam({ name: '인프라', project_id: lamb.id, lifetime: 'standing', state: 'idle' });
  const art = store.insertTeam({ name: '아트', project_id: game.id, lifetime: 'standing', state: 'idle' });
  const loose = store.insertTeam({ name: '조사', project_id: null, lifetime: 'task', state: 'done' });
  store.addMessage({ team_id: art.id, from_label: 'PM', kind: 'report', body: '광물 아이콘 완료' });
  store.addSummary({ team_id: art.id, stage: '보고', body: '아트 방침 확정' });
  store.addSummary({ team_id: infra.id, stage: '보고', body: 'RDS 커넥션 측정' });
  const kGame = store.saveKnowledge({ kind: 'note', name: 'planet-driller-팀구성-아트방침', body: '도트' }).row;
  const kGen = store.saveKnowledge({ kind: 'skill', name: 'cpu-메모리-원인-찾기', body: 'top' }).row;
  store.addChat({ role: 'po', body: '이전 총괄 대화' });
  return { ...env, lamb, game, hive, infra, art, loose, kGame, kGen };
}

describe('조직 — 마이그레이션(기본 조직)', () => {
  it('모든 것이 기본 조직에 들어가고 지금처럼 동작한다', () => {
    const { store, infra, art, loose } = world();
    expect(store.listOrgs().map((o) => o.id)).toEqual([DEFAULT_ORG]);
    for (const t of [infra, art, loose]) expect(store.getTeam(t.id)!.org_id).toBe(DEFAULT_ORG);
    expect(store.listProjects().every((p) => p.org_id === DEFAULT_ORG)).toBe(true);
    expect(store.chat(10).map((c) => c.body)).toContain('이전 총괄 대화');
    expect(store.listKnowledge(DEFAULT_ORG)).toHaveLength(2);
    expect(store.pendingPoEvents(DEFAULT_ORG)).toHaveLength(0);
    store.addPoEvent('report', art.id, {});
    expect(store.pendingPoEvents(DEFAULT_ORG)).toHaveLength(1);
  });
});

describe('조직 — 나누기·합치기', () => {
  it('프로젝트 기준으로 나누고 기록·기억이 따라가며, 합치면 되돌아간다', async () => {
    const { store, lamb, game, hive, infra, art, loose, kGame, kGen } = world();
    const draft = migrationDraft(store);
    expect(draft.migrated).toBe(false);
    expect(draft.unassigned.teams.map((t) => t.id)).toContain(loose.id);
    const ids = applyMigration(store, {
      orgs: [{ key: 'A', name: '렌시스·알림', color: '#e8833a', default: true }, { key: 'B', name: '게임', color: '#2f80ed', po_brief: '기획: docs/plan.md' }, { key: 'C', name: 'Hivelane', color: '#16a085' }],
      projects: { [lamb.id]: 'A', [game.id]: 'B', [hive.id]: 'C' },
      teams: { [loose.id]: 'C' },
      knowledge: { [kGame.id]: 'B', [kGen.id]: 'common' },
    });
    expect(ids.A).toBe(DEFAULT_ORG);
    expect(store.getOrg(DEFAULT_ORG)!.name).toBe('렌시스·알림');
    expect(store.getOrg(ids.B!)!.po_brief).toContain('plan.md');
    expect(store.getTeam(art.id)!.org_id).toBe(ids.B);
    expect(store.getTeam(infra.id)!.org_id).toBe(DEFAULT_ORG);
    expect(store.getTeam(loose.id)!.org_id).toBe(ids.C);
    // 기록이 팀을 따라간다
    expect(store.db.prepare('SELECT DISTINCT org_id FROM messages WHERE team_id = ?').all(art.id)).toEqual([{ org_id: ids.B }]);
    expect(store.db.prepare('SELECT DISTINCT org_id FROM work_summaries WHERE team_id = ?').all(art.id)).toEqual([{ org_id: ids.B }]);
    // 기억: 조직 것 + 공통
    expect(store.listKnowledge(ids.B).map((k) => k.name).sort()).toEqual(['cpu-메모리-원인-찾기', 'planet-driller-팀구성-아트방침']);
    expect(store.listKnowledge(DEFAULT_ORG).map((k) => k.name)).toEqual(['cpu-메모리-원인-찾기']);
    // 검색: 기본은 그 조직 + 공통
    const s = new Search(store);
    const inA = await s.search('아트 방침', { orgId: DEFAULT_ORG });
    const inB = await s.search('아트 방침', { orgId: ids.B });
    expect(inA.filter((h) => h.source_type === 'summary')).toHaveLength(0);
    expect(inB.filter((h) => h.source_type === 'summary').length).toBeGreaterThan(0);
    expect((await s.search('top', { orgId: ids.C })).some((h) => h.source_type === 'knowledge')).toBe(true);
    // 사건 라우팅: 팀의 조직 총괄에게만
    store.addPoEvent('report', art.id, {});
    expect(store.pendingPoEvents(ids.B)).toHaveLength(1);
    expect(store.pendingPoEvents(DEFAULT_ORG)).toHaveLength(0);
    // 새로 만드는 팀·기록도 조직을 따른다
    const t2 = store.insertTeam({ name: '레벨 디자인', project_id: game.id });
    expect(t2.org_id).toBe(ids.B);
    expect(store.insertTeam({ name: '무소속', project_id: null, org_id: ids.C! }).org_id).toBe(ids.C);
    expect(() => applyMigration(store, { orgs: [{ key: 'A', name: 'x', color: '#000000' }, { key: 'A', name: 'y', color: '#000000' }], projects: {} })).toThrow();
    // 되돌리기
    mergeAll(store);
    expect(store.listOrgs().map((o) => o.id)).toEqual([DEFAULT_ORG]);
    expect(store.getTeam(art.id)!.org_id).toBe(DEFAULT_ORG);
    expect(store.getTeam(loose.id)!.org_id).toBe(DEFAULT_ORG);
    expect(store.db.prepare('SELECT count(*) n FROM messages WHERE org_id != ?').get(DEFAULT_ORG)).toEqual({ n: 0 });
    expect(store.listKnowledge(DEFAULT_ORG)).toHaveLength(2);
    expect(migrationDraft(store).migrated).toBe(false);
  });
});

describe('조직 — 총괄 범위', () => {
  it('조직 총괄은 그 조직 팀·프로젝트·기억만 다루고, 공통 메모는 읽기만', async () => {
    const env = world();
    const { store, cfg, lamb, game, hive, art, infra, kGame, kGen } = env;
    const ids = applyMigration(store, { orgs: [{ key: 'A', name: 'A', color: '#e8833a', default: true }, { key: 'B', name: 'B', color: '#2f80ed' }], projects: { [lamb.id]: 'A', [game.id]: 'B', [hive.id]: 'A' }, knowledge: { [kGame.id]: 'B', [kGen.id]: 'common' } });
    const runner: TurnRunner = { runTurn: async () => ({ ok: true, subtype: 'success', text: '-', costUsd: 0, sessionId: 's', interrupted: false, error: null, contextTokens: 0 }) };
    const notifier = new NullNotifier();
    const orch = new Orchestrator({ cfg, store, runner, slots: new HeavySlots(1), notifier });
    const hub = new PoHub({ cfg, store, runner, orch, search: new Search(store), notifier });
    const b = hub.get(ids.B).tools();
    expect(b.listProjects()).toContain('Planet-Driller');
    expect(b.listProjects()).not.toContain('lamb-platform');
    expect(b.listTeams()).toContain(art.id);
    expect(b.listTeams()).not.toContain(infra.id);
    expect(await b.sendToTeam(infra.id, 'hi')).toContain('다른 조직');
    expect(b.getTaskStatus(infra.id)).toContain('다른 조직');
    expect(b.recall('planet-driller-팀구성-아트방침')).toContain('도트');
    expect(b.recall('cpu-메모리-원인-찾기')).toContain('top');
    expect(hub.get(DEFAULT_ORG).tools().recall('planet-driller-팀구성-아트방침')).toContain('없음');
    expect(b.forget('cpu-메모리-원인-찾기')).toContain('공통 메모');
    b.learn({ kind: 'note', name: '게임-메모', body: 'x' });
    expect(store.getKnowledge('게임-메모', ids.B)!.org_id).toBe(ids.B);
    expect(store.getKnowledge('게임-메모', DEFAULT_ORG)).toBeNull();
    // 전달은 사용자 턴에서만
    expect(b.forwardToOrg('A', '전해 줘')).toContain('거절');
    // 제안 카드·총괄 대화도 그 조직으로
    b.proposeTeam({ project: null, title: '보스 기획', instruction: 'x', brief: 'y', template_id: 'tpl-dev', reason: '기획과 확인을 나눠 맡아야 함', priority: 'normal' });
    expect(store.listProposals().find((p) => p.title === '보스 기획')!.org_id).toBe(ids.B);
    expect(store.chat(50, undefined, ids.B).some((c) => c.proposal_id)).toBe(true);
    expect(store.chat(50, undefined, DEFAULT_ORG).some((c) => c.proposal_id)).toBe(false);
  });
});

describe('조직 — 엔진 우선순위', () => {
  const T = (o: Partial<PolicyTeam> & { id: string }): PolicyTeam => ({ state: 'queued', standing: false, priority: 'normal', pinned: false, pauseKind: null, pausePending: false, cpu: 0, rss: 0, createdAt: 0, ...o });
  it('긴급은 조직 무관 먼저(조직이 끄면 가중치), 그다음 우선순위 × 가중치', () => {
    expect(score(T({ id: 'u', priority: 'urgent', weight: 10 }))).toBeGreaterThan(score(T({ id: 'n', weight: 500 })));
    expect(score(T({ id: 'u', priority: 'urgent', weight: 50, urgentFirst: false }))).toBe(15);
    const order = startOrder([T({ id: 'b-high', org: 'B', weight: 80, createdAt: 1 }), T({ id: 'a-norm', org: 'A', weight: 150, createdAt: 2 }), T({ id: 'a-low', org: 'A', weight: 150, priority: 'low', createdAt: 3 })], [T({ id: 'r', org: 'B', state: 'running' }), T({ id: 'r2', org: 'A', state: 'running' })]);
    expect(order.map((t) => t.id)).toEqual(['a-norm', 'b-high', 'a-low']);
  });
  it('최소 1팀 보장: 도는 팀이 없는 조직의 첫 팀을 먼저(끈 조직은 제외)', () => {
    const q = [T({ id: 'a1', org: 'A', weight: 300 }), T({ id: 'a2', org: 'A', weight: 300, createdAt: 1 }), T({ id: 'b1', org: 'B', weight: 50 }), T({ id: 'c1', org: 'C', weight: 50, guarantee: false })];
    const order = startOrder(q, [T({ id: 'run-a', org: 'A', state: 'running' })]);
    expect(order[0]!.id).toBe('b1');
    expect(order.map((t) => t.id)).toEqual(['b1', 'a1', 'a2', 'c1']);
    // 조직이 하나뿐이면 그냥 점수 순
    expect(startOrder([T({ id: 'x', priority: 'low' }), T({ id: 'y' })], []).map((t) => t.id)).toEqual(['y', 'x']);
  });
});

describe('조직 — 끝난 팀·정리 기록 범위', () => {
  it('끝난 팀 목록·개수·정리 기록·스냅숏의 최근 끝난 팀이 조직마다', async () => {
    const { snapshotTeams } = await import('../server/http/app.ts');
    const { store, lamb, game, hive } = world();
    const ids = applyMigration(store, { orgs: [{ key: 'A', name: 'A', color: '#e8833a', default: true }, { key: 'B', name: 'B', color: '#2f80ed' }], projects: { [lamb.id]: 'A', [game.id]: 'B', [hive.id]: 'A' } });
    const fin = (name: string, project: string, at: string) => { const t = store.insertTeam({ name, project_id: project, state: 'done' }); store.updateTeam(t.id, { finished_at: at }); return t; };
    for (let i = 0; i < 25; i++) fin(`A끝${i}`, lamb.id, `2026-11-30T00:${String(i).padStart(2, '0')}:00.000Z`);
    const b = fin('B끝', game.id, '2020-01-01T00:00:00.000Z');
    store.addCleanupLog({ project_id: game.id, team_id: b.id, kind: 'worktree', target: '/x', by: '사용자' });
    expect(store.finishedCount(ids.B).done).toBe(1);
    expect(store.finishedCount(DEFAULT_ORG).done).toBe(26); // world() 의 「조사」 팀 포함
    expect(store.finishedTeams({ orgId: ids.B }).items.map((t) => t.name)).toEqual(['B끝']);
    expect(store.cleanupLog({ orgId: ids.B }).total).toBe(1);
    expect(store.cleanupLog({ orgId: DEFAULT_ORG }).total).toBe(0);
    // 다른 조직의 최근 끝난 팀이 많아도 B 의 오래된 끝난 팀은 스냅숏에 남는다
    const snap = snapshotTeams(store.listTeams(), Date.parse('2026-12-01T00:00:00Z'));
    expect(snap.some((t) => t.id === b.id)).toBe(true);
    expect(snap.filter((t) => t.org_id === DEFAULT_ORG && t.state === 'done').length).toBe(26); // 7일 안이라 모두
  });
});

describe('조직 — 안 읽은 총괄 답 알림', () => {
  it('재알림 목록은 조직마다의 읽음 표시로 센다(예전 하나짜리 표시가 멈춰 있어도 읽은 답을 다시 세지 않음)', () => {
    const { store, lamb, game, hive } = world();
    const ids = applyMigration(store, { orgs: [{ key: 'A', name: 'A', color: '#e8833a', default: true }, { key: 'B', name: 'B', color: '#2f80ed' }], projects: { [lamb.id]: 'A', [game.id]: 'B', [hive.id]: 'A' } });
    store.setKv('seen:po', 0); // 예전 전역 표시는 멈춰 있다
    const a = store.addChat({ role: 'po', body: 'A 답', org_id: DEFAULT_ORG });
    const b1 = store.addChat({ role: 'po', body: 'B 답1', org_id: ids.B });
    store.addChat({ role: 'po', body: 'B 답2', org_id: ids.B });
    store.markPoSeen(a.id, DEFAULT_ORG);
    store.markPoSeen(b1.id, ids.B);
    const po = store.unreadDigest().items.filter((i) => i.kind === 'po');
    expect(po).toEqual([expect.objectContaining({ id: ids.B, count: 1 })]);
    expect(store.poUnread()).toBe(1);
  });
});
