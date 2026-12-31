/** 「할 일」의 지금 상태: 둘째 줄 · 주제별 묶음과 개수 · 「배포 대기」는 총괄이 정한 것만 */
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { beforeAll, describe, expect, it } from 'vitest';
import type { StateSnapshot, TodoView } from '../shared/types.ts';
import { NullNotifier } from '../server/notify/index.ts';
import { PoHub } from '../server/po/hub.ts';
import { HeavySlots } from '../server/po/slots.ts';
import { Search } from '../server/search/index.ts';
import { DEFAULT_ORG } from '../server/store.ts';
import { Orchestrator, type TurnRunner } from '../server/teams/orchestrator.ts';
import { todosOf } from '../server/todos.ts';
import { Watcher } from '../server/watch.ts';
import { testEnv } from './helpers.ts';

const mem = new Map<string, string>([['hl-lang', 'ko']]);
const g = globalThis as Record<string, unknown>;
g.localStorage ??= { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) };
g.window ??= { addEventListener: () => {}, removeEventListener: () => {}, scrollTo: () => {}, matchMedia: () => ({ matches: false, addEventListener: () => {} }) };
g.location ??= { hash: '', search: '', pathname: '/', href: 'http://localhost/' };
g.history ??= { replaceState: () => {} };

function world() {
  const { cfg, store } = testEnv();
  const runner: TurnRunner = { async runTurn() { throw new Error('안 씀'); } };
  const notifier = new NullNotifier();
  const orch = new Orchestrator({ cfg, store, runner, slots: new HeavySlots(1), notifier });
  const hub = new PoHub({ cfg, store, runner, orch, search: new Search(store), notifier });
  const td = todosOf(store);
  const team = orch.createStanding({ name: '화면팀', project_id: null, template_id: 'tpl-ops', brief: '상시' });
  const add = (title: string, x: object = {}) => td.add(DEFAULT_ORG, { title, team_id: team.id, why: '앞 일이 끝나면 보냄', ...x }, '총괄').id;
  return { store, td, team, add, po: hub.get(DEFAULT_ORG).tools(), view: (id: number) => td.view(DEFAULT_ORG, id)! };
}

describe('둘째 줄', () => {
  let nowText: (typeof import('../web/src/todos.tsx'))['nowText'];
  beforeAll(async () => { ({ nowText } = await import('../web/src/todos.tsx')); });
  const x = (p: Partial<TodoView>) => ({ state: 'check', why: '앞 일이 끝나면 보냄', how: '', result: '', team_id: 't', prod_left: false, old_result: false, now: null, steps: null, ...p }) as TodoView;

  it('결과가 있으면 첫 줄을 짧게, 없으면 상태만 · 옛 이유는 나오지 않는다', () => {
    expect(nowText(x({ result: '**결론: dev 에서 확인함.**\n- 자세히' }), null)).toBe('dev 에서 확인함.');
    expect(nowText(x({}), null)).toBe('확인 중');
    expect(nowText(x({ prod_left: true }), null)).toBe('운영에 올리면 끝');
    expect(nowText(x({ state: 'sent' }), null)).toBe('팀에 보냄');
    expect(nowText(x({ state: 'doing' }), null)).toBe('만드는 중');
    expect(nowText(x({ state: 'doing', steps: { done: 1, total: 3, now: '화면 고치기' } }), null)).toBe('화면 고치기');
    expect(nowText(x({ state: 'sent', team_id: null, how: '「다른」 조직에 맡김' }), null)).toBe('「다른」 조직에 맡김');
  });
  it('다시 맡기기 전의 결과는 지금 상태로 보이지 않는다', () => {
    expect(nowText(x({ state: 'doing', result: '지난번 결과', old_result: true }), null)).toBe('만드는 중');
  });
  it('서버가 아는 사실과 팀이 멈춘 이유가 먼저 나온다', () => {
    expect(nowText(x({ now: 'dev_deploy', result: '고침' }), null)).toBe('dev 배포 중 · 고침');
    expect(nowText(x({ now: 'prod_deploy', prod_left: true }), null)).toBe('운영 배포 중');
    expect(nowText(x({ now: 'restart' }), null)).toBe('서버를 다시 시작하면 반영됨');
    expect(nowText(x({ state: 'doing' }), { held: '대기열', busy: '일하는 중' })).toBe('대기열');
    // 확인 중인 일은 팀이 다른 일로 멈춰도 상관없다
    expect(nowText(x({}), { held: '멈춤', busy: null })).toBe('확인 중');
  });
});

describe('운영 배포만 남음', () => {
  it('dev_at 이나 결과 글로 짐작하지 않고 총괄이 정한 것만 · 여러 개를 한 번에 · 되돌릴 수 있다', () => {
    const w = world();
    const [a, b, c] = ['가', '나', '다'].map((n) => { const id = w.add(n, { state: 'check', result: '운영 배포만 남음' }); w.po.todoUpdate(id, { dev: true }); return id; }) as [number, number, number];
    expect([a, b, c].map((i) => w.view(i).prod_left)).toEqual([false, false, false]);
    expect(w.po.todoUpdate(a, { prod_left: true, also: [b] })).toContain('배포 대기');
    expect([a, b, c].map((i) => w.view(i).prod_left)).toEqual([true, true, false]);
    w.po.todoUpdate(b, { prod_left: false });
    expect(w.view(b)).toMatchObject({ prod_left: false, state: 'check' });
    expect(w.po.todoUpdate(a, { prod_left: true, also: [b], title: '함께 못 바꿈' })).toContain('고치지 않았다');
  });
  it('아직 안 보냈거나 끝났거나 이미 운영에 있으면 거절하고, 상태가 바뀌면 풀린다', () => {
    const w = world();
    expect(w.po.todoUpdate(w.add('안 보냄'), { prod_left: true })).toContain('고치지 않았다');
    const live = w.add('운영', { state: 'check' }); w.po.todoUpdate(live, { prod: true });
    expect(w.po.todoUpdate(live, { prod_left: true })).toContain('이미 운영');
    const id = w.add('다시', { state: 'check', result: '지난 결과 글' }); w.po.todoUpdate(id, { prod_left: true });
    w.td.sent(DEFAULT_ORG, [id], w.team.id, '총괄');
    // 다시 맡기면 지난 결과가 지금 상태처럼 보이지 않는다(기록에는 남음)
    expect(w.view(id)).toMatchObject({ state: 'sent', prod_left: false, result: '' });
    expect(w.td.detail(DEFAULT_ORG, id)!.log.some((l) => l.what === '지난 결과' && l.note === '지난 결과 글')).toBe(true);
    const p = w.add('배포됨', { state: 'check' }); w.po.todoUpdate(p, { prod_left: true }); w.po.todoUpdate(p, { prod: true });
    expect(w.view(p).prod_left).toBe(false);
  });
  it('총괄이 결과를 전해도 운영 배포가 남은 것은 저절로 끝나지 않는다', () => {
    const w = world(); const id = w.add('보고함', { state: 'sent' });
    w.td.reported(w.team.id, 'done', '고쳤습니다', false);
    w.po.todoUpdate(id, { prod_left: true });
    w.td.relayed([w.team.id]);
    expect(w.view(id)).toMatchObject({ state: 'check', prod_left: true });
  });
  it('다시 확인할 일이 생기거나, 만드는 중인 일을 합치면 「확인 중」으로 돌아온다', () => {
    const w = world(); const ship = () => { const id = w.add('배포', { state: 'check' }); w.po.todoUpdate(id, { prod_left: true, dev: true }); return id; };
    const [a, b, c, d] = [ship(), ship(), ship(), ship()];
    w.po.todoUpdate(a, { state: 'check', result: '오류, 다시 확인' }); w.po.todoUpdate(b, { dev: false }); w.po.todoUpdate(d, { result: '다음 배포에 나감' });
    w.po.todoUpdate(w.add('만드는 것', { state: 'doing' }), { merge_into: c });
    expect([a, b, c, d].map((i) => w.view(i).prod_left)).toEqual([false, false, false, true]);
  });
  it('답한 뒤 이어서 하면 지난 결과를 비우고, 예전 버전이 남긴 지난 결과는 지난 것으로 표시한다', () => {
    const w = world(); const id = w.add('물음', { state: 'ask', result: '여기까지 함' });
    w.td.set(w.td.get(DEFAULT_ORG, id)!, { state: 'sent' }, '사용자', '답함'); expect(w.view(id).result).toBe('');
    const old = w.add('예전', { state: 'sent', result: '지난 것' }); w.td.log(old, '총괄', '팀에 보냄');
    expect(w.view(old)).toMatchObject({ result: '지난 것', old_result: true });
    w.po.todoUpdate(old, { result: '반쯤 함' }); expect(w.view(old).old_result).toBe(false);
  });
  it('감시를 취소하면 화면이 다시 받도록 알린다', () => {
    const w = world(); const id = w.add('배포', { state: 'check' }); w.td.link(id, 'watch', 'w-2', 'running|prod');
    const watcher = new Watcher({ store: w.store, exec: async () => ({ code: 1, out: '', err: '' }) }); watcher.onDone = (i, s) => w.td.watched(i, s);
    w.store.setKv('watches', [{ id: 'w-2', org_id: DEFAULT_ORG, status: 'running', kind: 'pr', label: 'x' }]);
    const rev = w.td.counts(DEFAULT_ORG).rev; watcher.cancel(DEFAULT_ORG, 'w-2');
    expect(w.td.counts(DEFAULT_ORG).rev).not.toBe(rev); expect(w.view(id).now).toBeNull();
  });
  it('배포 중은 돌고 있는 감시만 · 총괄에게 예전 항목을 가르라고 한 번만 알린다', () => {
    const w = world(); const id = w.add('배포', { state: 'check' });
    w.td.link(id, 'watch', 'w-1', 'running|prod');
    expect(w.view(id).now).toBeNull();
    w.store.setKv('watches', [{ id: 'w-1', status: 'running' }]); expect(w.view(id).now).toBe('prod_deploy');
    w.store.setKv('watches', [{ id: 'w-1', status: 'cancelled' }]); expect(w.view(id).now).toBeNull();
    w.po.todoUpdate(id, { dev: true });
    const n = w.td.poNote(DEFAULT_ORG)!; expect(n.text).toContain('prod_left'); n.commit();
    expect(w.td.poNote(DEFAULT_ORG)?.text ?? '').not.toContain('prod_left');
  });
});

it('주제마다 묶어 단계별 개수를 보이고, 정할 것은 위에 따로 · 거른 뒤에도 보내는 순서 번호는 전체 기준', async () => {
  const w = world();
  w.add('만드는 것', { state: 'doing', area: '상품 화면' }); w.add('보낸 것', { state: 'sent', area: '상품 화면' });
  for (const n of ['확인1', '확인2']) w.add(n, { state: 'check', area: '상품 화면' });
  w.po.todoUpdate(w.add('배포할 것', { state: 'check', area: '상품 화면' }), { prod_left: true });
  w.add('먼저 갈 것', { why: '이것은 기다리는 이유', area: '주문' }); w.add('나중 것', { area: '상품 화면' });
  w.add('고를 것', { state: 'ask', options: ['파랑', '빨강'], area: '주문' }); w.add('주제 없음', { state: 'doing' });
  const T = await import('../web/src/todos.tsx'); const { TodoBody, Legend } = await import('../web/src/Todo.tsx');
  const busy = { id: w.team.id, name: '다른 일 하는 팀', state: 'running', lifetime: 'standing', stage: 0, members: [], org_id: DEFAULT_ORG };
  const snap = { teams: [], chat: [], proposals: [], prs: [], projects: [], orgs: [], settings: {}, reads: {}, api: 28, todosByOrg: { [DEFAULT_ORG]: w.td.counts(DEFAULT_ORG) } } as unknown as StateSnapshot;
  mem.set(`hl-topics:${DEFAULT_ORG}`, JSON.stringify(['상품 화면', '주문', '']));
  const html = renderToString(createElement(TodoBody, { snap, focus: [], list: T.normTodos(w.td.list(DEFAULT_ORG)) })).replace(/<!-- -->/g, '');
  expect(html).toMatch(/aria-selected="true"[^>]*>대기·진행 <b>7<\/b>/); expect(html).toMatch(/aria-selected="false"[^>]*>배포 대기 <b>1<\/b>/);
  for (const [name, n] of [['시작 전', 2], ['만드는 중', 3], ['확인 중', 2]] as const) expect(html, name).toContain(`${name} <b>${n}</b>`);
  expect(html).toContain('시작 전 1 · 만드는 중 2 · 확인 중 2<'); expect(html).not.toContain('배포할 것');
  expect(html).toContain('내가 정할 것 <span class="n">1</span>'); expect(html).toContain('파랑'); expect(html).toContain('정할 것 1');
  const at = ['<b>주문</b>', '<b>상품 화면</b>', '<b>그 밖</b>'].map((x) => html.indexOf(x));
  expect(at.every((x) => x > 0) && at[0]! < at[1]! && at[1]! < at[2]!).toBe(true);
  expect(html).toContain('이것은 기다리는 이유');
  expect(html).toMatch(/나중 것[\s\S]*?시작 전<span class="muted"> · 2번째/);
  for (const old of ['하는 중 <', '보낼 것', '운영 배포 대기']) expect(html).not.toContain(old);
  // 「배포 대기」 탭: 그 주제만 · 막대와 보내는 순서는 없고, 정할 것은 그대로 위에
  mem.set(`hl-todo-tab:${DEFAULT_ORG}`, 'ship'); mem.set(`hl-topics:${DEFAULT_ORG}:ship`, JSON.stringify(['상품 화면']));
  const body = (items: unknown) => renderToString(createElement(TodoBody, { snap, focus: [], list: T.normTodos(items) })).replace(/<!-- -->/g, '');
  const ship = body(w.td.list(DEFAULT_ORG));
  expect(ship).toMatch(/aria-selected="true"[^>]*>배포 대기 <b>1<\/b>/); expect(ship).toContain('배포할 것'); expect(ship).toContain('파랑');
  for (const no of ['<b>주문</b>', '<b>그 밖</b>', 'tq-bar', 'tq-key', '보내는 순서', '만드는 것', '정할 것 1']) expect(ship, no).not.toContain(no);
  expect(body({ items: [{ id: 1, state: 'ready', title: '하나' }] })).toContain('「대기·진행」에 1개 있음');
  mem.delete(`hl-todo-tab:${DEFAULT_ORG}`);
  // 만드는 중인 할 일이 없는 팀이 다른 일을 하고 있어도 어디엔가 보인다
  const only = renderToString(createElement(TodoBody, { snap: { ...snap, teams: [busy] } as never, focus: [], list: T.normTodos({ items: [{ id: 1, state: 'check', title: '확인', team_id: w.team.id }] }) }));
  expect(only).toContain('할 일 없이 일하는 팀');
  const legend = renderToString(createElement(Legend));
  for (const a of ['시작 전', '만드는 중', '확인 중', '배포 대기', '끝남', '취소']) expect(legend).toContain(`<b>${a}</b>`);
});

describe('주제별 묶음', () => {
  it('두 탭의 합 = 남은 일 전체, 주제별 합 = 탭 개수, 정할 것·끝난 것은 합계에 넣지 않는다 · 순서와 이름', async () => {
    const { countsOf, topicsOf, stageOf, tabOf, TAB_STAGES } = await import('../web/src/topics.ts');
    const states = ['ready', 'sent', 'doing', 'check', 'ask', 'done', 'cancelled'] as const; const areas = ['상품', '상품 화면', ' 주문 ', '', '설정'];
    const xs = Array.from({ length: 700 }, (_, i) => ({ id: i, state: states[(i * i + (i >> 3)) % 7]!, area: areas[(i * 3 + (i >> 4)) % 5]!, prod_left: i % 3 === 0 }) as TodoView).filter((x) => x.state !== 'ask' || x.area === '설정');
    const left = xs.filter((x) => !['ask', 'done', 'cancelled'].includes(x.state)).length;
    const all = countsOf(xs); const g = topicsOf(xs, 'work'); const s = topicsOf(xs, 'ship');
    expect(all.total).toBe(left);
    expect(all.ready + all.make + all.check + all.ship).toBe(left);
    const sum = (x: typeof g) => x.reduce((n, t) => n + t.n.total, 0);
    expect(sum(g) + sum(s)).toBe(left); expect(sum(g)).toBe(all.ready + all.make + all.check); expect(sum(s)).toBe(all.ship); expect(all.ship).toBeGreaterThan(0);
    for (const [tab, x] of [['work', g], ['ship', s]] as const) {
      expect(sum(x)).toBe(xs.filter((i) => tabOf(i) === tab).length);
      for (const k of ['ready', 'make', 'check', 'ship'] as const) expect(x.reduce((n, t) => n + t.n[k], 0), k).toBe(TAB_STAGES[tab].includes(k) ? all[k] : 0);
    }
    expect(s.every((t) => t.asks === 0 && t.n.total > 0)).toBe(true);
    const by = s.filter((t) => t.key).map((t) => t.n.total); expect(by).toEqual([...by].sort((a, b) => b - a));
    // 그 탭에 일이 없는 주제는 숨긴다(정할 것만 있어도)
    expect(topicsOf([{ id: 1, state: 'ask', area: '가' }, { id: 2, state: 'check', prod_left: true, area: '나' }] as TodoView[], 'work')).toEqual([]);
    for (const t of [...g, ...s]) expect(t.items).toHaveLength(t.n.total);
    expect(g.reduce((n, t) => n + t.asks, 0)).toBe(xs.filter((x) => x.state === 'ask').length);
    expect(g.map((t) => t.key).sort()).toEqual(['', '상품', '상품 화면', '설정', '주문'].sort());
    expect(g[0]!.key).toBe('설정'); expect(g.at(-1)!.key).toBe('');
    const mid = g.slice(1, -1).map((t) => t.n.total); expect(mid).toEqual([...mid].sort((a, b) => b - a));
    // 시작 전은 받은 순서(보내는 순서)를 지킨다
    for (const t of g) { const ids = t.items.filter((x) => stageOf(x) === 'ready').map((x) => x.id); expect(ids).toEqual([...ids].sort((a, b) => a - b)); }
  });
  it('찾기는 주제 이름으로도 된다', () => {
    const w = world(); const id = w.add('단추 고치기', { area: '상품 화면' }); w.add('다른 것', { area: '주문' });
    expect(w.td.list(DEFAULT_ORG, { q: '상품 화면' }).items.map((x) => x.id)).toEqual([id]);
  });
  it('화면의 「시작 전」 순서는 서버가 보내는 순서와 같다(순서값이 겹쳐도)', () => {
    const w = world(); const ids = ['가', '나', '다', '라'].map((n) => w.add(n));
    w.store.db.prepare('UPDATE todos SET pos = 1').run();
    w.store.db.prepare('UPDATE todos SET updated_at = ? WHERE id = ?').run('2030-01-01T00:00:00.000Z', ids[3]);
    const seen = () => w.td.list(DEFAULT_ORG).items.filter((x) => x.state === 'ready').map((x) => x.id);
    expect(seen()).toEqual(w.td.ready(DEFAULT_ORG).map((x) => x.id));
    w.td.order(DEFAULT_ORG, [ids[2]!, ids[0]!], '사용자');
    expect(seen()).toEqual([ids[2], ids[0], ids[1], ids[3]]); expect(w.td.ready(DEFAULT_ORG).map((x) => x.id)).toEqual(seen());
  });
});
