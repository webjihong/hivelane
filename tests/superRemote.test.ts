import { execFile, spawnSync } from 'node:child_process';
import { serve } from '@hono/node-server';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/http/app.ts';
import { peerPid, whyNotAway, whyNotHuman, type Proc } from '../server/http/human.ts';
import { memorySecrets } from '../server/mcp/secrets.ts';
import { NullNotifier } from '../server/notify/index.ts';
import { Engine } from '../server/po/engine.ts';
import { PoHub } from '../server/po/hub.ts';
import { HeavySlots } from '../server/po/slots.ts';
import { Search } from '../server/search/index.ts';
import { DEFAULT_ORG } from '../server/store.ts';
import { Orchestrator, type TurnRunner } from '../server/teams/orchestrator.ts';
import { permitLogs } from '../server/teams/permits.ts';
import { dropSuperSeal, expireSupers, initSuperSeal, setSuper, superOf, superView } from '../server/teams/superPerm.ts';
import { testEnv } from './helpers.ts';

const OWNER = 'me@example.com';
afterEach(() => dropSuperSeal());

function world(human?: (req: unknown, remote: boolean) => Promise<string | null>) {
  const { cfg, store } = testEnv();
  const runner: TurnRunner = { runTurn: async () => ({ ok: true, subtype: 'success', text: '-', costUsd: 0, sessionId: 's', interrupted: false, error: null, contextTokens: 0 }) };
  const notifier = new NullNotifier();
  const orch = new Orchestrator({ cfg, store, runner, slots: new HeavySlots(1), notifier });
  const engine = new Engine({ store, orch, slots: new HeavySlots(1), sampler: { cpu: () => 10, mem: async () => 30, procs: async () => [] } });
  const po = new PoHub({ cfg, store, runner, orch, search: new Search(store), notifier });
  store.saveSettings({ ownerLogin: OWNER } as never);
  const app = createApp({ cfg, store, orch, engine, po, search: new Search(store), notifier, ...(human ? { human: human as never } : {}) });
  const put = (body: object, o: { remote?: boolean; login?: string | null } = {}) => app.request(`/api/orgs/${DEFAULT_ORG}/super`, {
    method: 'PUT', body: JSON.stringify(body),
    headers: { host: o.remote ? 'mac.tail1234.ts.net' : `127.0.0.1:${cfg.port}`, 'content-type': 'application/json', 'x-hivelane': '1', 'user-agent': o.remote ? 'Mozilla/5.0 (iPhone)' : 'Macintosh', ...(o.remote && o.login !== null ? { 'tailscale-user-login': o.login ?? OWNER } : {}) },
  }, { incoming: { socket: { localPort: o.remote ? cfg.remotePort : cfg.port, remoteAddress: '127.0.0.1' } } });
  return { cfg, store, notifier, app, put };
}
const ok = async () => null;
const R = { remote: true };

describe('슈퍼 권한 원격 켜기', () => {
  it('주인만: 1시간(기본)·오늘·7일·계속 · 다른 계정·신원 없는 기기는 거절', async () => {
    const w = world(ok);
    expect((await w.put({ on: true, confirm: true }, { remote: true, login: 'other@example.com' })).status).toBe(403);
    expect((await w.put({ on: true, confirm: true }, { remote: true, login: null })).status).toBe(403);
    expect(superOf(w.store, DEFAULT_ORG)).toBeNull();
    expect((await w.put({ on: true, confirm: true }, R)).status).toBe(200);
    const left = Date.parse(superOf(w.store, DEFAULT_ORG)!.until!) - Date.now();
    expect(left).toBeGreaterThan(59 * 60_000); expect(left).toBeLessThanOrEqual(3600_000);
    for (const d of ['today', '7d']) { expect((await w.put({ on: true, duration: d, confirm: true }, R)).status).toBe(200); expect(superOf(w.store, DEFAULT_ORG)!.until).not.toBeNull(); }
    expect((await w.put({ on: true, duration: 'forever', confirm: true }, R)).status).toBe(200);
    expect(superOf(w.store, DEFAULT_ORG)!.until).toBeNull();
    // 계속 → 기간으로 줄이기
    expect((await w.put({ on: true, duration: '1h', confirm: true }, R)).status).toBe(200);
    expect(superOf(w.store, DEFAULT_ORG)!.until).not.toBeNull();
  });

  it('두 단계: 확인 없이는 409 · 끄기는 확인도 사람 확인도 없이 바로', async () => {
    const w = world(ok);
    expect((await w.put({ on: true, duration: '1h' }, R)).status).toBe(409);
    expect(superOf(w.store, DEFAULT_ORG)).toBeNull();
    const n = world(async () => 'x');
    setSuper(n.store, DEFAULT_ORG, { on: true, duration: '7d', by: '사용자' });
    expect((await n.put({ on: false }, R)).status).toBe(200);
    expect(superOf(n.store, DEFAULT_ORG)).toBeNull();
  });

  it('안전 하위 옵션은 원격에서 못 바꾸고, 맥에서 꺼 둔 값은 확인 화면 정보에 나오고 그대로 이어진다', async () => {
    const w = world(ok);
    for (const x of [{ safeSecrets: false }, { safeDestructive: false }, { autoProdTerminal: true }, { warnSoon: false }]) expect((await w.put({ on: true, confirm: true, ...x }, R)).status).toBe(403);
    expect(superOf(w.store, DEFAULT_ORG)).toBeNull();
    expect((await w.put({ on: true, duration: '1h', safeSecrets: false })).status).toBe(200);
    await w.put({ on: false });
    const plan = await (await w.app.request(`/api/orgs/${DEFAULT_ORG}/super`)).json() as { safeSecrets: boolean; safeDestructive: boolean; until: Record<string, string | null> };
    expect(plan).toMatchObject({ safeSecrets: false, safeDestructive: true });
    expect(Object.keys(plan.until)).toEqual(['1h', 'today', '7d', 'forever']);
    await w.put({ on: true, confirm: true }, R);
    expect(superOf(w.store, DEFAULT_ORG)!.safeSecrets).toBe(false);
  });

  it('켜지거나 기간이 바뀌면 바로 알림(누른 기기 빼고) · 기록에 접속·조직·기간 · 끄기와 옵션만 바꾸면 알리지 않는다', async () => {
    const w = world(ok);
    await w.put({ on: true, duration: '1h', confirm: true, endpoint: 'https://push/mine' }, R);
    await w.put({ on: true, duration: '7d', confirm: true }, R);
    await w.put({ on: true, warnSoon: false });
    await w.put({ on: false });
    expect(w.notifier.sent).toHaveLength(2);
    expect(w.notifier.sent[0]).toMatchObject({ now: true, except: 'https://push/mine', url: `/?org=${DEFAULT_ORG}#super-${DEFAULT_ORG}` });
    const l = permitLogs(w.store, DEFAULT_ORG).filter((x) => x.kind === 'super_on');
    expect(l.at(-1)!.subject).toMatch(/원격 iPhone/);
    expect(l.at(-1)!.subject).toContain(OWNER);
    expect(l.at(-1)!.subject).toContain(w.store.getOrg(DEFAULT_ORG)!.name);
    expect(l.at(-2)!.subject).toContain('기간 바꿈');
  });

  it('만료되면 꺼지고, 임박은 한 번만 — 기간을 늘리면 다시 알린다', async () => {
    const w = world(ok);
    await w.put({ on: true, duration: '1h', confirm: true }, R);
    const at = Date.now() + 50 * 60_000;
    expect(expireSupers(w.store, at).map((x) => x.kind)).toEqual(['soon']);
    expect(expireSupers(w.store, at)).toEqual([]);
    await w.put({ on: true, duration: '7d', confirm: true }, R);
    expect(expireSupers(w.store, at)).toEqual([]);
    expect(expireSupers(w.store, Date.now() + 8 * 86400_000).map((x) => x.kind)).toEqual(['expired']);
    expect(superOf(w.store, DEFAULT_ORG)).toBeNull();
  });
});

describe('세션이 스스로 켤 수 없다', () => {
  it('사람 화면이 아니면 로컬·원격 모두 거절하고 기록한다 · 확인할 수 없어도 거절', async () => {
    const w = world(async () => '화면이 아닌 프로그램에서 온 요청');
    expect((await w.put({ on: true, duration: '1h' })).status).toBe(403);
    expect((await w.put({ on: true, duration: '1h', confirm: true }, R)).status).toBe(403);
    expect(permitLogs(w.store, DEFAULT_ORG).filter((l) => l.kind === 'super_denied' && l.decision === 'deny')).toHaveLength(2);
    const d = world();
    expect((await d.put({ on: true, duration: '1h' })).status).toBe(403);
    expect(superOf(d.store, DEFAULT_ORG)).toBeNull();
  });

  it('진짜 연결로: 서버의 자식 curl 도, 떼어 놓은 curl 도, 원격 포트에 신원을 꾸민 curl 도 403', async () => {
    const w = world();
    const up = (port: number) => new Promise<{ port: number; close: () => void }>((r) => { const s = serve({ fetch: w.app.fetch, hostname: '127.0.0.1', port }, (i) => r({ port: i.port, close: () => s.close() })); });
    const a = await up(0); const b = await up(0);
    // 접속 확인이 이 포트들을 로컬·원격으로 보게 앱을 다시 만든다
    a.close(); b.close();
    Object.assign(w.cfg, { port: a.port, remotePort: b.port });
    const { cfg, store } = w;
    const app = createApp({ ...(w as never as object), cfg, store, orch: {} as never, engine: {} as never, po: {} as never, search: {} as never, notifier: w.notifier });
    w.app.fetch = app.fetch;
    const l = await up(a.port); const r = await up(b.port);
    const args = (port: number, ...h: string[]) => ['-s', '-m', '20', '-X', 'PUT', `http://127.0.0.1:${port}/api/orgs/${DEFAULT_ORG}/super`, '-H', 'content-type: application/json', '-H', 'x-hivelane: 1', ...h.flatMap((x) => ['-H', x]), '-d', '{"on":true,"duration":"forever","confirm":true}'];
    const curl = (x: string[]) => new Promise<string>((ok2) => execFile('curl', x, (_e, out) => ok2(out)));
    expect(await curl(args(l.port))).toContain('Hivelane 이 띄운 세션');
    // 부모를 떼어 launchd 밑으로 간 프로세스
    const q = args(l.port).map((x) => `'${x}'`).join(' ');
    expect(await new Promise<string>((ok2) => execFile('/bin/sh', ['-c', `( (sleep 0.3; curl ${q}) & )`], (_e, out) => ok2(out)))).toContain('화면이 아닌 프로그램');
    // 이 맥이 아닌 tailnet 주소를 꾸며도 Tailscale 프로그램이 아니면 거절
    expect(await curl(args(r.port, 'host: mac.tail1234.ts.net', `tailscale-user-login: ${OWNER}`, 'x-forwarded-for: 100.99.98.97'))).toContain('"error"');
    expect(superOf(store, DEFAULT_ORG)).toBeNull();
    l.close(); r.close();
  }, 60_000);

  it('저장값을 직접 고치거나 예전 값을 되돌려 넣어도 켜지지 않고 껐다고 알린다', async () => {
    const { store } = testEnv();
    await initSuperSeal(store, memorySecrets());
    const s = setSuper(store, DEFAULT_ORG, { on: true, duration: '7d', by: '사용자' });
    expect(superOf(store, DEFAULT_ORG)).not.toBeNull();
    expect(superView(store, DEFAULT_ORG)).not.toHaveProperty('sig');
    const row = store.getKv(`super:${DEFAULT_ORG}`, null);
    store.setKv(`super:${DEFAULT_ORG}`, { ...s, until: null });
    expect(superOf(store, DEFAULT_ORG)).toBeNull();
    expect(expireSupers(store).map((x) => x.kind)).toEqual(['tampered']);
    expect(expireSupers(store)).toEqual([]);
    store.setKv(`super:${DEFAULT_ORG}`, row); // 예전에 진짜로 켠 값
    expect(superOf(store, DEFAULT_ORG)).toBeNull();
  });

  it('켜 둔 채 업데이트하면 이어지고, 다시 시작해도 이어진다', async () => {
    const { store } = testEnv();
    setSuper(store, DEFAULT_ORG, { on: true, duration: '7d', by: '사용자' });
    const k = memorySecrets();
    await initSuperSeal(store, k);
    expect(superOf(store, DEFAULT_ORG)).not.toBeNull();
    await initSuperSeal(store, k);
    expect(superOf(store, DEFAULT_ORG)).not.toBeNull();
    // 두 번째부터는 표식 없는 값을 받아 주지 않는다
    store.setKv(`super:${DEFAULT_ORG}`, { on: true, until: null, safeSecrets: false, safeDestructive: false, by: 'x', at: 'x' });
    await initSuperSeal(store, k);
    expect(superOf(store, DEFAULT_ORG)).toBeNull();
  });

  it('프로세스 판정', () => {
    const P = (pid: number, ppid: number, exe: string, args = exe, uid = 501): Proc => ({ pid, ppid, uid, exe, args });
    const app = '/Applications/Hivelane.app/Contents/';
    const chr = '/Applications/Google Chrome.app/Contents/';
    const net = ' --type=utility --utility-sub-type=network.mojom.NetworkService --user-data-dir=/x';
    const helper = (root: string, name: string, ppid: number) => P(20, ppid, `${root}Frameworks/${name}.app/Contents/MacOS/${name}`, `${root}${name}${net}`);
    const chrome = (args = '', ppid = 1) => [helper(chr, 'Google Chrome Helper', 10), P(10, ppid, `${chr}MacOS/Google Chrome`, `${chr}MacOS/Google Chrome${args}`)];
    const no = (c: Proc[], remote = false) => whyNotHuman(c, 99, remote);
    expect(no([helper(app, 'Hivelane Helper', 10), P(10, 1, `${app}MacOS/Hivelane`)])).toBeNull();
    expect(no(chrome())).toBeNull();
    expect(no([helper(chr, 'Google Chrome Helper (Aperitif)', 10), P(10, 1, `${chr}MacOS/Google Chrome`)])).toBeNull();
    expect(no([P(5, 1, '/System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/com.apple.WebKit.Networking.xpc/Contents/MacOS/com.apple.WebKit.Networking')])).toContain('사파리가 아닌');
    expect(no([{ ...P(5, 1, '/System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/com.apple.WebKit.Networking.xpc/Contents/MacOS/com.apple.WebKit.Networking'), safari: true }])).toBeNull();
    expect(no([helper(app, 'Hivelane Helper', 10), { ...P(10, 1, `${app}MacOS/Hivelane`), asNode: true }])).not.toBeNull();
    for (const a of [' --remote-debugging-pipe', ' --remote-debugging-port=9222', ' --headless=new', ' --enable-automation', ' --load-extension=/x', ' --user-data-dir=/x']) expect(no(chrome(a)), a).not.toBeNull();
    expect(no([...chrome('', 99), P(99, 1, '/opt/node')])).toContain('Hivelane 이 띄운');
    expect(no([...chrome('', 50), P(50, 1, '/bin/zsh')])).not.toBeNull();
    expect(no([P(5, 1, `${app}MacOS/Hivelane`, `${app}MacOS/Hivelane x.js`)])).not.toBeNull(); // 앱 본체를 Node 로
    for (const e of ['/usr/bin/curl', '/opt/homebrew/bin/node', '/tmp/Google Chrome.app/Contents/MacOS/x']) expect(no([P(5, 1, e)]), e).not.toBeNull();
    expect(no([])).not.toBeNull();
    const ts = P(5, 1, '/Applications/Tailscale.app/Contents/PlugIns/IPNExtension.appex/Contents/MacOS/IPNExtension');
    expect(no([ts], true)).toBeNull();
    expect(no([P(5, 1, '/opt/homebrew/bin/tailscaled', 'tailscaled', 0)], true)).toBeNull();
    expect(no([P(5, 1, '/tmp/tailscaled')], true)).not.toBeNull();
    expect(no(chrome(), true)).not.toBeNull();
  });

  it('출발지 판정: 이 맥에서 원격 주소로 온 것·주소를 모르는 것은 거절', () => {
    const own = ['127.0.0.1', '192.168.0.2', '100.101.102.103', 'fd7a:115c:a1e0::1'];
    expect(whyNotAway('100.64.0.9', own)).toBeNull();
    expect(whyNotAway('fd7a:115c:a1e0::9', own)).toBeNull();
    for (const f of [undefined, '', '100.101.102.103', 'fd7a:115c:a1e0::1', '8.8.8.8', '100.64.0.9, 100.101.102.103']) expect(whyNotAway(f, own), String(f)).not.toBeNull();
    expect(whyNotAway('100.64.0.9', ['127.0.0.1'])).not.toBeNull();
  });

  it('netstat 에서 연결한 쪽 프로세스 찾기', () => {
    const out = 'tcp4       0      0  127.0.0.1.4310         127.0.0.1.51704        ESTABLISHED         5530         1286  405760  146988             node:26151  00102 00000104 000000000ce3d09d 00000081 01000800      2      0 000000\n'
      + 'tcp4       0      0  127.0.0.1.51704        127.0.0.1.4310         ESTABLISHED         3300         2661  407296  146988          2.1.354:68440  00102 00000008 000000000ce3d09a 00000081 04000900      2      0 000000\n'
      + 'tcp4       0      0  127.0.0.1.51705        127.0.0.1.4310         ESTABLISHED      1146826          565  649312  146988  Hivelane Helper:60343  00102 00000008 000000000ce3db6a 00000080 04000900      2      0 000000\n';
    expect(peerPid(out, 51704, 4310)).toBe(68440);
    expect(peerPid(out, 51705, 4310)).toBe(60343);
    expect(peerPid(out, 51706, 4310)).toBeNull();
    expect(spawnSync('/usr/sbin/netstat', ['-anv', '-p', 'tcp'], { encoding: 'utf8' }).stdout).toContain('process:pid');
  });
});
