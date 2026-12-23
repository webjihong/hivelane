/** 답을 마친 뒤 뒤에서 도는 작업: 즉시 답·끄기·도는 중 메시지·알림 차례·ambient·취소·팀·재시작 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { bgCount, bgHooks, bgPid, bgTasks, stopAllBg, stopBgTask, sweepBackground, BG_LONG_MS } from '../server/agents/background.ts';
import { AgentRunner, TurnHandle, type TurnResult, type TurnSpec } from '../server/agents/runner.ts';
import { NullNotifier } from '../server/notify/index.ts';
import { PoAgent } from '../server/po/agent.ts';
import { descendants, listProcs } from '../server/po/resources.ts';
import { HeavySlots } from '../server/po/slots.ts';
import { Search } from '../server/search/index.ts';
import { Orchestrator } from '../server/teams/orchestrator.ts';
import { newId, sleep } from '../server/util.ts';
import type { BgTaskView } from '../shared/types.ts';
import { testEnv, tmp } from './helpers.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude-bg.mjs', import.meta.url));
const until = async (f: () => boolean | Promise<boolean>, ms = 8000) => { const t = Date.now(); while (!await f()) { if (Date.now() - t > ms) throw new Error('timeout'); await sleep(20); } };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const kids = async (pid: number) => descendants(await listProcs(), [pid]).filter((p) => p.pid !== pid).map((p) => p.pid);
const runners: AgentRunner[] = [];
afterEach(async () => { await Promise.all(runners.splice(0).map((r) => r.closeLive())); bgHooks.long = null; bgHooks.longMs = BG_LONG_MS; });

function mk() {
  const { cfg, store } = testEnv();
  const runner = new AgentRunner({ store, slots: new HeavySlots(1), pathToClaude: FAKE, idleCloseMs: 200 });
  runners.push(runner);
  return { cfg, store, runner };
}
function solo(o: Partial<TurnSpec> = {}) {
  const e = mk();
  const agent = e.store.insertAgent({ team_id: null, role_key: 'po', role_name: '총괄', model: 'opus', run_mode: 'session', system_prompt: '', allowed_tools: [] });
  const cwd = tmp('hl-cwd-');
  const woke: Promise<TurnResult>[] = []; const aside: string[] = [];
  const turn = (prompt: string, h = new TurnHandle(), more: Partial<TurnSpec> = {}) => e.runner.runTurn({ agent, team: null, prompt, cwd, systemAppend: '', allowedTools: ['Bash'], resume: e.store.db.prepare('SELECT session_id s FROM agents WHERE id = ?').get(agent.id) ? (e.store.db.prepare('SELECT session_id s FROM agents WHERE id = ?').get(agent.id) as { s: string | null }).s : null, linger: () => true, onWake: (_h, p) => { woke.push(p); }, onAside: (t) => { aside.push(t); }, ...o, ...more } as TurnSpec, h);
  return { ...e, agent, turn, woke, aside };
}

describe('실행기: 뒤에서 도는 작업', () => {
  it('끝나지 않는 명령: 답은 바로 돌아오고 작업은 목록에 남는다(비밀값 가림) · 도는 중 메시지도 같은 세션에서 바로', async () => {
    const e = solo();
    const r = await e.turn('FOREVER');
    expect(r).toMatchObject({ ok: true, answered: true });
    const ts = bgTasks(e.agent.id);
    expect(ts).toHaveLength(1);
    expect(ts[0]!.command).toContain('http.server');
    expect(ts[0]!.command).not.toContain('abcdefghijklmnop');
    const pid = bgPid(e.agent.id)!;
    const r2 = await e.turn('두 번째');
    expect(r2.text).toContain('두 번째');
    expect(bgPid(e.agent.id)).toBe(pid);
    expect(bgTasks(e.agent.id)).toHaveLength(1);
  }, 20_000);

  it('끄기: 그 작업과 자식 프로세스만 꺼지고 다른 작업은 그대로 · 없는 작업은 false', async () => {
    const e = solo();
    await e.turn('FOREVER2');
    const pid = bgPid(e.agent.id)!;
    await until(async () => (await kids(pid)).length >= 4);
    const before = await kids(pid);
    const [a, b] = bgTasks(e.agent.id) as [BgTaskView, BgTaskView];
    expect(await stopBgTask(e.agent.id, 'nope')).toBe(false);
    expect(await stopBgTask(e.agent.id, a.id)).toBe(true);
    expect(bgTasks(e.agent.id).map((x) => x.id)).toEqual([b.id]);
    expect(before.filter(alive)).toHaveLength(2);
    expect(e.woke).toHaveLength(0);
    expect(await stopBgTask(e.agent.id, b.id)).toBe(true);
    await until(() => !alive(pid)); // 할 일이 없으면 세션도 닫힌다
    expect(before.filter(alive)).toHaveLength(0);
  }, 30_000);

  it('끝나는 명령: 끝나면 스스로 이어서 답하고 그 차례의 도구가 허용된다 · 뒤에 세션이 닫힌다', async () => {
    const e = solo();
    const r = await e.turn('TOOLWAKE SHORT:500');
    expect(r.answered).toBe(true);
    const pid = bgPid(e.agent.id)!;
    await until(() => e.woke.length === 1);
    expect((await e.woke[0]!).text).toBe('알림 답 · 도구 allow');
    await until(() => !alive(pid));
    expect(bgCount()).toBe(0);
  }, 20_000);

  it('알림 차례가 도는 중 온 메시지는 그 차례가 끝난 뒤 처리 · 합쳐진 답도 잃지 않는다', async () => {
    const e = solo();
    await e.turn('SHORT:300 FOREVER');
    await until(() => e.woke.length === 1);
    const r = await e.turn('이어서');
    expect((await e.woke[0]!).text).toBe('알림 답');
    expect(r.text).toContain('이어서');
    // 메시지를 처리하는 중에 작업이 끝나 두 답이 이어 온 경우와 합쳐진 경우
    await e.turn('SHORT:250');
    const m = await e.turn('SLOW:500 느린 답');
    expect(m.text).toContain('느린 답');
    await until(() => e.woke.length === 2);
    expect((await e.woke[1]!).text).toBe('알림 답');
  }, 20_000);

  it('메시지가 완료 알림에 합쳐지면 그 결과를 답으로 돌려준다(멈추지 않음)', async () => {
    const e = solo();
    // 작업이 끝나는 순간(목록에서 빠짐) 바로 메시지를 넣는다
    await e.turn('SHORT:300 FOREVER');
    const id = bgTasks(e.agent.id).find((t) => t.command === 'npm test')!.id;
    while (bgTasks(e.agent.id).some((t) => t.id === id)) await sleep(1);
    const r = await e.turn('MERGE 합쳐질 말');
    expect(r.ok).toBe(true);
    expect(`${r.text}${(await Promise.all(e.woke)).map((x) => x.text).join()}`).toMatch(/합침|합쳐질 말/);
  }, 20_000);

  it('ambient 작업만 있으면 세지 않고 바로 끝난다', async () => {
    const e = solo();
    expect((await e.turn('AMBIENT')).ok).toBe(true);
    expect(bgTasks(e.agent.id)).toHaveLength(0);
  }, 20_000);

  it('도는 중 답변만 취소하면 작업은 그대로 · 이어서 말할 수 있다', async () => {
    const e = solo();
    await e.turn('FOREVER');
    const h = new TurnHandle();
    const p = e.turn('SLOW:20000', h);
    await sleep(200);
    await h.interrupt();
    expect((await p).interrupted).toBe(true);
    expect(bgTasks(e.agent.id)).toHaveLength(1);
    expect((await e.turn('다음')).text).toContain('다음');
  }, 20_000);

  it('살려 두지 않는 턴(팀): 끝나기를 기다려 이어서 답하고, 기다리는 중 지시는 바로 전달된다', async () => {
    let inj: string | null = null;
    const e = solo({ linger: () => false, onWake: undefined, injectContext: () => { const x = inj; inj = null; return x; } });
    const h = new TurnHandle();
    const t0 = Date.now();
    let done = false;
    const p = e.turn('SHORT:2500', h).then((r) => { done = true; return r; });
    await until(() => !!e.store.db.prepare("SELECT 1 FROM agent_events WHERE kind = 'wait'").get());
    inj = '중간 지시'; h.flush!();
    await until(() => !!e.store.db.prepare("SELECT 1 FROM agent_events WHERE kind = 'text' AND body LIKE '%중간 지시%'").get());
    expect(Date.now() - t0).toBeLessThan(2300);
    expect(done).toBe(false);
    expect((await p).text).toBe('알림 답');
  }, 20_000);

  it('기다리던 작업을 사용자가 끄면 멈춰 있지 않고 이어서 진행한다', async () => {
    const e = solo({ linger: () => false, onWake: undefined });
    const p = e.turn('FOREVER');
    await until(() => !!e.store.db.prepare("SELECT 1 FROM agent_events WHERE kind = 'wait'").get());
    expect(await stopBgTask(e.agent.id, bgTasks(e.agent.id)[0]!.id)).toBe(true);
    expect((await p).ok).toBe(true);
    expect(e.store.db.prepare("SELECT 1 FROM agent_events WHERE kind = 'text' AND body LIKE '%마무리한다%'").get()).toBeTruthy();
  }, 20_000);

  it('답을 쓰는 사이 작업이 끝나면 답은 답대로, 알림 답은 따로 · 알림 차례의 도구도 허용', async () => {
    const e = solo();
    const r = await e.turn('TOOLWAKE SHORT:200 SLOW:600 원래 답');
    expect(r.text).toContain('원래 답');
    await until(() => e.woke.length === 1);
    expect((await e.woke[0]!).text).toBe('알림 답 · 도구 allow');
    await until(() => bgPid(e.agent.id) === null && bgCount() === 0);
  }, 20_000);

  it('살려 둔 세션에 온 새 일은 전부터 돌던 서버를 기다리지 않는다 · 알림 차례도 새 일의 상태와 상관없이 끝난다', async () => {
    let reported = true; // 앞 일은 보고를 마쳤다
    const e = solo({ linger: () => reported, onWake: undefined });
    await e.turn('FOREVER SHORT:300');
    reported = false; // 알림 차례가 도는 사이 새 지시가 왔다(kick 이 보고 표시를 지움)
    await until(() => bgTasks(e.agent.id).length === 1);
    expect((await e.turn('새 일')).text).toContain('새 일');
    expect(bgTasks(e.agent.id)).toHaveLength(1);
  }, 20_000);

  it('쓸 수 있는 도구가 바뀌면 새 세션으로 열고, 꺼진 작업을 알려 준다', async () => {
    const e = solo();
    await e.turn('FOREVER');
    const pid = bgPid(e.agent.id)!;
    const r = await e.turn('다음 일', new TurnHandle(), { allowedTools: ['Bash', 'WebFetch'] });
    expect(r.ok).toBe(true);
    expect(alive(pid)).toBe(false);
    expect(bgTasks(e.agent.id)).toHaveLength(0);
  }, 20_000);

  it('오래 돌면 한 번 알리기만 하고 끄지 않는다', async () => {
    const e = solo();
    let n = 0; bgHooks.longMs = 300; bgHooks.long = () => { n++; };
    await e.turn('FOREVER');
    await sleep(900);
    expect(n).toBe(1);
    expect(bgTasks(e.agent.id)).toHaveLength(1);
  }, 20_000);
});

describe('총괄: 답변 완료 · 뒤에서 도는 작업', () => {
  function po() {
    const e = mk();
    const notifier = new NullNotifier();
    const orch = new Orchestrator({ cfg: e.cfg, store: e.store, runner: e.runner, slots: new HeavySlots(1), notifier });
    const agent = new PoAgent({ cfg: e.cfg, store: e.store, runner: e.runner, orch, search: new Search(e.store), notifier });
    const says = () => e.store.chat(50).filter((c) => c.role === 'po').map((c) => c.body);
    return { ...e, orch, po: agent, notifier, says };
  }
  it('답·알림이 바로 나가고 「생각 중」이 풀린다 · 도는 중 메시지도 바로 답한다 · 끄기', async () => {
    const e = po();
    e.po.say('FOREVER');
    await until(() => e.says().length === 1 && !e.po.busy);
    expect(e.po.background()).toHaveLength(1);
    expect(e.notifier.sent.some((x) => x.tag?.startsWith('po-answer'))).toBe(true);
    e.po.say('두 번째 질문');
    await until(() => e.says().length === 2 && !e.po.busy);
    expect(await e.po.stopBackground(e.po.background()[0]!.id)).toBe(true);
    expect(e.po.background()).toHaveLength(0);
    expect(e.store.chat(50).some((c) => c.role === 'event' && c.body.includes('뒤에서 돌던 작업을 끔'))).toBe(true);
  }, 30_000);
  it('끝나는 명령은 끝난 뒤 이어서 답을 대화에 남긴다(그동안 생각 중)', async () => {
    const e = po();
    e.po.say('SHORT:600');
    await until(() => e.says().length === 1 && !e.po.busy);
    await until(() => e.says().length === 2 && !e.po.busy);
    expect(e.says()).toContain('알림 답');
  }, 20_000);
});

describe('팀: 보고한 뒤에는 뒤에서 도는 작업을 기다리지 않는다', () => {
  it('직속 팀이 보고를 마치면 바로 대기로 · 작업은 화면에 남고 끌 수 있다 · 업무가 끝난 팀을 정리하면 함께 꺼진다', async () => {
    const e = mk();
    // 가짜 CLI 는 MCP 도구를 부를 수 없으므로 턴이 시작될 때 보고를 대신 부른다
    const runner = { runTurn: (s: TurnSpec, h: TurnHandle) => { (s.toolsImpl as unknown as { report(a: string, b: string): string }).report('done', '끝'); return e.runner.runTurn(s, h); }, closeLive: (id?: string) => e.runner.closeLive(id) };
    const orch = new Orchestrator({ cfg: e.cfg, store: e.store, runner, slots: new HeavySlots(1), notifier: new NullNotifier() });
    const id = orch.createStanding({ name: 'S', project_id: null, template_id: 'tpl-ops', brief: '' }).id;
    orch.message(id, 'FOREVER1', 'user');
    await until(() => e.store.getTeam(id)!.state === 'idle' && e.store.teamView(e.store.getTeam(id)!).background!.length > 0);
    const n = e.store.teamView(e.store.getTeam(id)!).background!;
    expect(await orch.stopBackground(id, 'nope')).toBe(false);
    expect(await orch.stopBackground(id, n[0]!.id)).toBe(true);
    orch.message(id, 'FOREVER1', 'user');
    await until(() => e.store.getTeam(id)!.state === 'idle' && bgCount() > 0);
    const pid = orch.rootPids(id)[0]!;
    await orch.archive(id, 'user');
    await until(() => !alive(pid));
    expect(bgCount()).toBe(0);
  }, 30_000);
});

describe('서버 재시작', () => {
  it('지난 서버가 남긴 세션 프로세스를 정리하고 꺼진 작업을 한 번만 돌려준다 · 다른 프로세스는 그대로', async () => {
    const { store } = testEnv();
    const left = spawn('sh', ['-c', 'sleep 322 & wait'], { stdio: 'ignore' });
    const other = spawn('sleep', ['323'], { stdio: 'ignore' });
    try {
      await until(async () => (await kids(left.pid!)).length === 1);
      const ps = await listProcs(); const start = (p: number) => ps.find((x) => x.pid === p)!.start;
      const t = [{ id: 'b1', description: 'd', command: 'npm run dev', since: new Date().toISOString() }];
      store.setKv('bg:a1', { team: null, pid: left.pid, start: start(left.pid!), tasks: t });
      store.setKv('bg:a2', { team: 't1', pid: other.pid, start: 'pid 재사용(시작 시각 다름)', tasks: t });
      const kid = (await kids(left.pid!))[0]!;
      const r = await sweepBackground(store);
      expect(r.map((x) => [x.agentId, x.teamId, x.tasks.length])).toEqual([['a1', null, 1], ['a2', 't1', 1]]);
      await until(() => !alive(kid));
      expect(alive(other.pid!)).toBe(true);
      expect(await sweepBackground(store)).toEqual([]);
    } finally { left.kill('SIGKILL'); other.kill('SIGKILL'); }
  }, 20_000);
  it('서버 종료 때 도는 작업을 모두 끈다', async () => {
    const e = solo();
    await e.turn('FOREVER');
    const ks = await kids(bgPid(e.agent.id)!);
    expect(await stopAllBg()).toBe(1);
    expect(ks.filter(alive)).toHaveLength(0);
  }, 20_000);
});

describe('id', () => {
  it('같은 순간에 많이 만들어도 겹치지 않는다', () => {
    expect(new Set(Array.from({ length: 5000 }, () => newId('a'))).size).toBe(5000);
  });
});
