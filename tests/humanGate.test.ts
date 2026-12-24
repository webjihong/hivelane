import { execFile } from 'node:child_process';
import type { Server } from 'node:http';
import { serve } from '@hono/node-server';
import { describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { loadConfig } from '../server/config.ts';
import { createApp } from '../server/http/app.ts';
import { HUMAN_READS, needsHuman, OPEN_WRITES } from '../server/http/guard.ts';
import { attachTerminalWs } from '../server/http/termws.ts';
import { NullNotifier } from '../server/notify/index.ts';
import { DOC_TYPES } from '../server/uploads.ts';
import { DEFAULT_ORG } from '../server/store.ts';
import { testEnv } from './helpers.ts';

const OWNER = 'me@example.com';
type Human = () => Promise<string | null>;
/** 처리 코드에 닿으면 표시가 남는 가짜 부품: 관문이 막으면 reached 가 비어 있다 */
function world(human?: Human) {
  const { cfg, store } = testEnv();
  store.saveSettings({ ownerLogin: OWNER } as never);
  const reached: string[] = [];
  const trap = (name: string): never => new Proxy(function () { /* 부품 */ }, { get: (_t, k) => { if (k === 'then' || typeof k === 'symbol') return undefined; reached.push(`${name}.${k}`); return trap(name); }, apply: () => trap(name) }) as never;
  const app = createApp({ cfg, store, orch: trap('orch'), engine: trap('engine'), po: trap('po'), search: trap('search'), notifier: new NullNotifier(), mcp: { reg: trap('reg'), approvals: trap('approvals'), browser: trap('browser') } as never, termRun: trap('termRun'), terminals: trap('terminals'), backups: trap('backups'), accounts: trap('accounts'), ...(human ? { human: human as never, session: human as never } : {}) });
  const req = async (method: string, path: string, body: unknown = {}, remote = false) => app.request(path, {
    method, ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
    headers: { host: remote ? 'mac.tail1234.ts.net' : `127.0.0.1:${cfg.port}`, 'content-type': 'application/json', 'x-hivelane': '1', ...(remote ? { 'tailscale-user-login': OWNER } : {}) },
  }, { incoming: { socket: { localPort: remote ? cfg.remotePort : cfg.port }, headers: {} } });
  return { cfg, store, app, req, reached };
}
const no: Human = async () => '화면이 아닌 프로그램에서 온 요청';
const yes: Human = async () => null;
const API = /^[/](api|mcp-proxy)[/]/;
const routes = (app: { routes: { method: string; path: string }[] }) => app.routes.filter((r) => API.test(r.path) && !r.path.includes('*')).map((r) => ({ method: r.method === 'ALL' ? 'ALL' : r.method, path: r.path }));

describe('공통 관문', () => {
  it('변경 API 전부: 사람 화면이 아니면 로컬·원격 모두 처리 코드에 닿기 전에 거절', async () => {
    const w = world(no);
    const HANDLED = new Set(['/mcp-proxy/:id', ...HUMAN_READS]);
    const all = [...new Map(routes(w.app).filter((r) => r.method !== 'GET' && !(r.method === 'ALL' && HUMAN_READS.includes(r.path))).map((r) => [`${r.method} ${r.path}`, { ...r, method: r.method === 'ALL' ? 'POST' : r.method }])).values()];
    expect(all.length).toBeGreaterThan(120);
    expect(HANDLED.size).toBe(4);
    const before = JSON.stringify(w.store.getSettings());
    const open = new Set<string>();
    for (const r of all) for (const remote of [false, true]) {
      w.reached.length = 0;
      const path = r.path.replace(':id/super', `${DEFAULT_ORG}/super`).replace(/:\w+/g, 'x');
      const res = await w.req(r.method, path, r.path.endsWith('/super') ? { on: true, confirm: true } : {}, remote);
      if (!needsHuman(r.method, path)) open.add(`${r.method} ${r.path}`);
      expect(res.status, `${r.method} ${path}`).toBe(403);
      expect(w.reached.filter((x) => x !== 'reg.proxyOk'), path).toEqual([]);
    }
    // 예외가 몰래 늘지 않게
    expect([...open].sort()).toEqual(['POST /mcp-proxy/:id', 'PUT /api/orgs/:id/super']);
    expect(OPEN_WRITES.every((o) => o.why.length > 10)).toBe(true);
    expect(JSON.stringify(w.store.getSettings())).toBe(before);
  });

  it('새 API 는 아무것도 적지 않아도 막힌다(주소가 /api 가 아니어도)', async () => {
    const w = world(no);
    let ran = 0;
    const M = ['POST', 'PUT', 'PATCH', 'DELETE'];
    for (const p of ['/api/brand-new', '/elsewhere']) w.app.on(M, p, (c) => { ran++; return c.json({}); });
    for (const p of ['/api/brand-new', '/elsewhere']) for (const m of M) expect((await w.req(m, p)).status, `${m} ${p}`).toBe(403);
    expect(ran).toBe(0);
    expect(needsHuman('REPORT', '/api/x')).toBe(true);
  });

  it('확인할 수 없으면 거절 · 거절 글에 해결 방법', async () => {
    const w = world();
    const r = await w.req('PUT', '/api/settings', { autoApprove: true });
    expect(r.status).toBe(403);
    const j = await r.json() as { error: string; code: string };
    expect(j.code).toBe('not_human');
    expect(j.error).toMatch(/Hivelane (앱|app)/);
  });

  it('사람 화면이면 그대로 된다', async () => {
    const w = world(yes);
    expect((await w.req('PUT', '/api/settings', { autoApprove: true })).status).toBe(200);
    expect(w.store.getSettings().autoApprove).toBe(true);
    expect((await w.req('PATCH', `/api/orgs/${DEFAULT_ORG}`, { po_brief: '새 글' })).status).toBe(200);
    await w.req('POST', '/api/chat', { text: '안녕' });
    expect(w.reached).toContain('po.say');
  });

  it('비밀값이 지나는 읽기는 사람 화면에만 · 꾸민 신원으로 주인 안내·알림 주소를 바꾸지 못한다', async () => {
    const w = world(no);
    for (const p of HUMAN_READS) expect((await w.req('GET', p.replace(':id', 'x'))).status, p).toBe(403);
    expect(w.reached).toEqual([]);
    await w.req('GET', '/api/health', {}, true);
    expect(w.store.getKv('last_remote_login', null)).toBeNull();
    expect(w.store.getKv('public_url', null)).toBeNull();
    const h = world(yes);
    await h.req('GET', '/api/health', {}, true);
    expect(h.store.getKv('public_url', null)).toBe('https://mac.tail1234.ts.net');
  });

  it('첨부는 화면과 같은 주소에서 스크립트로 실행되지 않는 형식으로만 내려준다', () => {
    for (const t of Object.values(DOC_TYPES)) expect(t).not.toMatch(/html|xml(?!formats)|javascript|svg/);
  });

  it('읽기 API 개수: 새로 만들면 비밀값이 나가는지·상태를 바꾸는지 보고(guard.ts HUMAN_READS) 숫자를 고친다', () => {
    expect(new Set(routes(world(yes).app).filter((r) => r.method === 'GET').map((r) => r.path)).size).toMatchInlineSnapshot(`51`);
  });

  it('시험 서버 예외는 데이터 폴더와 포트가 모두 기본값이 아닐 때만', () => {
    const c = (e: object) => loadConfig({ HIVELANE_TEST_SERVER: '1', ...e } as NodeJS.ProcessEnv).testServer;
    expect(c({ HIVELANE_HOME: '/tmp/x', HIVELANE_PORT: '14399' })).toBe(true);
    expect(c({})).toBe(false);
    expect(c({ HIVELANE_HOME: '/tmp/x' })).toBe(false);
    expect(c({ HIVELANE_HOME: `${process.env.HOME}/.hivelane/`, HIVELANE_PORT: '14399' })).toBe(false);
    expect(c({ HIVELANE_TEST_SERVER: undefined, HIVELANE_HOME: '/tmp/x', HIVELANE_PORT: '14399' })).toBe(false);
  });
});

const listen = (f: { fetch: unknown }) => new Promise<{ s: Server; port: number }>((r) => { const s = serve({ fetch: f.fetch as never, hostname: '127.0.0.1', port: 0 }, (i) => r({ s: s as Server, port: i.port })); });

describe('진짜 연결로', () => {
  it('프로그램의 변경 요청과 외부 연결 통로는 거절, 읽기는 된다 · 서버가 직접 띄운 세션의 통로는 된다', async () => {
    const w = world();
    const box = { fetch: w.app.fetch };
    const { s, port } = await listen({ fetch: (...a: Parameters<typeof w.app.fetch>) => box.fetch(...a) });
    Object.assign(w.cfg, { port, remotePort: port + 1 });
    box.fetch = createApp({ cfg: w.cfg, store: w.store, orch: {} as never, engine: {} as never, po: {} as never, search: {} as never, notifier: new NullNotifier(), mcp: { reg: { proxyOk: () => true, upstream: async () => null }, approvals: {} } as never }).fetch;
    const base = `http://127.0.0.1:${port}`;
    const code = (...a: string[]) => ['-s', '-m', '20', '-o', '/dev/null', '-w', '%{http_code}', '-H', 'content-type: application/json', '-H', 'x-hivelane: 1', ...a];
    const direct = (a: string[]) => new Promise<string>((r) => execFile('curl', a, (_e, o) => r(o)));
    const inSession = (a: string[]) => new Promise<string>((r) => execFile('/bin/sh', ['-c', 'curl "$@"; true', 'sh', ...a], (_e, o) => r(o)));
    expect(await inSession(code('-X', 'PUT', '-d', '{"autoApprove":true}', `${base}/api/settings`))).toBe('403');
    expect(await inSession(code(`${base}/api/health`))).toBe('200');
    expect(await inSession(code('-X', 'POST', '-d', '{}', `${base}/mcp-proxy/x`))).toBe('403');
    expect(await direct(code('-X', 'POST', '-d', '{}', `${base}/mcp-proxy/x`))).toBe('401'); // 통과해서 연결 쪽 답(없는 연결)
    s.close();
  }, 60_000);

  it('터미널 WebSocket: 사람 화면이 아니면 이유를 알리고 닫는다', async () => {
    const w = world();
    const { s, port } = await listen(w.app);
    const got: string[] = [];
    const terminals = { attach: () => { got.push('attach'); return () => {}; }, write: (_: string, d: string) => got.push(d), resize: () => {} } as never;
    const go = (human?: Human) => new Promise<{ code: number; text: string }>((r) => {
      const off = attachTerminalWs([s], { store: w.store, terminals, port, remotePort: port + 1, ...(human ? { human: human as never } : {}) });
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/terminals/ws?id=t`, { origin: `http://127.0.0.1:${port}` });
      let text = '';
      ws.on('open', () => { ws.send(JSON.stringify({ t: 'i', d: 'x' })); if (human) setTimeout(() => ws.close(), 200); });
      ws.on('message', (m) => { text += String(m); });
      ws.on('close', (c) => { off(); r({ code: c, text }); });
    });
    const denied = await go();
    expect(denied.code).toBe(4403);
    expect(denied.text).toContain('"t":"e"');
    expect(got).toEqual([]);
    await go(yes);
    expect(got).toEqual(['attach', 'x']);
    s.close();
  }, 60_000);
});
