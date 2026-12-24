import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { asksLogin, atDone, BrowserHub, type Held } from '../server/mcp/browser.ts';
import { McpRegistry } from '../server/mcp/index.ts';
import { memorySecrets } from '../server/mcp/secrets.ts';
import type { Link } from '../server/mcp/browserLook.ts';
import type { WinInfo } from '../server/mcp/chromeHide.ts';
import { NullNotifier } from '../server/notify/index.ts';
import { HeavySlots } from '../server/po/slots.ts';
import { DEFAULT_BLOCKED, DEFAULT_HEAVY } from '../server/store.ts';
import { Orchestrator, type TurnRunner } from '../server/teams/orchestrator.ts';
import type { TeamTools } from '../server/teams/tools.ts';
import { makeRepo, testEnv } from './helpers.ts';

const FAKE = join(import.meta.dirname, 'fixtures', 'fakePlaywrightMcp.mjs');
const fakeSpawn = ((_c: string, a: string[], o: object) => spawn(process.execPath, [FAKE, ...a.slice(2)], o)) as unknown as typeof spawn;
const MIN = 60_000;
const hubs: BrowserHub[] = [];
afterEach(async () => { await Promise.all(hubs.splice(0).map((h) => h.stopAll())); });

interface Out { tabs: string[]; ids: string[]; ops: string[]; chrome: number; headless: boolean }
function setup(env = testEnv()) {
  const { cfg, store } = env;
  const org = store.listOrgs()[0]!.id;
  const hub = new BrowserHub(store, cfg.home, fakeSpawn, () => true);
  hubs.push(hub);
  hub.setConfig(org, { enabled: true, headless: true });
  const alive = new Set<string>();
  hub.stillAsked = (_o, h) => alive.has(h.id);
  const done: Held[] = [];
  hub.onDone = (_o, h) => { done.push(h); };
  const session = async (holder: string) => {
    const c = new Client({ name: holder, version: '1' });
    await c.connect(new StreamableHTTPClientTransport(new URL(await hub.ensure(org))));
    const call = async (name: string, args: Record<string, unknown>) => { await hub.use(org, holder); const r = await c.callTool({ name, arguments: args }); return JSON.parse((r.content as { text: string }[])[0]!.text) as Out; };
    return { call, nav: (url: string) => call('browser_navigate', { url }), tab: (a: Record<string, unknown>) => call('browser_tabs', a), end: () => c.close() };
  };
  const ask = (holder: string, id: string, target: string, url: string, x: { doneUrl?: string; auto?: boolean } = {}) => { alive.add(id); return hub.askHeld(org, holder, { id, page: { target, url, pages: 1, secret: false }, doneUrl: x.doneUrl, auto: x.auto ?? true }); };
  const shown = () => existsSync(join(hub.dirOf(org), 'shown'));
  const isShown = (id: string) => hub.heldOf(org).find((h) => h.id === id)?.shown === true;
  const until = (f: () => boolean) => vi.waitFor(() => { if (!f()) throw new Error('not yet'); }, { timeout: 8000, interval: 50 });
  const chrome = () => execFileSync('ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8' }).split('\n').filter((l) => l.includes(`--user-data-dir=${hub.dirOf(org)}`) && l.includes('--fake-'));
  return { env, store, org, hub, alive, done, session, ask, shown, isShown, until, chrome };
}

describe('숨긴 창을 사람이 할 일이 있을 때만 띄우기', () => {
  it('보던 탭을 그대로 띄우고(크롬을 다시 켜지 않음) 답하면 다시 숨긴다 · 설정값은 그대로', async () => {
    const e = setup();
    const a = await e.session('t1');
    await a.nav('https://x/');
    const o = await a.tab({ action: 'new', url: 'https://login/' });
    await a.end();
    expect(e.chrome()[0]).toContain('--fake-relay');
    expect(e.shown()).toBe(false);
    e.ask('t1', 'q1', o.ids[1]!, 'https://login/');
    await e.until(() => e.isShown('q1'));
    expect(e.shown()).toBe(true);
    // 입력하는 동안은 승인 카드용 화면도 찍지 않는다
    expect(await e.hub.screenshot(e.org)).toBeNull();
    e.hub.release(e.org, 'q1');
    expect(e.shown()).toBe(false);
    const b = await e.session('t1');
    const r = await b.tab({ action: 'list' });
    expect(r.chrome).toBe(o.chrome);
    expect(r.tabs).toEqual(['https://x/', 'https://login/']);
    // 저절로 띄울 때는 크롬을 앞으로 부르지 않는다
    expect(r.ops).toEqual(['select:T2', 'raise:T2']);
    await b.end();
    expect(e.hub.config(e.org).headless).toBe(true);
  });

  it('질문이 사라지면(팀 종료 등) 숨기고, 글자 추측으로 붙은 것은 단추를 눌러야 뜬다', async () => {
    const e = setup();
    const a = await e.session('t1');
    const o = await a.nav('https://login/'); await a.end();
    e.ask('t1', 'q1', o.ids[0]!, 'https://login/', { auto: false });
    await new Promise((r) => setTimeout(r, 1200));
    expect(e.shown()).toBe(false);
    expect(await e.hub.show(e.org, 'q1', true)).toBe(true);
    expect(e.shown()).toBe(true);
    e.alive.clear();
    await e.hub.watch();
    expect(e.shown()).toBe(false);
    expect(e.hub.heldOf(e.org)).toEqual([]);
    expect(await e.hub.show(e.org, 'q1', true)).toBe(false);
  });

  it('탭을 닫으면 숨기고 「창 열기」로 그 주소를 다시 연다 · 크롬을 꺼도 저절로 다시 켜지 않는다', async () => {
    const e = setup();
    const a = await e.session('t1');
    await a.nav('https://x/');
    const o = await a.tab({ action: 'new', url: 'https://login/' });
    e.ask('t1', 'q1', o.ids[1]!, 'https://login/');
    await e.until(() => e.isShown('q1'));
    await a.tab({ action: 'close', index: 1 }); await a.end();
    await e.hub.watch();
    expect(e.shown()).toBe(false);
    expect(e.hub.heldOf(e.org)).toHaveLength(1);
    expect(await e.hub.show(e.org, 'q1', true)).toBe(true);
    expect(e.shown()).toBe(true);
    process.kill(o.chrome);
    await e.until(() => !e.chrome().length);
    await e.hub.watch();
    expect(e.chrome()).toHaveLength(0);
    expect(e.shown()).toBe(false);
    expect(await e.hub.show(e.org, 'q1', true)).toBe(true);
    expect(e.chrome()).toHaveLength(1);
  });

  it('두 팀이 부탁하면 먼저 온 것이 끝난 뒤 다음 것을 띄운다 · 휴대폰에서 누르면 앞으로 부르지 않고 띄우기만', async () => {
    const e = setup();
    const a = await e.session('t1');
    await a.nav('https://one/');
    const o = await a.tab({ action: 'new', url: 'https://two/' });
    e.ask('t1', 'q1', o.ids[0]!, 'https://one/');
    e.ask('t2', 'q2', o.ids[1]!, 'https://two/');
    await e.until(() => e.isShown('q1'));
    expect(e.isShown('q2')).toBe(false);
    e.hub.release(e.org, 'q1');
    await e.until(() => e.isShown('q2'));
    expect(e.shown()).toBe(true);
    expect(await e.hub.show(e.org, 'q2', false)).toBe(true);
    expect((await a.tab({ action: 'list' })).ops.some((x) => x.startsWith('front'))).toBe(false);
    await a.end();
  });

  it('끝난 주소에 닿으면 저절로 숨기고 알린다 · 비밀번호 칸이 보이면 아직 아니다', async () => {
    const e = setup();
    const a = await e.session('t1');
    const o = await a.nav('https://s.com/login');
    e.ask('t1', 'q1', o.ids[0]!, 'https://s.com/login', { doneUrl: 'https://s.com/home' });
    await e.until(() => e.isShown('q1'));
    await a.nav('https://s.com/home/secret');
    await e.hub.watch(); await e.hub.watch();
    expect(e.done).toHaveLength(0);
    await a.nav('https://s.com/home/main'); await a.end();
    await e.hub.watch();
    expect(e.shown()).toBe(true);
    await e.hub.watch();
    expect(e.done.map((h) => h.id)).toEqual(['q1']);
    expect(e.shown()).toBe(false);
    expect(atDone('https://s.com/homepage', 'https://s.com/home')).toBe(false);
    expect(atDone('https://evil.com/home', 'https://s.com/home')).toBe(false);
  });

  it('오래 답이 없으면 정한 시간 뒤 닫지만 부탁은 남아 다시 열 수 있다', async () => {
    const e = setup();
    const a = await e.session('t1');
    const o = await a.nav('https://login/'); await a.end();
    e.hub.holderState = () => 'waiting';
    e.ask('t1', 'q1', o.ids[0]!, 'https://login/');
    await e.until(() => e.isShown('q1'));
    await e.hub.tick(Date.now() + 700 * MIN);
    expect(e.shown()).toBe(true);
    await e.hub.tick(Date.now() + 721 * MIN);
    expect(e.shown()).toBe(false);
    expect(e.chrome()).toHaveLength(0);
    expect(await e.hub.show(e.org, 'q1', true)).toBe(true);
    expect(e.chrome()).toHaveLength(1);
  });

  it('서버를 다시 켜면 저절로 띄우지 않고 「창 열기」로 그 주소를 연다', async () => {
    const e = setup();
    const a = await e.session('t1');
    const o = await a.nav('https://login/'); await a.end();
    e.ask('t1', 'q1', o.ids[0]!, 'https://login/');
    await e.until(() => e.isShown('q1'));
    await e.hub.stopAll();
    const n = setup(e.env);
    n.alive.add('q1');
    await n.hub.begin();
    expect(n.hub.heldOf(n.org)).toMatchObject([{ id: 'q1', target: null, shown: false }]);
    expect(n.shown()).toBe(false);
    expect(n.chrome()).toHaveLength(0);
    expect(await n.hub.show(n.org, 'q1', false)).toBe(true);
    const b = await n.session('t1');
    expect((await b.tab({ action: 'list' })).tabs).toContain('https://login/');
    await b.end();
  });

  it('「맥에서 열어 로그인」은 보이게 열고, 다 했다고 하거나 탭을 닫으면 다시 숨긴다', async () => {
    const e = setup();
    await e.hub.open(e.org, 'https://login/');
    expect(e.shown()).toBe(true);
    expect(e.hub.releaseBy(e.org, 'user')).toBe(true);
    expect(e.shown()).toBe(false);
  });

  it('사람이 쓰는 탭만 막고 다른 탭에서 하는 일은 그대로 된다', async () => {
    const e = setup();
    const reg = new McpRegistry(e.store, memorySecrets(), 'http://127.0.0.1/cb');
    reg.browser = e.hub;
    const a = await e.session('t1');
    const o = await a.nav('https://login/'); await a.end();
    e.ask('t1', 'q1', o.ids[0]!, 'https://login/');
    await e.until(() => e.isShown('q1'));
    // 새 세션(t2)의 연결을 프록시 대신 직접 만든다
    const url = await e.hub.ensure(e.org);
    const tr = new StreamableHTTPClientTransport(new URL(url));
    const c = new Client({ name: 't2', version: '1' });
    await c.connect(tr);
    const link: Link = { id: 'l', orgId: e.org, sid: tr.sessionId!, version: null, streams: new Set(), served: new Map() };
    const allow = { items: new Set<string>(), conns: new Set<string>() };
    const block = (name: string, input: unknown) => (reg as unknown as { humanTab(o: string, n: string, i: unknown, l: Link, s: object): Promise<string | null> }).humanTab(e.org, name, input, link, allow);
    expect(await block('browser_snapshot', {})).toBeTruthy();
    expect(await block('browser_take_screenshot', {})).toBeTruthy();
    expect(await block('browser_close', {})).toBeTruthy();
    expect(await block('browser_tabs', { action: 'close', index: 0 })).toBeTruthy();
    expect(await block('browser_tabs', { action: 'new' })).toBeNull();
    await c.callTool({ name: 'browser_tabs', arguments: { action: 'new', url: 'https://other/' } });
    expect(await block('browser_click', { target: 'e1' })).toBeNull();
    await c.callTool({ name: 'browser_tabs', arguments: { action: 'select', index: 0 } });
    expect(await block('browser_click', { target: 'e1' })).toBeTruthy();
    e.hub.release(e.org, 'q1');
    expect(await block('browser_click', { target: 'e1' })).toBeNull();
    await c.close();
  });

  it('글자 추측은 로그인 부탁에만 걸린다', () => {
    expect(asksLogin('맥에서 로그인해 주세요')).toBe(true);
    expect(asksLogin('A안과 B안 중 무엇으로 할까요?')).toBe(false);
  });
});

describe('팀 질문과 창', () => {
  const run = async (ask: (t: TeamTools) => unknown, page: WinInfo | null = { target: 'T1', url: 'https://s.com/login', pages: 1, secret: true }) => {
    const { cfg, store } = testEnv();
    const project = store.insertProject({ name: 'demo', path: makeRepo(), base_ref: 'main', deps_strategy: 'none', heavy_patterns: DEFAULT_HEAVY, blocked_patterns: DEFAULT_BLOCKED, memory_paths: [], default_template_id: 'tpl-dev' });
    const prompts: string[] = [];
    let said: unknown;
    const runner: TurnRunner = { async runTurn(spec) { prompts.push(spec.prompt); if (prompts.length === 1) said = await ask(spec.toolsImpl as TeamTools); else (spec.toolsImpl as TeamTools).report('done', '끝났습니다'); return { ok: true, subtype: 'success', text: '', costUsd: 0, sessionId: 's', interrupted: false, error: null, contextTokens: 10 }; } };
    const held: { id: string; auto: boolean }[] = [];
    const released: string[] = [];
    const browser = { askHeld: (_o: string, _h: string, a: { id: string; auto: boolean }) => { held.push(a); }, release: (_o: string, id: string) => { released.push(id); } };
    const reg = { browser, browserHere: async () => page, forSession: async () => null };
    const notifier = new NullNotifier();
    const orch = new Orchestrator({ cfg, store, runner, slots: new HeavySlots(2), notifier, mcp: { reg, approvals: {} } as never });
    const p = store.insertProposal({ project_id: project.id, title: 't', instruction: 'x', brief: 'x', template_id: 'tpl-dev', roles: store.getTemplate('tpl-dev')!.roles, priority: 'normal', budget_usd: null, note: '' });
    const team = orch.createFromProposal(p.id);
    await orch.start(team.id); await orch.idle();
    return { store, orch, team, prompts, held, released, notifier, said: () => String(said), q: () => JSON.parse(store.getTeam(team.id)!.question ?? 'null') };
  };

  it('browser: true 면 띄우고, 답하면 숨기고 이어서 한다', async () => {
    const e = await run((t) => t.askHuman('관리자에 로그인해 주세요', [], { doneUrl: 'https://s.com/home' }));
    expect(e.held).toMatchObject([{ id: e.q().browser.id, auto: true, doneUrl: 'https://s.com/home' }]);
    expect(e.q().options).toEqual(['다 했어요']);
    expect(e.notifier.sent.some((n) => n.title.includes('맥에서 직접 할 일'))).toBe(true);
    const id = e.q().browser.id;
    e.orch.answer(e.team.id, '다 했어요'); await e.orch.idle();
    expect(e.released).toContain(id);
    expect(e.prompts[1]).toContain('https://s.com/login');
  });

  it('끝난 주소에 닿으면 답 없이도 이어서 한다', async () => {
    const e = await run((t) => t.askHuman('로그인해 주세요', [], { doneUrl: 'https://s.com/home' }));
    e.orch.browserDone(e.team.id, 'https://s.com/home?token=abc'); await e.orch.idle();
    expect(e.prompts[1]).toContain('자동 확인');
    expect(JSON.stringify(e.store.db.prepare('SELECT body FROM messages WHERE team_id = ?').all(e.team.id))).not.toContain('token=abc');
  });

  it('결정 질문에는 띄우지 않는다 · 로그인 부탁처럼 보이면 단추만 · 띄울 페이지가 없으면 거절', async () => {
    const a = await run((t) => t.askHuman('A안과 B안 중 무엇으로 할까요?', ['A', 'B']));
    expect(a.held).toEqual([]);
    expect(a.q().browser).toBeUndefined();
    const b = await run((t) => t.askHuman('맥에서 로그인해 주세요', []));
    expect(b.held).toMatchObject([{ auto: false }]);
    const c = await run((t) => t.askHuman('로그인해 주세요', [], {}), null);
    expect(c.said()).toContain('거절');
    expect(c.held).toEqual([]);
  });
});
