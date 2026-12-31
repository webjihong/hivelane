import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { TurnHandle, TurnResult, TurnSpec } from '../server/agents/runner.ts';
import { NullNotifier } from '../server/notify/index.ts';
import { PoHub } from '../server/po/hub.ts';
import { HeavySlots } from '../server/po/slots.ts';
import { Search } from '../server/search/index.ts';
import { DEFAULT_BLOCKED, DEFAULT_HEAVY, DEFAULT_ORG } from '../server/store.ts';
import type { TeamTools } from '../server/teams/tools.ts';
import { Orchestrator, type TurnRunner } from '../server/teams/orchestrator.ts';
import { todosOf } from '../server/todos.ts';
import * as xorg from '../server/xorg.ts';
import { flushPendingDeploys, headOf } from '../server/xorg.ts';
import type { PoTools } from '../server/po/agent.ts';
import { makeRepo, testEnv } from './helpers.ts';

/**
 * 조직 A 총괄이 B 에 전달 → B 총괄이 그 턴에 send_to_team → 팀 완료 → A 총괄 사건 큐에 회신(사용자 개입 없음).
 * B 팀이 서버 자신의 저장소를 고친 일이면 「재시작 대기」 → 재시작 때 「반영됨」 후속 회신.
 */
function world(selfRepo = false) {
  const { cfg, store } = testEnv();
  const repo = makeRepo();
  const b = store.insertOrg({ name: 'Hivelane' });
  const project = store.insertProject({ name: 'hivelane', path: repo, base_ref: 'main', deps_strategy: 'none', heavy_patterns: DEFAULT_HEAVY, blocked_patterns: DEFAULT_BLOCKED, memory_paths: [], default_template_id: 'tpl-ops', org_id: b.id });
  const runningSha = headOf(repo)!;
  let poTurn: ((spec: TurnSpec) => void | Promise<void>) | null = null;
  let hold = false; // 켜면 팀 턴이 끝나지 않는다(보고는 시험이 직접 부른다)
  const poPrompts: string[] = [];
  const runner: TurnRunner = {
    async runTurn(spec: TurnSpec, _h: TurnHandle): Promise<TurnResult> {
      const base = { ok: true, subtype: 'success', text: '-', costUsd: 0, sessionId: 's', interrupted: false, error: null, contextTokens: 10 };
      if (!spec.team) { poPrompts.push(spec.prompt); await poTurn?.(spec); return base; } // 총괄 턴
      if (hold) await new Promise(() => {});
      // 팀: 저장소를 고치고 커밋한 뒤 완료 보고
      writeFileSync(join(spec.cwd, 'fix.txt'), 'fixed\n');
      execFileSync('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '--allow-empty', '-qm', 'fix'], { stdio: 'pipe' });
      (spec.toolsImpl as TeamTools).report('done', '**결론: 고쳤습니다.** 커밋 abc · 테스트 통과');
      return base;
    },
  };
  const notifier = new NullNotifier();
  const orch = new Orchestrator({ cfg, store, runner, slots: new HeavySlots(2), notifier, selfRepo: selfRepo ? { root: repo, runningSha } : null });
  const hub = new PoHub({ cfg, store, runner, orch, search: new Search(store), notifier });
  const team = orch.createStanding({ org_id: b.id, name: 'hiveline', project_id: project.id, template_id: 'tpl-ops', brief: '유지보수' });
  const tools = (id: string) => (orch as unknown as { toolsFor(id: string): TeamTools }).toolsFor(id);
  /** 일하는 중인 업무 팀(B 조직) */
  const task = async (title: string) => {
    hold = true;
    const t = orch.createFromProposal(store.insertProposal({ org_id: b.id, project_id: project.id, title, instruction: title, brief: title, template_id: null, roles: [{ key: 'dev', name: '개발', model: 'opus', mode: 'session', tools: 'write' }], priority: 'normal', budget_usd: null, note: '' }).id);
    void orch.start(t.id);
    await until(() => store.getTeam(t.id)!.state === 'running' && orch.isRunning(t.id));
    return t;
  };
  /** 팀이 지시를 읽고 보고한다 */
  const report = (id: string, summary: string, status: 'done' | 'failed' = 'done') => {
    const o = orch as unknown as { L(id: string): { pending: string[] }; finish(id: string, r: { status: string; summary: string }): void };
    o.L(id).pending.length = 0;
    o.finish(id, { status, summary });
  };
  /** 사건이 모이기를 기다리지 않고 바로 총괄에게 */
  const go = () => { const a = hub.get(b.id) as unknown as { jobs: { kind: string }[]; pump(): Promise<void> }; if (store.pendingPoEvents(b.id).length) { a.jobs.push({ kind: 'events' }); void a.pump(); } };
  /** B 총괄의 다음 턴에서 도구를 쓴다 */
  const turn = async (start: () => void, f: (t: PoTools, prompt: string) => unknown) => {
    // 앞서 온 사건을 다 처리한 뒤에 시작한다(이 턴에 섞이지 않게)
    go();
    await until(() => !store.pendingPoEvents(b.id).length && !hub.get(b.id).busy);
    let end = false;
    poTurn = async (spec) => { poTurn = null; await f(spec.toolsImpl as PoTools, spec.prompt); end = true; };
    start();
    go();
    await until(() => end && !hub.get(b.id).busy);
    expect(end).toBe(true);
  };
  const forward = (message: string, todo?: number[]) => store.addPoEvent('forward', null, { from: DEFAULT_ORG, from_name: '쇼핑몰', message, ...(todo ? { todo } : {}) }, b.id);
  const replies = () => (store.db.prepare("SELECT payload FROM po_events WHERE type = 'xorg_reply' AND org_id = ? ORDER BY id").all(DEFAULT_ORG) as { payload: string }[]).map((x) => JSON.parse(x.payload) as { asked: string; answer: string; status: string; team_id: string });
  const lastReport = (id: string) => JSON.parse((store.db.prepare("SELECT payload FROM po_events WHERE type IN ('report', 'team_reply') AND team_id = ? ORDER BY id DESC LIMIT 1").get(id) as { payload: string }).payload) as { xorg?: boolean; replied?: string[]; answer: string };
  return { store, orch, hub, b, team, repo, notifier, poPrompts, tools, task, report, turn, forward, replies, lastReport, setHold: (v: boolean) => { hold = v; }, setPoTurn: (f: (spec: TurnSpec) => void) => { poTurn = f; } };
}
const until = async (f: () => boolean, ms = 8000) => { const t0 = Date.now(); while (!f() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 30)); };

describe('조직 간 요청 자동 회신', () => {
  it('A → B 전달, B 총괄이 그 턴에 send_to_team, 팀 완료 → A 총괄에게 자동 회신(사용자 개입 없음)', async () => {
    const w = world();
    // B 총괄 턴: 받은 전달을 팀에 맡긴다
    w.setPoTurn((spec) => { if (spec.prompt.includes('[다른 조직에서 전달]')) ((spec.toolsImpl as PoTools).sendToTeam(w.team.id, '버그 고쳐 줘')); });
    w.store.addPoEvent('forward', null, { from: DEFAULT_ORG, from_name: '렌시스', message: '총괄 send_to_team 버그 고쳐 주세요' }, w.b.id);
    await until(() => w.store.pendingPoEvents(DEFAULT_ORG).some((e) => e.type === 'xorg_reply'));
    const ev = w.store.pendingPoEvents(DEFAULT_ORG).find((e) => e.type === 'xorg_reply')!;
    const p = JSON.parse(ev.payload);
    expect(p).toMatchObject({ from: w.b.id, team_id: w.team.id, team_name: 'hiveline', status: 'done' });
    expect(p.asked).toContain('send_to_team 버그');
    expect(p.answer).toContain('고쳤습니다');
    expect(w.store.chat(50, undefined, w.b.id).some((c) => c.body.includes('자동 회신'))).toBe(true); // 우리 조직 기록
  });

  it('전달 없이 맡긴 일은 회신하지 않는다', async () => {
    const w = world();
    w.orch.message(w.team.id, '그냥 일', 'po');
    await w.orch.idle();
    expect(w.store.pendingPoEvents(DEFAULT_ORG).filter((e) => e.type === 'xorg_reply')).toHaveLength(0);
  });

  it('서버 자신의 저장소를 고친 일이면 「재시작 대기」로 회신하고, 재시작 때 「반영됨」을 보낸다', async () => {
    const w = world(true);
    w.setPoTurn((spec) => { if (spec.prompt.includes('[다른 조직에서 전달]')) ((spec.toolsImpl as PoTools).sendToTeam(w.team.id, '버그 고쳐 줘')); });
    w.store.addPoEvent('forward', null, { from: DEFAULT_ORG, from_name: '렌시스', message: '버그 고쳐 주세요' }, w.b.id);
    await until(() => w.store.pendingPoEvents(DEFAULT_ORG).some((e) => e.type === 'xorg_reply'));
    const first = JSON.parse(w.store.pendingPoEvents(DEFAULT_ORG).find((e) => e.type === 'xorg_reply')!.payload);
    expect(first.deploy).toContain('재시작 대기');
    expect(w.store.getKv<unknown[]>('xorg:pending_restart', [])).toHaveLength(1);
    // 재시작(서버 시작 때 부름)
    expect(flushPendingDeploys(w.store, headOf(w.repo))).toBe(1);
    const deployed = w.store.pendingPoEvents(DEFAULT_ORG).map((e) => JSON.parse(e.payload)).find((x) => x.kind === 'deployed');
    expect(deployed.answer).toContain('반영');
    expect(w.store.getKv<unknown[]>('xorg:pending_restart', [])).toHaveLength(0);
  });
});

describe('조직 간 요청 ↔ 할 일', () => {
  it('맡긴 할 일은 회신으로 확인 중 → 총괄이 전하면 끝남 · 받은 조직이 나중에 보내도 회신된다', async () => {
    const w = world(); const td = todosOf(w.store);
    const a = td.add(DEFAULT_ORG, { title: '버그 고치기 맡기기' }, '총괄').id;
    td.forwarded(DEFAULT_ORG, [a], { id: w.b.id, name: 'Hivelane' });
    w.setPoTurn((spec) => { if (spec.prompt.includes('[다른 조직에서 전달]')) (spec.toolsImpl as PoTools).todoAdd([{ title: '버그 고치기', team_id: w.team.id, why: '앞 일이 끝나면' }]); });
    w.store.addPoEvent('forward', null, { from: DEFAULT_ORG, from_name: '쇼핑몰', message: '버그 고쳐 주세요', todo: [a] }, w.b.id);
    await until(() => td.ready(w.b.id).length === 1 && !w.hub.busy);
    const b = td.ready(w.b.id)[0]!;
    expect(b.how).toContain('쇼핑몰'); expect(td.get(DEFAULT_ORG, b.id)).toBeNull(); // 조직이 다르면 안 보인다
    expect(w.hub.autoSend('green', Date.now() + 600_000)).toBe(1);
    await until(() => td.get(DEFAULT_ORG, a)!.state === 'done');
    expect(td.get(DEFAULT_ORG, a)).toMatchObject({ state: 'done', result: '고쳤습니다. 커밋 abc · 테스트 통과' });
    await until(() => td.get(w.b.id, b.id)!.state === 'done');
    expect(td.get(w.b.id, b.id)!.state).toBe('done');
  });
});

describe('요청한 일의 결과만 회신한다(할 일 번호 기준)', () => {
  const add = (title: string, more: object = {}) => ({ add: [{ title, ...more }] });

  it('업무 팀도 한 번 회신하면 끝: 그 뒤 무관한 보고는 안 가고, 그 조직 총괄이 사용자에게 알린다', async () => {
    const w = world(); const t = await w.task('상품 화면');
    w.report(t.id, '상품 화면 끝');
    expect(w.replies()).toHaveLength(0);
    await w.turn(() => w.forward('용량 정리해 주세요'), (x) => x.sendToTeam(t.id, '용량 정리', undefined, add('용량 정리')));
    w.report(t.id, '**결론: 7GB 정리했습니다.**');
    expect(w.replies()).toHaveLength(1);
    expect(w.lastReport(t.id).xorg).toBe(true);
    await until(() => !w.store.pendingPoEvents(w.b.id).length && !w.hub.get(w.b.id).busy);
    // 자기 조직 일
    await w.turn(() => w.hub.get(w.b.id).say('버튼도 고쳐줘'), (x) => x.sendToTeam(t.id, '버튼 고치기', undefined, add('버튼 고치기')));
    w.report(t.id, '**결론: 버튼 PR 을 올렸습니다.**');
    expect(w.replies()).toHaveLength(1);
    expect(w.lastReport(t.id).xorg).toBeUndefined();
    const told = () => w.notifier.sent.find((x) => x.title.startsWith('[Hivelane]') && x.body.includes('버튼 PR'));
    await until(() => !!told());
    expect(told()).toBeTruthy();
    // 할 일 없이 온 두 번째 보고도 가지 않는다
    w.report(t.id, '덧붙임');
    expect(w.replies()).toHaveLength(1);
  });

  it('같은 턴에 찾은 결함·자기 일에는 요청 표시가 붙지 않고, 애매하면 어느 일인지 밝히게 한다', async () => {
    const w = world(); const td = todosOf(w.store); const t = await w.task('배너');
    let said = '';
    await w.turn(() => w.forward('개발 방식을 바꿔 주세요'), async (x, prompt) => {
      const req = Number(/요청 번호 (\d+)/.exec(prompt)?.[1]);
      said = x.todoAdd([{ title: '배너 기본 문구가 그대로 보임', kind: 'defect' }]);
      x.todoAdd([{ title: '배너 문구 결함', kind: 'defect', request: 0 }, { title: '개발 방식 바꾸기', request: req }]);
    });
    expect(said).toContain('request');
    const rows = td.ready(w.b.id);
    expect(rows.map((r) => [r.title, !!td.originOf(r.id)])).toEqual([['배너 문구 결함', false], ['개발 방식 바꾸기', true]]);
    // 요청 말고 다른 사건·다른 요청이 같은 턴에 오면 밝히기 전에는 보내지 않고, 밝히면 그것에만 붙는다
    for (const other of [() => w.forward('색도 바꿔 주세요'), () => w.store.addPoEvent('stall', t.id, {})]) {
      const out: string[] = [];
      let req = 0;
      await w.turn(() => { req = w.forward('문서 고쳐 주세요'); other(); }, async (x) => {
        out.push(await x.sendToTeam(t.id, '문서 고치기', undefined, add('문서 고치기'), '급함'));
        out.push(await x.sendToTeam(t.id, '문서 고치기', undefined, { ...add('문서 고치기'), request: req }, '급함'));
        out.push(await x.sendToTeam(t.id, '우리 버튼', undefined, { ...add('우리 버튼'), request: 0 }, '급함'));
      });
      expect(out[0]).toContain('request'); expect(out[1]).toContain('전달'); expect(out[2]).toContain('전달');
      const [doc, btn] = td.ofTeam(t.id, ['sent']).slice(-2);
      expect(td.originOf(doc!.id)).toMatchObject({ req, asked: '문서 고쳐 주세요' });
      expect(td.originOf(btn!.id)).toBeNull();
    }
  });

  it('요청받은 일과 자기 일을 한 보고에 끝내면 회신도 하고 그 조직 총괄도 알린다', async () => {
    const w = world(); const td = todosOf(w.store); const t = await w.task('주문');
    const own = td.add(w.b.id, { title: '주문 표 고치기' }, '총괄').id;
    td.sent(w.b.id, [own], t.id, '총괄');
    await w.turn(() => w.forward('용량 정리해 주세요'), (x) => x.sendToTeam(t.id, '용량 정리', undefined, add('용량 정리')));
    const n = w.notifier.sent.length;
    const both = td.ofTeam(t.id, ['sent']).map((x) => `#${x.id}`).join(', ');
    w.report(t.id, `**결론: 표도 고치고 용량도 정리했습니다(${both}).**`);
    expect(w.replies()).toHaveLength(1);
    expect(w.replies()[0]!.asked).toContain('용량 정리해');
    expect(w.lastReport(t.id).xorg).toBeUndefined();
    expect(w.lastReport(t.id).replied!.join()).toContain('용량 정리');
    const told = () => w.notifier.sent.slice(n).find((x) => x.title.startsWith('[Hivelane]') && x.body.includes('표도 고치고'));
    await until(() => !!told());
    expect(told()).toBeTruthy();
    expect(w.poPrompts.at(-1)).toContain('이미 자동 회신');
  });

  it('요청받은 일을 아직 못 끝냈으면 다른 일의 보고로 연결이 끊기지 않는다', async () => {
    const w = world(); const td = todosOf(w.store); const t = await w.task('재고');
    const own = td.add(w.b.id, { title: '재고 표' }, '총괄').id;
    td.sent(w.b.id, [own], t.id, '총괄');
    w.tools(t.id).setPlan(['재고 표'], [3], [[own]]);
    await w.turn(() => w.forward('용량 정리해 주세요'), (x) => x.sendToTeam(t.id, '용량 정리', undefined, add('용량 정리')));
    w.report(t.id, '**결론: 재고 표를 고쳤습니다.**');
    expect(w.replies()).toHaveLength(0);
    expect(w.lastReport(t.id).xorg).toBeUndefined();
    const req = td.ofTeam(t.id, ['sent', 'doing'])[0]!;
    w.tools(t.id).setPlan(['용량 정리'], [3], [[req.id]]);
    w.report(t.id, '**결론: 정리했습니다.**');
    expect(w.replies()).toHaveLength(1);
    expect(w.lastReport(t.id).xorg).toBe(true);
  });

  it('실패로 회신한 요청은 다시 시켜 끝나면 또 회신된다', async () => {
    const w = world(); const td = todosOf(w.store); const t = await w.task('정리');
    const a = td.add(DEFAULT_ORG, { title: '용량 정리 맡기기' }, '총괄').id;
    td.forwarded(DEFAULT_ORG, [a], { id: w.b.id, name: 'Hivelane' });
    await w.turn(() => w.forward('용량 정리해 주세요', [a]), (x) => x.sendToTeam(t.id, '용량 정리', undefined, add('용량 정리')));
    w.report(t.id, '못 했습니다', 'failed');
    expect(w.replies().map((r) => r.status)).toEqual(['failed']);
    expect(td.get(DEFAULT_ORG, a)!.state).toBe('ready');
    const id = td.ready(w.b.id)[0]!.id;
    td.sent(w.b.id, [id], w.team.id, '총괄');
    w.report(w.team.id, '정리했습니다');
    expect(w.replies().map((r) => r.status)).toEqual(['failed', 'done']);
    expect(['check', 'done']).toContain(td.get(DEFAULT_ORG, a)!.state);
  });

  it('총괄이 직접 끝남으로 정리한 요청도 회신된다(팀 보고에서 빠졌던 것)', async () => {
    const w = world(); const td = todosOf(w.store);
    await w.turn(() => w.forward('문서 고쳐 주세요'), (x) => x.todoAdd([{ title: '문서 고치기' }]));
    const b = td.ready(w.b.id)[0]!;
    xorg.flushReplies(w.store);
    expect(w.replies()).toHaveLength(0);
    td.set(b, { state: 'done', result: '이미 고쳐져 있음' }, '총괄');
    expect(xorg.flushReplies(w.store)).toBe(1);
    expect(xorg.flushReplies(w.store)).toBe(0);
    expect(w.replies()[0]!.answer).toContain('이미 고쳐져 있음');
  });
});

describe('요청 회신이 빠지거나 두 번 가지 않는다', () => {
  const add = (title: string) => ({ add: [{ title }] });
  /** 요청을 받아 할 일로만 두고 그 번호를 돌려준다 */
  const taken = async (w: ReturnType<typeof world>, msg: string) => { await w.turn(() => w.forward(msg), (x) => x.todoAdd([{ title: msg }])); return todosOf(w.store).ready(w.b.id).at(-1)!.id; };

  it('사용자가 팀에 짧게 시킨 일이 섞인 보고면 그 조직 총괄도 알린다', async () => {
    const w = world(); const t = await w.task('버튼');
    w.report(t.id, '처음 일 끝');
    w.store.addMessage({ team_id: t.id, from_label: '사용자', to_label: 'PM', kind: 'instruction', body: '색 고쳐' }); // 짧아서 할 일이 되지 않는다
    await w.turn(() => w.forward('용량 정리'), (x) => x.sendToTeam(t.id, '용량 정리', undefined, add('용량 정리'), '급함'));
    w.report(t.id, '색도 고치고 정리도 했습니다');
    expect(w.replies()).toHaveLength(1);
    expect(w.lastReport(t.id).xorg).toBeUndefined();
  });

  it('했다는 표시가 없는 요청은 다른 일의 보고로 회신하지 않고 총괄에게 묻는다(끝남으로 정리하면 회신)', async () => {
    const w = world(); const td = todosOf(w.store); const t = await w.task('재고');
    td.sent(w.b.id, [td.add(w.b.id, { title: '재고 표' }, '총괄').id], t.id, '총괄');
    const id = await taken(w, '용량 정리'); td.sent(w.b.id, [id], t.id, '총괄');
    w.report(t.id, '재고 표를 고쳤습니다');
    expect(w.replies()).toHaveLength(0);
    expect(w.store.pendingPoEvents(w.b.id).some((e) => e.type === 'todo_missed' && e.payload.includes(`#${id}`))).toBe(true);
    td.set(td.get(w.b.id, id)!, { state: 'done', result: '정리함' }, '총괄');
    w.orch.flushReplies(); w.orch.flushReplies();
    expect(w.replies().map((r) => r.answer)).toEqual(['정리함']);
  });

  it('제안 → 승인된 팀의 첫 보고만 회신된다', async () => {
    const w = world(); const td = todosOf(w.store);
    await w.turn(() => w.forward('새 화면 만들어 주세요'), (x) => x.proposeTeam({ project: 'hivelane', title: '새 화면', instruction: '새 화면', brief: '새 화면', work_type: 'simple', priority: 'normal', todo: add('새 화면') }));
    const id = td.ready(w.b.id)[0]!.id;
    const pr = td.links(id, 'proposal')[0]!.ref;
    const t = w.orch.createFromProposal(pr);
    w.report(t.id, '만들었습니다'); w.report(t.id, '덧붙임');
    expect(w.replies()).toHaveLength(1);
    expect(w.lastReport(t.id).xorg).toBeUndefined();
  });

  it('회신이 끝난 일을 같은 조직이 다시 맡기면 새 결과만 간다', async () => {
    const w = world(); const td = todosOf(w.store); const t = await w.task('정리');
    const id = await taken(w, '용량 정리'); td.sent(w.b.id, [id], t.id, '총괄');
    w.report(t.id, '옛 결과');
    td.set(td.get(w.b.id, id)!, { state: 'done' }, '총괄');
    await w.turn(() => w.forward('한 번 더 정리'), (x) => x.proposeTeam({ project: 'hivelane', title: '다시 정리', instruction: '정리', brief: '정리', work_type: 'simple', priority: 'normal', todo: { ids: [id] } }));
    w.orch.flushReplies();
    expect(w.replies()).toHaveLength(1);
    const t2 = w.orch.createFromProposal(td.links(id, 'proposal')[0]!.ref);
    w.report(t2.id, '새 결과');
    expect(w.replies().map((r) => r.answer)).toEqual(['옛 결과', '새 결과']);
  });

  it('끝난 팀을 이 조직 일로 다시 살리면 예전 요청 조직에 가지 않는다', async () => {
    const w = world(); const td = todosOf(w.store); const t = await w.task('정리');
    const id = await taken(w, '용량 정리'); td.sent(w.b.id, [id], t.id, '총괄');
    w.report(t.id, '정리함');
    w.store.updateTeam(t.id, { state: 'done' });
    expect(await w.hub.get(w.b.id).tools().reopenTeam(t.id, '버튼 추가', '버튼 추가', add('버튼 추가'))).toContain('복귀');
    w.report(t.id, '버튼을 더했습니다');
    expect(w.replies()).toHaveLength(1);
  });

  it('취소한 요청은 하지 않았다고 알리고, 되살려 끝내면 결과를 다시 보낸다', async () => {
    const w = world(); const td = todosOf(w.store); const id = await taken(w, '문서 고치기');
    td.set(td.get(w.b.id, id)!, { state: 'cancelled', why: '필요 없음' }, '총괄');
    w.orch.flushReplies(); w.orch.flushReplies();
    expect(w.replies()).toHaveLength(1);
    expect(w.replies()[0]).toMatchObject({ status: 'failed' }); expect(w.replies()[0]!.answer).toContain('필요 없음');
    td.set(td.get(w.b.id, id)!, { state: 'ready' }, '총괄');
    td.sent(w.b.id, [id], w.team.id, '총괄');
    w.report(w.team.id, '고쳤습니다');
    expect(w.replies().map((r) => r.status)).toEqual(['failed', 'done']);
  });

  it('섞인 턴에서 none 으로 보내도 어느 일인지 밝히게 한다 · 서로 다른 요청은 합치지 않는다', async () => {
    const w = world(); const td = todosOf(w.store); const t = await w.task('문서');
    const out: string[] = [];
    await w.turn(() => { w.forward('하나'); w.forward('둘'); }, async (x) => { out.push(await x.sendToTeam(t.id, '확인해 줘', undefined, { none: '확인 물음' }, '급함')); });
    expect(out[0]).toContain('request');
    const a = await taken(w, '셋'); const b = await taken(w, '넷');
    expect(w.hub.get(w.b.id).tools().todoUpdate(a, { merge_into: b })).toContain('합치지 않았다');
    expect(td.owed(a)).not.toBeNull();
  });
});

describe('예전 버전이 남긴 팀 연결 정리(시작할 때 한 번)', () => {
  it('회신한 연결은 끊고, 아직 안 한 것은 할 일로 남기고, 잘못 붙은 할 일 표시는 뗀다', async () => {
    const w = world(); const td = todosOf(w.store);
    const old = '2026-01-01T00:00:00.000Z';
    const link = (asked: string) => ({ from: DEFAULT_ORG, from_name: '쇼핑몰', asked, at: old, todo: [7] });
    const sent = await w.task('끝낸 팀'); const waiting = await w.task('안 끝낸 팀');
    w.store.setKv(`xorg:team:${sent.id}`, link('용량 정리'));
    w.store.setKv(`xorg:team:${waiting.id}`, link('[사용자 지시] 용량 정리'));
    w.store.addPoEvent('xorg_reply', null, { team_id: sent.id, asked: '용량 정리', answer: '함', status: 'done' }, DEFAULT_ORG);
    w.store.addPoEvent('xorg_reply', null, { team_id: waiting.id, asked: '다른 요청', answer: '함', status: 'done' }, DEFAULT_ORG);
    const wrong = td.add(w.b.id, { title: '배너 결함', kind: 'defect' }, '총괄').id;
    td.sent(w.b.id, [wrong], sent.id, '총괄');
    td.fromOrg(wrong, link('x'));
    const right = td.add(w.b.id, { title: '문서 고치기' }, '총괄').id;
    td.fromOrg(right, link('x'));
    const gone = td.add(w.b.id, { title: '예전에 끝낸 요청', state: 'done' }, '총괄').id;
    td.fromOrg(gone, link('x'));
    w.store.setKv(`xorg:team:${w.team.id}`, link('답하고 쉬는 중'));
    const before = w.replies().length;
    xorg.migrateLinks(w.store);
    for (const t of [sent, waiting]) expect(w.store.getKv(`xorg:team:${t.id}`, null)).toBeNull();
    expect(td.originOf(wrong)).toBeNull(); expect(td.get(w.b.id, wrong)!.how).toBe('');
    expect(td.originOf(right)).not.toBeNull();
    const kept = td.ofTeam(waiting.id, ['sent']);
    expect(kept.map((x) => x.title)).toEqual(['용량 정리']);
    // 회신 기록이 지워진 끝난 일은 다시 보내지 않고, 답하고 쉬는 직속 팀의 연결은 끊는다
    expect(td.originOf(gone)!.replied).toBeTruthy();
    expect(td.ofTeam(w.team.id, ['sent', 'ready'])).toHaveLength(0);
    w.orch.flushReplies();
    expect(w.replies()).toHaveLength(before);
    // 한 번만
    xorg.migrateLinks(w.store);
    expect(td.ofTeam(waiting.id, ['sent'])).toHaveLength(1);
    w.report(sent.id, '배너를 고쳤습니다');
    expect(w.replies()).toHaveLength(before);
    w.report(waiting.id, '3GB 정리했습니다');
    expect(w.replies()).toHaveLength(before + 1);
    expect(w.replies().at(-1)!.asked).toBe('용량 정리');
  });
});
