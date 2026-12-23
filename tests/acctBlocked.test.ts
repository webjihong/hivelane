/** AI 계정 로그인 만료·풀림 — 가짜 CLI·가짜 실행기로만(실제 계정으로 로그인하지 않는다) */
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { UsageView } from '../shared/types.ts';
import { AccountManager } from '../server/accounts.ts';
import { authVerdict } from '../server/agents/authError.ts';
import type { TurnHandle, TurnResult, TurnSpec } from '../server/agents/runner.ts';
import { memorySecrets } from '../server/mcp/secrets.ts';
import { finishLogin, startLogin } from '../server/mcp/oauth.ts';
import { NullNotifier } from '../server/notify/index.ts';
import { PoAgent } from '../server/po/agent.ts';
import { Engine } from '../server/po/engine.ts';
import { PoHub } from '../server/po/hub.ts';
import { HeavySlots } from '../server/po/slots.ts';
import { Search } from '../server/search/index.ts';
import { DEFAULT_ORG } from '../server/store.ts';
import type { TeamTools } from '../server/teams/tools.ts';
import { Orchestrator, type TurnRunner } from '../server/teams/orchestrator.ts';
import { sleep } from '../server/util.ts';
import { testEnv } from './helpers.ts';

PoAgent.LOGIN_POLL_MS = 30;
const EXPIRED = 'Claude Code returned an error result: Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again, or use `claude setup-token`';
const DAY = 86_400_000;
const until = async (f: () => boolean) => { for (let i = 0; i < 200; i++) { if (f()) return; await sleep(15); } throw new Error('timeout'); };
const BIN = (() => { const f = join(mkdtempSync(join(tmpdir(), 'hl-fake-')), 'claude'); writeFileSync(f, '#!/bin/sh\necho "https://claude.ai/x"\nread code\necho "$code" > "$CLAUDE_CONFIG_DIR/login"\n'); chmodSync(f, 0o755); return f; })();

type Note = { title: string; body: string; url?: string };
type Acc = { id: string; configDir: string | null };

/** 계정 폴더의 login 파일 = 로그인됨. 파일이 없으면 그 계정의 턴은 만료 오류로 끝난다 */
function setup(o: { mode?: 'off' | 'ask' | 'auto' } = {}) {
  const { cfg, store } = testEnv();
  const notes: Note[] = [];
  const turns: { who: string; dir: string; prompt: string; ok: boolean }[] = [];
  const injected: string[] = [];
  const fail: { with: string | null; flag?: boolean } = { with: null };
  const expires: Record<string, string | null> = {};
  const file = (dir: string) => join(dir, 'login');
  const makeUsage = (env: Record<string, string>) => {
    const dir = env.CLAUDE_CONFIG_DIR ?? '/none';
    const u = {
      last: { available: false, plan: null, windows: [], takenAt: null, error: null } as UsageView,
      refresh: async () => {
        const on = existsSync(file(dir));
        u.last = { ...u.last, windows: [{ key: 'five_hour', label: '5시간', pct: 10, resets_at: null }], login: { loggedIn: on, method: 'x', expiresAt: expires[dir] ?? null, email: on ? readFileSync(file(dir), 'utf8').trim() : null } };
      },
    };
    return u;
  };
  const runner: TurnRunner = {
    async runTurn(spec: TurnSpec, _h: TurnHandle): Promise<TurnResult> {
      const dir = spec.env?.CLAUDE_CONFIG_DIR ?? '';
      const err = fail.with ?? (existsSync(file(dir)) ? null : EXPIRED);
      turns.push({ who: spec.team ? `${spec.team.id}:${spec.agent.role_key}` : 'po', dir, prompt: spec.prompt, ok: !err });
      const r = { costUsd: 0, sessionId: `s-${spec.agent.id}`, interrupted: false, contextTokens: 1 };
      if (err) return { ...r, ok: false, subtype: 'exception', text: '', error: err, authFailed: fail.flag };
      if (spec.team?.lifetime === 'task' && spec.agent.role_key === 'pm') (spec.toolsImpl as TeamTools).report('done', '끝냄');
      return { ...r, ok: true, subtype: 'success', text: '답', error: null };
    },
  };
  const slots = new HeavySlots(2);
  const notifier = new NullNotifier();
  const make = () => {
    const accounts = new AccountManager({ cfg, store, onChange: () => {}, makeUsage, loginBin: { claude: BIN }, notify: (title, body, to) => { notes.push({ title, body, url: to?.url }); } });
    const orch = new Orchestrator({ cfg, store, runner, slots, notifier, accounts });
    const engine = new Engine({ store, orch, slots, sampler: { cpu: () => 10, mem: async () => 30, procs: async () => [] }, notifier });
    return { accounts, orch, engine };
  };
  const e = make();
  const a = e.accounts.add('가');
  const b = e.accounts.add('나');
  store.saveSettings({ defaultAccount: a.id, accountSwitch: { ...store.getSettings().accountSwitch, mode: o.mode ?? 'off', order: [a.id, b.id], thresholdPct: 90 } });
  const login = async (acc: Acc, who = 'me@x', m = e.accounts) => { writeFileSync(file(acc.configDir!), who); await m.usage(acc.id).refresh(); m.watchLogin(acc.id); };
  const logout = (acc: Acc) => rmSync(file(acc.configDir!), { force: true });
  const standing = (name: string) => e.orch.createStanding({ project_id: null, name, template_id: 'tpl-dev', brief: '상시' } as never).id;
  const task = () => {
    const p = store.insertProposal({ project_id: null, title: '일', instruction: 'x', brief: 'x', template_id: 'tpl-dev', roles: store.getTemplate('tpl-dev')!.roles, priority: 'normal', budget_usd: null, note: '' });
    return e.orch.createFromProposal(p.id).id;
  };
  const S = (id: string) => { const t = store.getTeam(id)!; return `${t.state}:${t.pause_kind ?? '-'}`; };
  return { ...e, cfg, store, notifier, notes, turns, injected, fail, expires, a, b, login, logout, make, runner, standing, task, S };
}

describe('로그인 풀림 판정', () => {
  it('네트워크·서버 오류는 로그인 문구가 섞여도 풀림이 아니다', () => {
    expect(authVerdict(EXPIRED)).toBe('sure');
    expect(authVerdict('Your access token could not be refreshed. Please log out and sign in again.')).toBe('sure');
    expect(authVerdict('Failed to authenticate. API Error: 401 OAuth token has expired')).toBe('maybe');
    for (const s of ['API Error: 529 Overloaded', 'fetch failed', 'Failed to authenticate: getaddrinfo ENOTFOUND api.anthropic.com', 'API Error: 500 Internal server error', 'Connection error.', 'Request timed out']) expect(authVerdict(s, true)).toBe('no');
    expect(authVerdict('[ede_diagnostic] result_type=user')).toBe('no');
  });

  it('확실하지 않은 401 은 상태를 확인: 로그인돼 있으면 한 번은 넘기고 · 이어서 또면 막고 · 서버가 받아 주면 안 막는다', async () => {
    const e = setup();
    await e.login(e.a);
    const r = { ok: false, interrupted: false, error: 'API Error: 401 unauthorized' };
    expect(await e.accounts.judge(e.a.id, r)).toBe(false);
    await e.accounts.judge(e.a.id, { ok: true, interrupted: false, error: null }); // 성공하면 처음부터
    expect(await e.accounts.judge(e.a.id, r)).toBe(false);
    expect(await e.accounts.judge(e.a.id, r)).toBe(true);
    const u = e.accounts.usage(e.b.id) as unknown as { last: UsageView; refresh: () => Promise<void> };
    u.refresh = async () => { u.last = { ...u.last, available: true, error: null, takenAt: new Date().toISOString(), login: { loggedIn: true, method: null, expiresAt: null, email: null } }; };
    for (let i = 0; i < 3; i++) expect(await e.accounts.judge(e.b.id, r)).toBe(false);
  });
});

describe('로그인이 풀리면', () => {
  it('업무·직속 팀: 멈춤 → 알림 하나 → 재시작해도 유지 → 다시 로그인하면 받아 둔 지시까지 이어 감', async () => {
    const e = setup();
    await e.login(e.a);
    const s1 = e.standing('상시1'); const s2 = e.standing('상시2'); const t1 = e.task();
    await until(() => [s1, s2].every((x) => !e.orch.isRunning(x)));
    e.logout(e.a);
    e.turns.length = 0;
    const seen = new Set(e.store.pendingPoEvents().map((x) => x.id));
    e.orch.message(s1, '첫 지시'); e.orch.message(s2, '둘째 지시');
    await e.engine.tick(); // 업무 팀 시작
    await until(() => [s1, s2, t1].every((x) => e.S(x) === 'paused:login'));
    const n = e.turns.length;
    expect(n).toBeLessThanOrEqual(3);
    expect(e.notes).toHaveLength(1);
    expect(e.notes[0]).toMatchObject({ title: 'AI 계정 로그인 필요', url: `/#settings/accounts/${e.a.id}` });
    // 더 시켜도 새 턴은 없고 받아 둔다
    expect(e.orch.message(s1, '추가 지시')).toBe('queued');
    expect(e.orch.message(t1, '업무 추가')).toBe('queued');
    for (let i = 0; i < 3; i++) await e.engine.tick(Date.now() + i * 40 * 60_000);
    expect(e.turns).toHaveLength(n);
    expect(e.notes).toHaveLength(1);
    expect(e.store.pendingPoEvents().filter((x) => !seen.has(x.id) && ['standing_down', 'stall', 'error'].includes(x.type))).toEqual([]);
    expect(JSON.stringify(e.notifier)).not.toMatch(/장애|복구|팀 오류/);

    // 서버 재시작
    const r = e.make();
    r.orch.recover();
    await r.engine.tick();
    expect(e.turns).toHaveLength(n);
    await e.login(e.a, 'me@x', r.accounts);
    expect(r.accounts.waitingOn(null)).toBeNull();
    // 직속 팀은 한 번에 하나씩(빨강 구간엔 기다림), 업무 팀은 대기열로
    const held = () => [s1, s2].filter((x) => e.S(x) === 'paused:login').length;
    r.orch.releaseLogins('green');
    expect(held()).toBe(1);
    expect(e.S(t1)).toBe('queued:-');
    r.orch.releaseLogins('red');
    expect(held()).toBe(1);
    await r.engine.tick(); await r.engine.tick();
    await until(() => ['waiting_human:-', 'done:-'].includes(e.S(t1)));
    await until(() => ['첫 지시', '둘째 지시', '추가 지시'].every((x) => e.turns.some((t) => t.ok && t.prompt.includes(x))));
    expect(e.notes).toHaveLength(1);
  });

  it('자동 전환: 다음 계정으로 같은 지시를 이어 하고 · 다시 로그인하면 돌아온다', async () => {
    const e = setup({ mode: 'auto' });
    await e.login(e.a); await e.login(e.b, 'b@x');
    const s = e.standing('상시');
    await until(() => !e.orch.isRunning(s));
    e.logout(e.a); e.turns.length = 0;
    e.orch.message(s, '해 줘');
    await until(() => e.S(s) === 'idle:-' && e.turns.length > 1);
    expect(e.turns.map((t) => [t.dir, t.ok])).toEqual([[e.a.configDir, false], [e.b.configDir, true]]);
    expect(e.turns[1]!.prompt).toContain('해 줘');
    expect(e.notes).toHaveLength(1);
    expect(e.notes[0]!.body).toContain('나');
    await e.accounts.usage(e.a.id).refresh(); e.accounts.watchLogin(e.a.id); // 풀림이 상태로도 보임
    expect(e.accounts.current(null).id).toBe(e.b.id);
    await e.login(e.a);
    expect(e.accounts.current(null).id).toBe(e.a.id);
  });

  it('알림 방식: 전환을 권하고 기다리다가 「전환」을 누르면 이어 간다', async () => {
    const e = setup({ mode: 'ask' });
    await e.login(e.a); await e.login(e.b, 'b@x');
    const s = e.standing('상시');
    await until(() => !e.orch.isRunning(s));
    e.logout(e.a);
    e.orch.message(s, '해 줘');
    await until(() => e.S(s) === 'paused:login');
    expect(e.accounts.switchView().suggestions).toMatchObject([{ from: e.a.id, to: e.b.id, login: true }]);
    e.accounts.switchNow(e.a.id);
    await e.engine.tick();
    await until(() => e.turns.some((t) => t.ok && t.dir === e.b.configDir && t.prompt.includes('해 줘')));
  });

  it('네트워크 오류는 예전처럼 다시 시도하고 장애로 처리한다(로그인 기다림 아님)', async () => {
    const e = setup();
    await e.login(e.a);
    const s = e.standing('상시');
    await until(() => !e.orch.isRunning(s));
    e.fail.with = 'API Error: Connection error.'; e.fail.flag = true;
    e.orch.message(s, '해 줘');
    await until(() => e.S(s) === 'down:-');
    expect(e.accounts.waitingOn(null)).toBeNull();
    expect(e.notes).toHaveLength(0);
  });

  it('막힌 계정이 아닌 계정에 로그인하면 어느 계정이 막혔는지 알려 준다', async () => {
    const e = setup();
    await e.login(e.a); e.logout(e.a);
    await e.accounts.judge(e.a.id, { ok: false, interrupted: false, error: EXPIRED });
    const by = { from: 'mac' as const, device: null, login: null };
    const go = async (id: string, who: string) => { e.accounts.startLogin(id, by); await until(() => !!e.accounts.login(id).view.url); e.accounts.sendCode(id, who, by); };
    await go(e.b.id, 'other@x');
    await until(() => e.notes.some((n) => n.title.includes('지금 막힌 계정은 「가」')));
    expect(e.notes.at(-1)!.url).toBe(`/#settings/accounts/${e.a.id}`);
    expect(e.accounts.waitingOn(null)?.id).toBe(e.a.id);
    await go(e.a.id, 'me@x');
    await until(() => !e.accounts.waitingOn(null));
  });

  it('팀원만 다른 계정이고 그 계정이 풀리면: 맡기지 못한 일을 남기고 기다렸다가 다시 맡긴다', async () => {
    const e = setup();
    await e.login(e.a);
    const t = e.task();
    const roles = e.orch.rolesOf(t);
    const dev = roles.find((r) => r.key !== 'pm')!;
    dev.mode = 'session'; dev.account = e.b.id;
    e.store.setKv(`roles:${t}`, roles);
    const said: string[] = [];
    const run = e.runner.runTurn.bind(e.runner);
    e.runner.runTurn = async (spec, h) => {
      if (spec.agent.role_key !== 'pm') return run(spec, h);
      const inj = spec.injectContext?.(); if (inj) e.injected.push(inj);
      e.turns.push({ who: 'pm', dir: spec.env!.CLAUDE_CONFIG_DIR!, prompt: spec.prompt, ok: true });
      const [out] = await Promise.all(['화면 고치기', '서버 고치기'].map((x) => (spec.toolsImpl as TeamTools).delegate(dev.key, x))) as [string, string];
      said.push(out);
      if (!out.includes('아직 맡기지 못했다')) (spec.toolsImpl as TeamTools).report('done', out);
      return { ok: true, subtype: 'success', text: '', costUsd: 0, sessionId: 'pm1', interrupted: false, error: null, contextTokens: 1 };
    };
    await e.engine.tick();
    await until(() => e.S(t) === 'paused:login');
    expect(said).toHaveLength(1);
    await e.login(e.b, 'b@x');
    await e.engine.tick(); await e.engine.tick();
    await until(() => said.length > 1);
    expect(said[1]).toBe('답');
    // 동시에 맡긴 두 일이 모두 남아 있었다
    const again = e.turns.filter((x) => x.who === 'pm').map((x) => x.prompt).join();
    const kept = JSON.stringify(e.store.getKv(`hoursq:${t}`, [])) + again + JSON.stringify(e.injected);
    for (const x of ['화면 고치기', '서버 고치기']) expect(kept).toContain(x);
  });

  it('총괄: 메시지를 잃지 않고 기다렸다가 다시 로그인하면 이어서 답한다', async () => {
    const e = setup();
    await e.login(e.a); e.logout(e.a);
    const po = new PoHub({ cfg: e.cfg, store: e.store, runner: e.runner, orch: e.orch, search: new Search(e.store), notifier: e.notifier, accounts: e.accounts }).get(DEFAULT_ORG)!;
    po.say('첫 질문');
    await until(() => !!e.accounts.waitingOn(null) && po.queue.queuedCount() === 1);
    e.store.addPoEvent('stall', null, { x: 1 }, DEFAULT_ORG);
    po.say('둘째 질문');
    await sleep(120);
    expect(e.turns).toHaveLength(1);
    expect(po.queue.view().items.map((i) => i.text)).toEqual(['첫 질문', '둘째 질문']);
    expect(e.store.pendingPoEvents(DEFAULT_ORG).some((x) => x.type === 'stall')).toBe(true);
    const chats = e.store.chat(50, undefined, DEFAULT_ORG).map((c) => c.body);
    expect(chats.filter((c) => c.includes('로그인이 풀려 기다립니다'))).toHaveLength(1);
    expect(chats.filter((c) => c.includes('총괄 응답 실패'))).toEqual([]);
    await e.login(e.a);
    await until(() => e.turns.some((t) => t.ok));
    const p = e.turns.find((t) => t.ok)!.prompt;
    expect(p).toContain('첫 질문'); expect(p).toContain('둘째 질문');
    await until(() => po.queue.view().items.length === 0);
    expect(e.notes).toHaveLength(1);
  });
});

describe('만료 전 알림', () => {
  it('7일 전·1일 전 한 번씩 · 다시 로그인하면 처음부터 · 안 쓰는 계정·만료일 모름은 없음', async () => {
    const e = setup();
    await e.login(e.a);
    const now = Date.now();
    const at = async (exp: string | null, t: number, m = e.accounts) => { e.expires[e.a.configDir!] = exp; await m.usage(e.a.id).refresh(); m.checkExpiry(e.a.id, t); };
    await at(null, now);
    const exp = new Date(now + 10 * DAY).toISOString();
    await at(exp, now);
    expect(e.notes).toHaveLength(0);
    for (const d of [3.1, 3.5, 5]) await at(exp, now + d * DAY);
    expect(e.notes.map((n) => n.title)).toEqual(['AI 계정 로그인이 7일 뒤 만료됩니다']);
    expect(e.notes[0]!.url).toBe(`/#settings/accounts/${e.a.id}`);
    await at(exp, now + 6 * DAY, e.make().accounts); // 재시작 뒤에도 중복 없음
    expect(e.notes).toHaveLength(1);
    for (const d of [9.1, 9.5, 11]) await at(exp, now + d * DAY);
    expect(e.notes).toHaveLength(2);
    expect(e.notes[1]!.title).toContain('하루 안');
    const next = new Date(now + 40 * DAY).toISOString();
    for (const d of [11, 34, 35]) await at(next, now + d * DAY);
    expect(e.notes).toHaveLength(3);
    // 아무도 안 쓰는 계정 → 총괄이 쓰기 시작하면 알린다
    e.store.saveSettings({ accountSwitch: { ...e.store.getSettings().accountSwitch, order: [] } });
    e.expires[e.b.configDir!] = new Date(now + DAY / 2).toISOString();
    await e.login(e.b);
    expect(e.notes).toHaveLength(3);
    e.store.saveSettings({ poAccount: e.b.id });
    e.accounts.watchLogin(e.b.id);
    expect(e.notes).toHaveLength(4);
  });
});

describe('외부 연결 로그인', () => {
  let close = () => {};
  afterEach(() => close());
  it('시작·취소·실패해도 기존 토큰과 앱 정보가 남고, 성공했을 때만 바뀐다', async () => {
    let base = '';
    const srv = createServer((q, r) => {
      let b = '';
      q.on('data', (d) => { b += String(d); });
      q.on('end', () => {
        const send = (v: unknown, code = 200) => { r.writeHead(code, { 'content-type': 'application/json' }); r.end(JSON.stringify(v)); };
        if (q.url?.startsWith('/.well-known/oauth-authorization-server')) return send({ issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register`, response_types_supported: ['code'], code_challenge_methods_supported: ['S256'] });
        if (q.url === '/register') return send({ ...JSON.parse(b), client_id: 'new-client' }, 201);
        if (q.url === '/token') return b.includes('code=good') ? send({ access_token: 'new', refresh_token: 'new-r', token_type: 'bearer', expires_in: 3600 }) : send({ error: 'invalid_grant' }, 400);
        send({}, 404);
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    close = () => srv.close();
    base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    for (const client of [null, JSON.stringify({ client_id: 'old-client' })]) {
      const s = memorySecrets();
      const old = JSON.stringify({ access_token: 'old', refresh_token: 'old-r', token_type: 'bearer' });
      await s.set('c1', 'old'); await s.set('c1:oauth', old);
      if (client) await s.set('c1:client', client);
      const same = async () => { expect(await s.get('c1:oauth')).toBe(old); expect(await s.get('c1')).toBe('old'); expect(await s.get('c1:client') ?? null).toBe(client); };
      const p = { connId: 'c1', serverUrl: `${base}/mcp`, redirect: 'http://127.0.0.1/cb', appClient: false };
      const begin = async () => new URL((await startLogin(s, p)).url!).searchParams.get('state')!;
      const fin = (state: string, code: string) => finishLogin(s, { state, code, redirect: p.redirect, appClientOf: () => false });
      await begin(); await same(); // 시작만 하고 닫음
      await expect(fin(await begin(), 'bad')).rejects.toThrow(); await same();
      await fin(await begin(), 'good');
      expect(JSON.parse((await s.get('c1:oauth'))!)).toMatchObject({ access_token: 'new', refresh_token: 'new-r' });
      expect(await s.get('c1')).toBe('new');
      expect(JSON.parse((await s.get('c1:client'))!).client_id).toBe(client ? 'old-client' : 'new-client');
    }
  });
});
