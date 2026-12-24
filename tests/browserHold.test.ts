import { execFileSync, spawn } from 'node:child_process';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { BrowserHub, type HolderState } from '../server/mcp/browser.ts';
import { testEnv } from './helpers.ts';

const FAKE = join(import.meta.dirname, 'fixtures', 'fakePlaywrightMcp.mjs');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MIN = 60_000;
const hubs: BrowserHub[] = [];
const fakeSpawn = (env: Record<string, string> = {}) => ((_c: string, a: string[], o: object) => spawn(process.execPath, [FAKE, ...a.slice(2)], { ...o, env: { ...process.env, ...env } })) as unknown as typeof spawn;

function setup(env?: Record<string, string>) {
  const { cfg, store } = testEnv();
  const org = store.listOrgs()[0]!.id;
  const hub = new BrowserHub(store, cfg.home, fakeSpawn(env), () => false);
  hubs.push(hub);
  hub.setConfig(org, { enabled: true });
  const states = new Map<string, HolderState>();
  hub.holderState = (_o, h) => states.get(h) ?? 'none';
  const procs = (o = org) => execFileSync('ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8' }).split('\n').filter((l) => l.includes(hub.dirOf(o)));
  const chrome = (o = org) => procs(o).filter((l) => l.includes('--user-data-dir='));
  /** 팀·총괄의 한 턴: 연결 → 도구 → (끊기) */
  const session = async (holder: string, o = org) => {
    const url = await hub.ensure(o);
    const c = new Client({ name: holder, version: '1' });
    await c.connect(new StreamableHTTPClientTransport(new URL(url)));
    return { nav: async (u: string, hold = true) => { if (hold) await hub.use(o, holder); const r = await c.callTool({ name: 'browser_navigate', arguments: { url: u } }); return JSON.parse((r.content as { text: string }[])[0]!.text) as { tabs: string[]; chrome: number; headless: boolean }; }, end: () => c.close() };
  };
  return { store, org, hub, states, procs, chrome, session };
}
afterEach(async () => { await Promise.all(hubs.splice(0).map((h) => h.stopAll())); });

describe('전용 브라우저 창 수명', () => {
  it('엔진 연결이 없으면 턴이 끝난 뒤 창이 닫힌다(고치기 전 증상) · 있으면 남고 다음 턴이 같은 창을 쓴다', async () => {
    const e = setup();
    const a = await e.session('t1');
    await a.nav('https://login/', false);
    expect(e.chrome()).toHaveLength(1);
    await a.end(); await sleep(1000);
    expect(e.chrome()).toHaveLength(0);

    const b = await e.session('t1');
    const first = await b.nav('https://login/');
    await b.end(); await sleep(1000);
    expect(e.chrome()).toHaveLength(1);
    const c = await e.session('po');
    expect((await c.nav('https://next/')).chrome).toBe(first.chrome);
    await c.end(); await sleep(1000);
    expect(e.chrome()).toHaveLength(1);
  });

  it('「맥에서 열어 로그인」: 새 탭으로 열고 창이 남는다 · 창 숨기기여도 보이는 창 · 닫힌 뒤엔 다시 숨김', async () => {
    const e = setup();
    e.hub.setConfig(e.org, { headless: true });
    const a = await e.session('t1');
    expect((await a.nav('https://x/')).headless).toBe(true);
    await a.end();
    const port = e.hub.status(e.org).url;
    await e.hub.open(e.org, 'https://login/');
    await sleep(1000);
    expect(e.chrome()).toHaveLength(1);
    expect(e.chrome()[0]).toContain('--fake-shown');
    expect(e.hub.status(e.org).url).toBe(port);
    await e.hub.tick(Date.now() + 61 * MIN);
    expect(e.chrome()).toHaveLength(1);
    const b = await e.session('t1');
    expect((await b.nav('https://x/')).tabs).toContain('https://login/');
    await b.end();
    await e.hub.tick(Date.now() + 61 * MIN);
    expect(e.procs()).toHaveLength(0);
    const c = await e.session('t1');
    expect((await c.nav('https://x/')).headless).toBe(true);
    await c.end();
  });

  it('방치된 창은 정한 시간 뒤 닫고, 답을 기다리면 오래 남기고, 답을 받자마자 닫지 않는다', async () => {
    const e = setup();
    const a = await e.session('t1');
    await a.nav('https://login/'); await a.end();
    const t = Date.now();
    e.states.set('t1', 'waiting');
    await e.hub.tick(t + 300 * MIN);
    expect(e.chrome()).toHaveLength(1);
    e.states.set('t1', 'busy');
    await e.hub.tick(t + 301 * MIN);
    e.states.set('t1', 'none');
    await e.hub.tick(t + 340 * MIN);
    expect(e.chrome()).toHaveLength(1);
    await e.hub.tick(t + 362 * MIN);
    expect(e.chrome()).toHaveLength(0);
    // 서버는 남아 있고 다음에 쓰면 다시 열린다
    expect(e.hub.status(e.org).running).toBe(true);
    const b = await e.session('t1');
    await b.nav('https://x/'); await b.end();
    expect(e.chrome()).toHaveLength(1);
    // 기다림에도 끝이 있다(기본 12시간) · 0 이면 닫지 않는다
    e.states.set('t1', 'waiting');
    e.hub.setConfig(e.org, { idleMin: 0 });
    await e.hub.tick(Date.now() + 5000 * MIN);
    expect(e.chrome()).toHaveLength(1);
    e.hub.setConfig(e.org, { idleMin: 60 });
    await e.hub.tick(Date.now() + 721 * MIN);
    expect(e.chrome()).toHaveLength(0);
  });

  it('총괄이 로그인을 부탁하고 답을 마치면 오래, 아니면 보통 시간만 남긴다', async () => {
    const e = setup();
    const a = await e.session('po');
    await a.nav('https://login/'); await a.end();
    e.hub.replied(e.org, 'po', '창을 열어 두었습니다. 직접 로그인해 주세요.');
    e.hub.replied(e.org, 'po', '-');
    await e.hub.tick(Date.now() + 300 * MIN);
    expect(e.chrome()).toHaveLength(1);
    const b = await e.session('po');
    await b.nav('https://x/'); await b.end();
    e.hub.replied(e.org, 'po', '확인했습니다.');
    await e.hub.tick(Date.now() + 61 * MIN);
    expect(e.chrome()).toHaveLength(0);
  });

  it('사용자가 창을 닫으면 다시 열지 않고, 다음에 쓸 때 열린다', async () => {
    const e = setup();
    const a = await e.session('t1');
    const { chrome } = await a.nav('https://x/'); await a.end();
    process.kill(chrome); await sleep(500);
    await e.hub.tick(); await sleep(500);
    expect(e.chrome()).toHaveLength(0);
    const b = await e.session('t1');
    expect((await b.nav('https://x/')).chrome).not.toBe(chrome);
    await b.end(); await sleep(1000);
    expect(e.chrome()).toHaveLength(1);
  });

  it('여러 세션이 번갈아 써도 한 창 · 기다리는 쪽이 있으면 다른 쪽에 알린다 · 조직끼리는 다른 프로필', async () => {
    const e = setup();
    const ob = e.store.insertOrg({ name: 'B' }).id;
    e.hub.setConfig(ob, { enabled: true });
    const a = await e.session('t1');
    const { chrome } = await a.nav('https://login/'); await a.end();
    e.states.set('t1', 'waiting');
    expect(e.hub.waitingOther(e.org, 't2')).toBe(true);
    expect(e.hub.waitingOther(e.org, 't1')).toBe(false);
    for (const h of ['t2', 'po', 't2']) { const s = await e.session(h); expect((await s.nav('https://y/')).chrome).toBe(chrome); await s.end(); await sleep(500); }
    // t2 가 끝난 지 오래여도 t1 이 기다리면 남는다
    await e.hub.tick(Date.now() + 300 * MIN);
    expect(e.chrome()).toHaveLength(1);
    const b = await e.session('t9', ob);
    expect((await b.nav('https://z/')).chrome).not.toBe(chrome);
    await b.end();
    expect(e.chrome(ob)[0]).not.toContain(e.hub.dirOf(e.org));
    await e.hub.stop(ob);
    expect(e.chrome()).toHaveLength(1);
  });

  it('멈추기·설정 바꾸기·비정상 종료 뒤에 남는 프로세스가 없다 · 닫는 시간만 바꾸면 창은 그대로', async () => {
    const e = setup({ FAKE_LEAK: '1' });
    const a = await e.session('t1');
    await a.nav('https://x/'); await a.end();
    e.hub.setConfig(e.org, { idleMin: 30, po: false });
    await sleep(300);
    expect(e.chrome()).toHaveLength(1);
    e.hub.setConfig(e.org, { blocked: ['bank.com'] });
    await e.hub.ensure(e.org);
    expect(e.chrome()).toHaveLength(0);
    const b = await e.session('t1');
    await b.nav('https://x/'); await b.end();
    // Hivelane 이 강제 종료된 뒤 새로 켜진 것처럼: 새 허브가 지난 것을 치운다
    const next = new BrowserHub(e.store, join(e.hub.dirOf(e.org), '..', '..'), fakeSpawn());
    hubs.push(next);
    expect(e.procs().length).toBeGreaterThan(0);
    await next.begin();
    expect(e.procs()).toHaveLength(0);
  });
});
