/** 「할 일」의 지금 상태: 둘째 줄 · 묶음과 개수 · 「운영 배포 대기」는 총괄이 정한 것만 */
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
    expect(nowText(x({ prod_left: true }), null)).toBe('개발 끝, 운영 배포 대기');
    expect(nowText(x({ state: 'sent' }), null)).toBe('보냄');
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
    expect(w.po.todoUpdate(a, { prod_left: true, also: [b] })).toContain('운영 배포만 남음');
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

it('하는 중 · 확인 중 · 운영 배포 대기를 따로 묶고 개수를 나눈다 · 표시에 이름이 있다', async () => {
  const w = world();
  w.add('만드는 것', { state: 'doing' }); w.add('보낸 것', { state: 'sent' });
  for (const n of ['확인1', '확인2']) w.add(n, { state: 'check' });
  w.po.todoUpdate(w.add('배포할 것', { state: 'check' }), { prod_left: true });
  w.add('나중 것', { why: '이것은 기다리는 이유' });
  const T = await import('../web/src/todos.tsx'); const { TodoScreen } = await import('../web/src/Todo.tsx').then((m) => ({ TodoScreen: m.TodoBody }));
  const busy = { id: w.team.id, name: '다른 일 하는 팀', state: 'running', lifetime: 'standing', stage: 0, members: [], org_id: DEFAULT_ORG };
  const snap = { teams: [], chat: [], proposals: [], prs: [], projects: [], orgs: [], settings: {}, reads: {}, api: 28, todosByOrg: { [DEFAULT_ORG]: w.td.counts(DEFAULT_ORG) } } as unknown as StateSnapshot;
  const html = renderToString(createElement(TodoScreen, { snap, focus: [], list: T.normTodos(w.td.list(DEFAULT_ORG)) })).replace(/<!-- -->/g, '');
  for (const [name, n] of [['하는 중', 2], ['확인 중', 2], ['운영 배포 대기', 1], ['보낼 것', 1]] as const) {
    expect(html, name).toContain(`>${name} <b>${n}</b>`);
    expect(html, name).toMatch(new RegExp(`<h2>(<span class="nm">)?${name}(</span>)? <span class="n">${n}</span>`));
  }
  for (const a of ['보냄', '하는 중', '확인 중', '운영 배포 대기']) expect(html).toContain(`role="img" aria-label="${a}"`);
  expect(html).toContain('이것은 기다리는 이유');
  expect(html).not.toContain('앞 일이 끝나면 보냄');
  expect(html).toContain('표시 뜻');
  // 확인 중인 항목만 있는 팀이 다른 일을 하고 있어도 어디엔가 보인다
  const only = renderToString(createElement(TodoScreen, { snap: { ...snap, teams: [busy] } as never, focus: [], list: T.normTodos({ items: [{ id: 1, state: 'check', title: '확인', team_id: w.team.id }] }) }));
  expect(only).toContain('할 일 없이 일하는 팀');
  const legend = renderToString(createElement((await import('../web/src/Todo.tsx')).Legend));
  for (const a of ['보냄', '하는 중', '확인 중', '운영 배포 대기', '끝남', '취소']) expect(legend).toContain(`<b>${a}</b>`);
});
