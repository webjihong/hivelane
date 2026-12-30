/** 할 일 — 자동 기록·근거 없는 끝냄 거절·팀 보고→끝남·출처·조직 분리·비밀값·완전 삭제·장부 옮기기·이전 시험·사람 화면 관문 */
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import type { TurnHandle, TurnSpec } from '../server/agents/runner.ts';
import { migrate } from '../server/db/index.ts';
import { MIGRATIONS } from '../server/db/schema.ts';
import { createApp } from '../server/http/app.ts';
import { NullNotifier } from '../server/notify/index.ts';
import type { PoTools } from '../server/po/agent.ts';
import { PoHub } from '../server/po/hub.ts';
import { HeavySlots } from '../server/po/slots.ts';
import { restartGate } from '../server/restart/gate.ts';
import { purgeMessages } from '../server/purge.ts';
import { Search } from '../server/search/index.ts';
import { DEFAULT_ORG } from '../server/store.ts';
import { Orchestrator, type TurnRunner } from '../server/teams/orchestrator.ts';
import type { TeamTools } from '../server/teams/tools.ts';
import { titleOf, TODO_GONE, todosOf } from '../server/todos.ts';
import type { TodoList } from '../shared/types.ts';
import { sleep } from '../server/util.ts';
import { testEnv } from './helpers.ts';

function world() {
  const { cfg, store } = testEnv();
  const td = todosOf(store);
  let lead: (t: PoTools, prompt: string) => unknown = () => {};
  let leadSay = '-';
  let team: (t: TeamTools, prompt: string) => unknown = () => {};
  const prompts: { lead: string[]; team: string[] } = { lead: [], team: [] };
  const runner: TurnRunner = {
    async runTurn(spec: TurnSpec, _h: TurnHandle) {
      (spec.team ? prompts.team : prompts.lead).push(spec.prompt);
      if (spec.team) await team(spec.toolsImpl as TeamTools, spec.prompt); else await lead(spec.toolsImpl as PoTools, spec.prompt);
      return { ok: true, subtype: 'success', text: spec.team ? '' : leadSay, costUsd: 0, sessionId: 's', interrupted: false, error: null, contextTokens: 10, answered: true } as never;
    },
  };
  const notifier = new NullNotifier();
  const orch = new Orchestrator({ cfg, store, runner, slots: new HeavySlots(2), notifier });
  const hub = new PoHub({ cfg, store, runner, orch, search: new Search(store), notifier });
  const tm = orch.createStanding({ name: '화면팀', project_id: null, template_id: 'tpl-ops', brief: '상시' });
  const app = createApp({ cfg, store, orch, engine: { last: null }, po: hub, search: {}, notifier, human: async () => null } as never);
  const req = async (method: string, path: string, body: unknown = {}, org = DEFAULT_ORG) => {
    const r = await app.request(path, { method, ...(method === 'GET' ? {} : { body: JSON.stringify(body) }), headers: { host: `127.0.0.1:${cfg.port}`, 'content-type': 'application/json', 'x-hivelane': '1', 'x-hivelane-org': org } }, { incoming: { socket: { localPort: cfg.port }, headers: {} } });
    return { status: r.status, j: await r.json() as Record<string, unknown> };
  };
  const until = async (f: () => boolean) => { for (let i = 0; i < 500 && !f(); i++) await sleep(10); expect(f()).toBe(true); };
  const idle = () => until(() => !hub.busy && !orch.isRunning(tm.id));
  return { cfg, store, td, orch, hub, tm, req, until, idle, prompts, setLead: (f: typeof lead, say = '-') => { lead = f; leadSay = say; }, setTeam: (f: typeof team) => { team = f; }, tools: () => hub.get(DEFAULT_ORG).tools() };
}
const all = (w: ReturnType<typeof world>, org = DEFAULT_ORG) => w.td.list(org).items;

describe('할 일: 기록이 빠지지 않는다', () => {
  it('todo 없이 팀에 보내면 자동 기록 → 출처 메시지 연결 → 팀 보고로 확인 중 → 총괄이 전하면 끝남', async () => {
    const w = world();
    w.setTeam((t) => t.report('done', '**결론: 여러 장 올리기를 넣었습니다.**\n- 시험 통과'));
    let out = '';
    w.setLead(async (t, p) => { if (p.includes('여러 장')) { if (!out) out = await t.sendToTeam(w.tm.id, '사진을 여러 장 올리게 해라\n자세히'); } }, '결과를 전합니다');
    w.hub.say('사진을 한 번에 여러 장 올리게 해줘', DEFAULT_ORG);
    await w.until(() => all(w)[0]?.state === 'check' || all(w)[0]?.state === 'done');
    expect(out).toContain('자동 기록');
    const t0 = all(w)[0]!;
    expect(t0).toMatchObject({ title: '사진을 여러 장 올리게 해라', auto: true, team_name: '화면팀', result: '여러 장 올리기를 넣었습니다.' });
    expect(w.td.detail(DEFAULT_ORG, t0.id)!.sources.map((s) => s.body)).toEqual(['사진을 한 번에 여러 장 올리게 해줘']);
    expect(w.prompts.team[0]).toContain(`[할 일] #${t0.id}`);
    await w.until(() => all(w)[0]!.state === 'done'); // team_reply 사건을 총괄이 전한 뒤
    expect(w.td.unmade(DEFAULT_ORG).n).toBe(0);
  }, 20_000);

  it('할 일로 안 만든 메시지: 화면에 보이고, 총괄에게는 다음 턴에 한 번만 알린다(턴을 더 돌지 않음)', async () => {
    const w = world();
    w.hub.say('버튼 색을 바꿔줘', DEFAULT_ORG);
    await w.idle();
    expect(w.td.unmade(DEFAULT_ORG).items.map((m) => m.body)).toEqual(['버튼 색을 바꿔줘']);
    await sleep(50);
    expect(w.prompts.lead).toHaveLength(1);
    w.hub.say('지금 뭐 해?', DEFAULT_ORG); await w.idle();
    expect(w.prompts.lead[1]).toContain('할 일로 안 만든 사용자 메시지');
    expect(w.prompts.lead[1]).toContain('버튼 색을 바꿔줘');
    w.hub.say('그래', DEFAULT_ORG); await w.idle();
    expect(w.prompts.lead[2]!.split('\n').find((l) => l.includes('할 일로 안 만든'))).not.toContain('버튼 색을 바꿔줘');
    // 화면에서 할 일로 만들기
    const id = w.td.unmade(DEFAULT_ORG).items.find((m) => m.body.includes('버튼'))!.id;
    expect((await w.req('POST', '/api/todos', { msg_id: id })).status).toBe(200);
    expect((await w.req('POST', '/api/todos', { msg_id: id })).status).toBe(409);
    expect(all(w)[0]).toMatchObject({ title: '버튼 색을 바꿔줘', state: 'ready', chat_ids: [id], hold: true });
  }, 20_000);

  it('여러 메시지를 한 턴에 받으면 비슷한 메시지에만 이어진다', () => {
    const w = world();
    const a = w.store.addChat({ role: 'user', body: '로그인 화면 글자가 너무 작다' }).id;
    const b = w.store.addChat({ role: 'user', body: '주문 목록에 날짜 거르기를 넣어줘' }).id;
    expect(w.td.pick(DEFAULT_ORG, [a, b], '주문 목록 날짜 거르기 넣기')).toEqual([b]);
    expect(w.td.pick(DEFAULT_ORG, [a, b], 'zzz')).toEqual([a, b]);
  });

  it('팀 질문의 답은 자동 기록하지 않는다 · 팀 채널에서 직접 시킨 일은 남고 물음은 안 남는다', async () => {
    const w = world();
    w.orch.message(w.tm.id, '배경색을 회색으로 바꿔줘', 'user'); await w.idle();
    expect(all(w).map((t) => [t.title, t.state, t.auto])).toEqual([['배경색을 회색으로 바꿔줘', 'sent', true]]);
    w.orch.message(w.tm.id, '지금 어디까지 했어 알려줄래?', 'user'); await w.idle();
    expect(all(w)).toHaveLength(1);
  });

  it('제안에 걸린 할 일은 승인되면 그 팀에 보낸 것, 거절되면 보낼 것으로 남는다', async () => {
    const w = world();
    const mk = (title: string) => w.tools().proposeTeam({ project: null, title, instruction: title, brief: title, work_type: 'ui', priority: 'normal', todo: { add: [{ title }] } } as never);
    mk('가 만들기'); mk('나 만들기');
    const [b, a] = [1, 0].map((i) => w.store.db.prepare('SELECT id FROM proposals ORDER BY rowid LIMIT 1 OFFSET ?').get(i) as { id: string });
    expect(all(w).every((t) => t.proposal && t.state === 'ready')).toBe(true);
    const team = w.orch.createFromProposal(a!.id);
    expect((await w.req('POST', `/api/proposals/${b!.id}/reject`)).status).toBe(200);
    expect(all(w).map((t) => [t.title, t.state, t.team_id, t.hold]).sort()).toEqual([['가 만들기', 'sent', team.id, false], ['나 만들기', 'ready', null, true]]);
  });

  it('끝났다는 보고 없이 팀이 사라지면 보낼 것으로 되돌리고 자동으로는 안 보낸다', () => {
    const w = world();
    const t = w.td.add(DEFAULT_ORG, { title: '남은 일', team_id: w.tm.id, state: 'sent' }, '총괄');
    w.store.updateTeam(w.tm.id, { state: 'archived' });
    expect(w.td.sweep()).toBe(1);
    expect(w.td.get(DEFAULT_ORG, t.id)).toMatchObject({ state: 'ready', hold: 1 });
  });
});

describe('할 일: 총괄 도구', () => {
  it('끝냄에는 근거가 필요하다 · 스스로 정한 것은 기준에 들 때만', () => {
    const w = world(); const t = w.tools();
    expect(t.todoAdd([{ title: '알림 문구 바꿈', kind: 'self' }])).toContain('basis');
    expect(all(w)).toHaveLength(0);
    t.todoAdd([{ title: '알림 문구 바꿈', kind: 'self', basis: 'visible' }, { title: '정렬 넣기' }]);
    const o = all(w).find((x) => x.kind === 'order')!;
    expect(t.todoUpdate(o.id, { state: 'done' })).toContain('근거가 없다');
    expect(t.todoUpdate(o.id, { state: 'done', quote: '확인했어' })).toContain('근거가 없다'); // 사용자가 한 말이 아님
    w.td.prs = () => [{ url: 'https://github.com/a/b/pull/7', state: 'MERGED' } as never];
    expect(t.todoUpdate(o.id, { state: 'done', pr: 'https://github.com/a/b/pull/7' })).toContain('[끝남]');
    expect(t.todoUpdate(o.id, { state: 'cancelled' })).toContain('이유');
  });
  it('취소한 할 일은 보낼 수 없다 · 없는 번호면 전하지 않는다', async () => {
    const w = world();
    const t = w.td.add(DEFAULT_ORG, { title: '취소할 일' }, '총괄');
    await w.req('POST', `/api/todos/${t.id}/cancel`);
    expect(await w.tools().sendToTeam(w.tm.id, '해라', 'instruction', { ids: [t.id] })).toContain('취소됐다');
    expect(await w.tools().sendToTeam(w.tm.id, '해라', 'instruction', { ids: [999] })).toContain('없다');
    expect(w.prompts.team).toHaveLength(0);
  });
  it('총괄이 확인 중으로 둔 것은 결과를 전해도 끝나지 않는다', () => {
    const w = world();
    const t = w.td.add(DEFAULT_ORG, { title: '일', team_id: w.tm.id, state: 'sent' }, '총괄');
    w.td.reported(w.tm.id, 'done', '끝', false);
    w.tools().todoUpdate(t.id, { state: 'check', why: '개발 서버 확인' });
    w.td.relayed([w.tm.id]);
    expect(w.td.get(DEFAULT_ORG, t.id)!.state).toBe('check');
  });
  it('장부 옮기기: 미리 보기는 저장 안 함 · 두 번 불러도 한 번만 · 자동으로 보내지 않음 · 없는 팀의 「하는 중」은 보낼 것', () => {
    const w = world(); const t = w.tools();
    const items = [{ key: 'o-1', title: '예전 지시', state: 'doing' as const }, { key: 's-1', title: '예전 결정', kind: 'self' as const, state: 'done' as const, ack: true }];
    expect(t.todoImport(items, true)).toContain('저장 안 함');
    expect(all(w)).toHaveLength(0);
    t.todoImport(items, false);
    expect(t.todoImport(items, false)).toContain('이미 있음 2개');
    expect(all(w).map((x) => [x.title, x.state, x.hold, x.ack]).sort()).toEqual([['예전 결정', 'done', false, 1], ['예전 지시', 'ready', true, 0]]);
  });
});

describe('할 일: 안전', () => {
  it('조직이 다르면 보이지도 고쳐지지도 않는다 · 팀이 조직을 옮기면 할 일은 따라가고 옛 조직 원문은 안 보인다', async () => {
    const w = world();
    const b = w.store.insertOrg({ name: '나' });
    const m = w.store.addChat({ role: 'user', body: '가 조직의 비밀 지시' }).id;
    const t = w.td.add(DEFAULT_ORG, { title: '일', team_id: w.tm.id, messages: [m] }, '총괄');
    expect(all(w, b.id)).toEqual([]);
    for (const [method, path] of [['GET', `/api/todos/${t.id}`], ['POST', `/api/todos/${t.id}/send`], ['POST', `/api/todos/${t.id}/cancel`], ['POST', `/api/todos/${t.id}/edit`]] as const) expect((await w.req(method, path, {}, b.id)).status, path).toBeGreaterThanOrEqual(400);
    expect(w.hub.get(b.id).tools().todoUpdate(t.id, { title: '바꿈' })).toContain('없다');
    expect(w.td.add(b.id, { title: '남의 메시지', messages: [m] }, '총괄') && all(w, b.id)[0]!.chat_ids).toEqual([]);
    w.store.moveTeamToOrg(w.tm.id, b.id);
    expect(w.td.detail(b.id, t.id)!.sources).toEqual([]);
    expect(w.td.get(DEFAULT_ORG, t.id)).toBeNull();
  });
  it('비밀값은 저장 전에 가린다', () => {
    const w = world();
    const s = `password=hunter2abc ghp_${'a1B2'.repeat(9)}`;
    const t = w.td.add(DEFAULT_ORG, { title: `키 ${s}`, why: s, how: s, brief: s, result: s }, '총괄');
    w.td.set(t, { result: s, title: `또 ${s}` }, '총괄', '고침', s);
    const dump = JSON.stringify([w.store.db.prepare('SELECT * FROM todos').all(), w.store.db.prepare('SELECT * FROM todo_log').all()]);
    expect(dump).not.toMatch(/hunter2abc|ghp_a1/);
  });
  it('원문을 완전 삭제하면 출처가 다 사라진 할 일의 제목·이유·결과도 비운다 · 하나라도 남으면 둔다', () => {
    const w = world();
    const a = w.store.addChat({ role: 'user', body: '사장님 연봉표 화면을 고쳐줘' }).id;
    const b = w.store.addChat({ role: 'user', body: '연봉표 정렬도 넣어줘' }).id;
    const x = w.td.add(DEFAULT_ORG, { title: '연봉표 손보기', why: '연봉 이유', brief: '연봉 지시', result: '연봉 결과', messages: [a] }, '총괄');
    const y = w.td.add(DEFAULT_ORG, { title: '둘 다', messages: [a, b] }, '총괄');
    w.td.log(x.id, '총괄', '고침', '연봉 기록');
    purgeMessages(w.store, w.cfg, [{ src: 'po', id: a }], { by: '사용자', dirs: [] });
    expect(w.td.view(DEFAULT_ORG, x.id)).toMatchObject({ title: TODO_GONE, why: '', result: '', gone: true });
    expect(JSON.stringify(w.td.detail(DEFAULT_ORG, x.id))).not.toContain('연봉');
    expect(w.td.view(DEFAULT_ORG, y.id)).toMatchObject({ title: '둘 다', gone: false, chat_ids: [b] });
  });
  it('사람 화면이 아니면 순서·보내기·취소·확인·바꾸기 모두 거절', async () => {
    const w = world();
    const t = w.td.add(DEFAULT_ORG, { title: '일' }, '총괄');
    const app = createApp({ cfg: w.cfg, store: w.store, orch: w.orch, engine: { last: null }, po: w.hub, search: {}, notifier: new NullNotifier(), human: async () => '프로그램' } as never);
    for (const [m, p, b] of [['PUT', '/api/todos/order', { ids: [t.id] }], ['POST', '/api/todos/ack', { ids: [t.id] }], ...['send', 'cancel', 'change', 'answer', 'edit'].map((a) => ['POST', `/api/todos/${t.id}/${a}`, { text: 'x', state: 'done' }])] as [string, string, unknown][]) {
      const r = await app.request(p, { method: m, body: JSON.stringify(b), headers: { host: `127.0.0.1:${w.cfg.port}`, 'content-type': 'application/json', 'x-hivelane': '1' } }, { incoming: { socket: { localPort: w.cfg.port }, headers: {} } });
      expect(r.status, p).toBe(403);
    }
    expect(w.td.get(DEFAULT_ORG, t.id)!.state).toBe('ready');
  });
});

describe('할 일: 화면에서 누르기', () => {
  it('순서 · 지금 보내기(팀 있으면 팀에, 없으면 총괄에게) · 확인 · 바꾸기 · 답하기', async () => {
    const w = world();
    const [a, b, c] = ['하나', '둘', '셋'].map((title) => w.td.add(DEFAULT_ORG, { title, brief: `${title} 자세히` }, '총괄'));
    await w.req('PUT', '/api/todos/order', { ids: [c!.id, a!.id] });
    expect(w.td.ready(DEFAULT_ORG).map((t) => t.title)).toEqual(['셋', '하나', '둘']);
    w.td.set(a!, { team_id: w.tm.id }, '총괄');
    expect((await w.req('POST', `/api/todos/${a!.id}/send`)).j).toEqual({ to: 'team' });
    await w.idle();
    expect(w.prompts.team[0]).toContain('하나 자세히');
    expect(w.td.get(DEFAULT_ORG, a!.id)!.state).toBe('sent');
    expect((await w.req('POST', `/api/todos/${a!.id}/send`)).status).toBe(409);
    expect((await w.req('POST', `/api/todos/${b!.id}/send`)).j).toEqual({ to: 'lead' });
    await w.idle();
    expect(w.prompts.lead.at(-1)).toContain(`할 일 #${b!.id} 「둘」 지금 시작해줘`);
    const s = w.td.add(DEFAULT_ORG, { title: '정함', kind: 'self', basis: 'rule', state: 'done' }, '총괄');
    expect(w.td.counts(DEFAULT_ORG).self).toBe(1);
    await w.req('POST', '/api/todos/ack', { ids: [s.id] });
    expect(w.td.counts(DEFAULT_ORG).self).toBe(0);
    const q = w.td.add(DEFAULT_ORG, { title: '어느 쪽?', state: 'ask', options: ['가', '나'] }, '총괄');
    await w.req('POST', `/api/todos/${q.id}/answer`, { text: '가' }); await w.idle();
    expect(w.prompts.lead.at(-1)).toContain('답: 가');
    expect(w.td.get(DEFAULT_ORG, q.id)!.state).toBe('ready');
    const list = (await w.req('GET', `/api/todos?q=${encodeURIComponent('어느')}`)).j as unknown as TodoList;
    expect(list.items.map((t) => t.id)).toEqual([q.id]);
  }, 20_000);
  it('제목은 인용·기호를 걷은 첫 줄', () => {
    expect(titleOf('> 인용(#c1 · 나)\n> 원문\n\n- **버튼** 고쳐줘')).toBe('버튼 고쳐줘');
    expect(titleOf('## 해야 할 것\n둘째')).toBe('해야 할 것');
  });
});

describe('할 일: DB 이전', () => {
  it('22 까지 쓰던 DB 에 표를 더해도 예전 자료가 그대로다', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE _migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)');
    for (const m of MIGRATIONS.filter((x) => x.id < 23)) { db.exec(m.sql); db.prepare('INSERT INTO _migrations VALUES (?, ?, ?)').run(m.id, m.name, ''); }
    db.exec("INSERT INTO checklist (team_id, idx, text, done, updated_at) VALUES ('t', 0, '옛 단계', 1, '')");
    migrate(db); migrate(db);
    expect(db.prepare('SELECT text, done, todo_ids FROM checklist').all()).toEqual([{ text: '옛 단계', done: 1, todo_ids: null }]);
    expect(db.prepare('SELECT count(*) n FROM todos').get()).toEqual({ n: 0 });
  });
});

describe('할 일 ↔ 팀 계획·PR·배포', () => {
  const add = (w: ReturnType<typeof world>, title: string) => { const t = w.td.add(DEFAULT_ORG, { title }, '총괄'); w.td.sent(DEFAULT_ORG, [t.id], w.tm.id, '총괄'); return t.id; };
  const st = (w: ReturnType<typeof world>, id: number) => w.td.get(DEFAULT_ORG, id)!;
  const events = (w: ReturnType<typeof world>) => (w.store.db.prepare("SELECT payload FROM po_events WHERE type = 'todo_missed'").all() as { payload: string }[]).map((e) => e.payload);

  it('받은 할 일이 하나인 첫 계획은 저절로 이어져 「하는 중」이 된다', async () => {
    const w = world(); const a = add(w, '정렬 바꾸기'); let out = '';
    w.setTeam((t) => { out = t.setPlan(['고치기', '시험'], [3, 2]); });
    w.orch.message(w.tm.id, `정렬을 바꿔라${w.td.tag(DEFAULT_ORG, [a])}`, 'po'); await w.idle();
    expect(out).toContain('2개를 정했다');
    expect(st(w, a).state).toBe('doing');
    expect(w.td.stepsOf(st(w, a)).map((s) => s.text)).toEqual(['고치기', '시험']);
  });

  it('빠진 할 일이 있으면 한 번만 거절하고, 그래도 없으면 총괄에게 한 번 알린다', async () => {
    const w = world(); const a = add(w, '가 하기'), b = add(w, '나 하기'); const out: string[] = [];
    w.setTeam((t) => { out.push(t.setPlan(['가 만들기'], [3], [[a]]), t.setPlan(['가 만들기'], [3], [[a]])); });
    w.orch.message(w.tm.id, '둘 다 해라', 'po'); await w.idle();
    expect(out[0]).toContain(`거절: 받은 할 일 #${b}`); expect(out[1]).toContain('총괄에게 알린다');
    expect([st(w, a).state, st(w, b).state]).toEqual(['doing', 'sent']);
    expect(events(w)).toHaveLength(1); expect(events(w)[0]).toContain('나 하기');
    w.setTeam((t) => { t.report('done', '가를 끝냈다'); });
    w.orch.message(w.tm.id, '이어서 해라', 'po'); await w.idle();
    expect([st(w, a).state, st(w, b).state]).toEqual(['check', 'sent']); // 안 받은 것을 끝났다고 하지 않는다
    expect(events(w)).toHaveLength(1);
  });

  it('안 할 이유를 적으면 「보낼 것」으로 돌아가고, 다시 짠 계획은 같은 단계의 번호를 이어받는다', () => {
    const w = world(); const a = add(w, '가 하기'), b = add(w, '나 하기');
    const plan = (items: string[], todos?: number[][], skip: { id: number; reason: string }[] = []) => { const r = w.td.planned(w.tm.id, items, todos, skip, false); if ('error' in r) return r.error; w.store.setChecklist(w.tm.id, items, undefined, r.links); return r.commit(); };
    plan(['가 만들기', '시험'], [[a], []], [{ id: b, reason: '이미 되어 있음' }]);
    expect(st(w, b)).toMatchObject({ state: 'ready', hold: 1, why: '이미 되어 있음' });
    expect(events(w)).toHaveLength(1);
    expect(plan(['가 만들기', '시험', '보고'])).toBe('');
    expect(w.td.stepsOf(st(w, a))).toHaveLength(1);
    w.store.checkItem(w.tm.id, 0, true); // 다 끝낸 할 일은 새 계획에 없어도 거절하지 않는다
    expect(plan(['보고'])).toBe('');
  });

  it('지난 일의 계획이 남아 있어도 짧은 답으로 끝난 새 일은 확인 중이 된다 · 글로만 답해도 이어진다', async () => {
    const w = world(); const a = add(w, '첫 일');
    w.store.setChecklist(w.tm.id, ['첫 일 하기'], [1], [[a]]); w.td.set(st(w, a), { state: 'done' }, '엔진');
    const b = add(w, '둘째 일');
    w.setTeam((t) => { t.report('done', '끝냈다. https://github.com/acme/shop/pull/7'); });
    w.orch.message(w.tm.id, '둘째 일 해라', 'po'); await w.idle();
    expect(st(w, b)).toMatchObject({ state: 'check', result: '끝냈다. https://github.com/acme/shop/pull/7' });
    expect(w.td.links(b, 'pr').map((l) => l.ref)).toEqual(['https://github.com/acme/shop/pull/7']);
    expect(events(w)).toEqual([]);
  });

  it('보고를 마치는 순간 온 지시는 묻히지 않고 이어서 전하며, 그 할 일은 끝난 것으로 치지 않는다', async () => {
    const w = world(); let n = 0; let late = 0;
    w.setTeam((t) => { if (n++) return t.report('done', '둘째도 끝'); t.report('done', '첫째 끝'); late = add(w, '늦게 온 일'); w.orch.message(w.tm.id, `이것도 해라${w.td.tag(DEFAULT_ORG, [late])}`, 'po'); return ''; });
    const a = add(w, '첫 일'); w.orch.message(w.tm.id, `첫 일 해라${w.td.tag(DEFAULT_ORG, [a])}`, 'po');
    await w.until(() => n === 2 && !w.orch.isRunning(w.tm.id));
    expect(w.prompts.team.at(-1)).toContain('이것도 해라');
    expect([st(w, a).result, st(w, late).result]).toEqual(['첫째 끝', '둘째도 끝']);
  });

  it('팀이 스스로 정한 것은 기준이 있을 때만, 같은 것은 한 번만 올라온다', () => {
    const w = world();
    expect(w.td.fromTeam(w.tm.id, { title: '변수 이름을 바꿈', kind: 'self', why: '보기 좋게' })).toContain('basis');
    w.td.fromTeam(w.tm.id, { title: '최대 10장까지만', kind: 'self', basis: 'visible', why: '느려져서' });
    expect(w.td.fromTeam(w.tm.id, { title: '최대 10장까지만', kind: 'self', basis: 'visible', why: '느려져서' })).toContain('이미');
    w.td.fromTeam(w.tm.id, { title: '로그인이 가끔 풀림', kind: 'defect', why: '쿠키 문제' });
    expect(all(w).map((t) => [t.kind, t.state, t.hold, t.by]).sort()).toEqual([['defect', 'ready', true, '팀'], ['self', 'done', false, '팀']]);
    expect(w.td.counts(DEFAULT_ORG).self).toBe(1);
  });

  it('PR 병합 → 개발 표시, 배포 감시 성공 → 운영 표시와 끝남, 실패면 그대로', () => {
    const w = world(); const a = add(w, '가 하기');
    const pr = { url: 'https://github.com/acme/shop/pull/9', team_id: w.tm.id, state: 'OPEN', created_at: new Date(Date.now() + 1000).toISOString() };
    w.td.prs = () => [pr] as never;
    w.td.set(st(w, a), { state: 'check' }, '팀'); w.td.marks();
    expect(w.td.links(a, 'pr')).toHaveLength(1); expect(st(w, a).dev_at).toBeNull();
    pr.state = 'MERGED'; w.td.marks(); expect(st(w, a).dev_at).toBeTruthy();
    w.td.link(a, 'watch', 'w-1', 'running|prod'); w.td.watched('w-1', 'failure'); expect(st(w, a)).toMatchObject({ state: 'check', prod_at: null });
    w.td.link(a, 'watch', 'w-2', 'running|prod'); w.td.watched('w-2', 'success'); expect(st(w, a).state).toBe('done'); expect(st(w, a).prod_at).toBeTruthy();
    // 할 일이 둘이면 어느 것의 PR 인지 몰라 저절로 잇지 않는다
    const b = add(w, '나'), c = add(w, '다'); w.td.marks(); expect(w.td.links(b, 'pr').length + w.td.links(c, 'pr').length).toBe(0);
  });
});

describe('할 일: 자동으로 보내기', () => {
  const T0 = () => Date.now() + 10 * 60_000; // 방금 끝난 팀을 쉬게 두는 1분이 지난 때
  const ready = (w: ReturnType<typeof world>, title: string, o: object = {}) => w.td.add(DEFAULT_ORG, { title, team_id: w.tm.id, ...o }, '총괄').id;
  const st = (w: ReturnType<typeof world>, id: number) => w.td.get(DEFAULT_ORG, id)!.state;
  const block = (w: ReturnType<typeof world>, urgent = false) => w.hub.get(DEFAULT_ORG).autoBlock(w.tm.id, urgent, T0());

  it('쉬는 팀에 사용자가 정한 순서대로, 같은 영역만 최대 3개를 한 번에 보낸다', async () => {
    const w = world();
    const x = ready(w, '다른 영역', { area: '목록' }), a = [1, 2, 3, 4].map((n) => ready(w, `편집 ${n}`, { area: '편집' }));
    w.td.order(DEFAULT_ORG, [a[1]!, a[0]!], '사용자');
    expect(w.hub.autoSend('green', T0())).toBe(3);
    expect(w.prompts.team).toEqual([]); // 턴은 이어서 시작된다
    await w.idle();
    const sent = w.prompts.team[0]!;
    expect(sent).toContain('1. 편집 2'); expect(sent).toContain('2. 편집 1'); expect(sent).toContain('3. 편집 3'); expect(sent).not.toContain('편집 4');
    expect([st(w, x), st(w, a[3]!)]).toEqual(['ready', 'ready']);
    expect(w.td.detail(DEFAULT_ORG, a[0]!)!.log.at(-1)).toMatchObject({ by: '엔진', what: '팀에 보냄' });
    // 받은 것이 끝났다는 보고가 없으면 다음 것을 보내지 않는다
    expect(block(w)).toBe('unsure'); expect(w.hub.autoSend('green', T0())).toBe(0);
  });

  it('팀이 끝났다고 보고하고 총괄이 전한 뒤에야 다음 것이 간다', async () => {
    const w = world(); const a = ready(w, '첫 일'), b = ready(w, '다음 일');
    w.setTeam((t) => t.report('done', '했습니다')); w.setLead(() => {}, '전합니다');
    w.hub.autoSend('green', T0());
    await w.until(() => st(w, a) === 'done' && !w.hub.busy);
    expect(w.hub.get(DEFAULT_ORG).autoBlock(w.tm.id, false)).toBe('settle'); // 끝난 지 1분은 총괄이 이어 시킬 틈
    expect(w.hub.autoSend('green', T0())).toBe(1); await w.idle();
    expect(st(w, b)).not.toBe('ready');
  });

  it('보내지 않는 때: 끔 · 재시작 예약 · 빨강 구간 · 보류 · 제안 · 팀 없음 · 질문 · 실패 · 멈춤 · 다른 팀 기다림 · 운영 시간', () => {
    const w = world(); ready(w, '일'); const org = { ...w.store.getTeam(w.tm.id)! };
    const none = () => expect(w.hub.autoSend('green', T0())).toBe(0);
    w.td.setAuto(DEFAULT_ORG, false); none(); w.td.setAuto(DEFAULT_ORG, true);
    const keep = restartGate.planned; restartGate.planned = () => true; none(); restartGate.planned = keep;
    expect(w.hub.autoSend('red', T0())).toBe(0);
    w.store.updateTeam(w.tm.id, { question: JSON.stringify({ text: '?', options: [] }) }); expect(block(w)).toBe('ask'); expect(block(w, true)).toBe('ask'); none();
    w.store.updateTeam(w.tm.id, { question: null, state: 'paused', pause_kind: 'login' }); expect(block(w, true)).toBe('paused'); none();
    w.store.updateTeam(w.tm.id, { state: org.state, pause_kind: null });
    w.store.setKv(`todos:failed:${w.tm.id}`, true); expect(block(w)).toBe('failed'); none(); w.store.setKv(`todos:failed:${w.tm.id}`, false);
    const waits = w.orch.waits; w.orch.waits = { open: () => true } as never; expect(block(w)).toBe('wait'); none(); w.orch.waits = waits;
    const hours = w.orch.hours; w.orch.hours = { closed: () => true, view: () => ({ phase: 'closed' }) } as never; expect(block(w, true)).toBe('hours'); none();
    w.orch.hours = { closed: () => false, view: () => ({ phase: 'warn' }) } as never; expect(block(w)).toBe('hours'); expect(block(w, true)).toBeNull(); w.orch.hours = hours;
    w.store.addPoEvent('team_reply', w.tm.id, { answer: 'x' }); expect(block(w)).toBe('lead');
    const w2 = world(); ready(w2, '보류', { hold: true }); w2.td.add(DEFAULT_ORG, { title: '팀 없음' }, '총괄'); expect(w2.hub.autoSend('green', T0())).toBe(0);
  });

  it('업무 팀은 완료를 보고한 뒤에만, 미리 정한 종료 조건이 있으면 보내지 않는다', () => {
    const w = world(); const p = w.store.insertProposal({ project_id: null, title: '업무', instruction: 'x', brief: 'x', template_id: 'tpl-dev', roles: w.store.getTemplate('tpl-dev')!.roles, priority: 'normal', budget_usd: 5, note: '' } as never);
    const t = w.orch.createFromProposal(p.id); const lead = w.hub.get(DEFAULT_ORG);
    expect(lead.autoBlock(t.id, false, T0())).toBe('paused'); // 아직 시작 전
    w.store.updateTeam(t.id, { state: 'waiting_human', question: JSON.stringify({ text: '끝', options: [], kind: 'close' }) });
    expect(lead.autoBlock(t.id, false, T0())).toBeNull();
    w.store.setKv(`finishcond:${t.id}`, { text: 'x', quote: 'x' }); expect(lead.autoBlock(t.id, false, T0())).toBe('finish');
  });

  it('일하는 중에는 급한 것만 끼어들고, 30분 안에 또 끼어들려면 이유가 있어야 한다 · 사용자 「지금 보내기」는 제한 없음', async () => {
    const w = world(); let go = () => {}; const gate = new Promise<void>((r) => { go = r; });
    w.setTeam(() => gate);
    w.orch.message(w.tm.id, '큰 일 해라', 'po'); await w.until(() => w.prompts.team.length === 1);
    const n = ready(w, '보통'), u = ready(w, '급한 것', { urgent: true });
    expect(block(w)).toBe('busy');
    expect(w.hub.autoSend('green', Date.now())).toBe(1); expect([st(w, n), st(w, u)]).toEqual(['ready', 'sent']);
    const u2 = ready(w, '또 급한 것', { urgent: true });
    expect(w.hub.autoSend('green', Date.now())).toBe(0);
    expect(await w.tools().sendToTeam(w.tm.id, '이것도 해라')).toContain('interrupt_reason');
    expect(await w.tools().sendToTeam(w.tm.id, '방향이 틀렸다', undefined, { none: '방향 고침' }, '하던 일이 틀리게 됨')).toContain('전달했다');
    w.td.set(w.td.get(DEFAULT_ORG, u2)!, { why: '주문이 안 됨' }, '총괄'); expect(w.hub.autoSend('green', Date.now())).toBe(1);
    expect((await w.req('POST', `/api/todos/${n}/send`)).j.to).toBe('team');
    go(); await w.idle();
  });

  it('할 일 하나를 끝냈고 커밋 안 한 변경이 없을 때만 일하는 중에 다음 것이 간다(하는 중 최대 3개)', async () => {
    const w = world(); let go = () => {}; const gate = new Promise<void>((r) => { go = r; });
    w.setTeam(() => gate); w.orch.message(w.tm.id, '일 해라', 'po'); await w.until(() => w.prompts.team.length === 1);
    const [a, b] = ['가', '나'].map((x) => { const i = ready(w, x); w.td.sent(DEFAULT_ORG, [i], w.tm.id, '총괄'); return i; });
    const c = ready(w, '다');
    expect(w.td.oneDone(w.tm.id, c, 'x')).toHaveProperty('error');
    expect(w.td.oneDone(w.tm.id, a!, '가 끝')).toEqual({ left: 1 });
    expect(w.hub.autoSend('green')).toBe(0); // 커밋 확인 전
    w.store.setKv(`todos:gap:${w.tm.id}`, Date.now());
    expect(w.hub.autoSend('green')).toBe(1); expect(st(w, c)).toBe('sent'); expect(st(w, b!)).toBe('sent');
    ready(w, '라'); expect(w.hub.autoSend('green')).toBe(0); // 신호 하나에 한 번만
    go(); await w.idle();
  });

  it('총괄에게: 저절로 보낸 것과 팀이 안 정해진 것을 한 번씩 알린다 · 끄기는 조직마다', async () => {
    const w = world(); ready(w, '저절로 간 일'); w.td.add(DEFAULT_ORG, { title: '갈 팀 없는 일' }, '총괄');
    w.hub.autoSend('green', T0()); await w.idle();
    const n = w.td.poNote(DEFAULT_ORG)!; expect(n.text).toMatch(/다시 보내지 마라.*저절로 간 일/); expect(n.text).toMatch(/팀이 안 정해져.*갈 팀 없는 일/); n.commit();
    expect(w.td.poNote(DEFAULT_ORG)?.text ?? '').not.toMatch(/다시 보내지|안 정해져/);
    const o = w.store.insertOrg({ name: '둘째', color: '#111' });
    expect((await w.req('PUT', '/api/todos/auto', { on: false }, o.id)).status).toBe(200);
    expect([w.td.autoOn(o.id), w.td.autoOn(DEFAULT_ORG)]).toEqual([false, true]);
  });
});
