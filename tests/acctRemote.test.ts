/** 휴대폰(원격)에서 AI 계정 로그인·순서 바꾸기 — 모두 가짜 CLI 로(실제 계정으로 로그인하지 않는다) */
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { AiAccountView, Provider, UsageView } from '../shared/types.ts';
import { AccountManager } from '../server/accounts.ts';
import { createApp } from '../server/http/app.ts';
import { NullNotifier } from '../server/notify/index.ts';
import { Engine } from '../server/po/engine.ts';
import { PoHub } from '../server/po/hub.ts';
import { HeavySlots } from '../server/po/slots.ts';
import { Search } from '../server/search/index.ts';
import { Orchestrator, type TurnRunner } from '../server/teams/orchestrator.ts';
import { testEnv } from './helpers.ts';

const until = async (f: () => boolean | Promise<boolean>) => { for (let i = 0; i < 200; i++) { if (await f()) return; await new Promise((r) => setTimeout(r, 25)); } throw new Error('timeout'); };
const script = (name: string, body: string) => { const f = join(mkdtempSync(join(tmpdir(), 'hl-fake-')), name); writeFileSync(f, `#!/bin/sh\n${body}`); chmodSync(f, 0o755); return f; };

/** 코드가 「good」으로 시작하면 성공(그 뒤 이름@x 로 로그인) · 「short」면 다시 묻고 · 그 밖은 실패. 받은 코드를 일부러 되풀이해 찍는다 */
const CLAUDE = script('claude', `echo "visit: https://claude.ai/oauth/authorize?x=1"
echo "browser=$BROWSER"
while read code; do
  echo "got $code"
  case "$code" in
    good-*) n="\${code#good-}"; echo "\${n%%#*}@x" > "$CLAUDE_CONFIG_DIR/login"; exit 0;;
    short) echo "That doesn't look like the full code.";;
    *) echo "Couldn't log in"; exit 1;;
  esac
done
`);
/** 진짜 codex 처럼 시작하자마자 있던 auth.json 을 지운다. ok 파일이 생기면 성공 */
const OK = join(mkdtempSync(join(tmpdir(), 'hl-ok-')), 'ok');
const CODEX = script('codex', `rm -f "$CODEX_HOME/auth.json"
echo "open https://auth.openai.com/codex/device"
echo "code ABCD-12345"
while [ ! -f "${OK}" ]; do sleep 0.05; done
echo new > "$CODEX_HOME/auth.json"
`);

function setup() {
  const { cfg, store } = testEnv();
  const notes: { title: string; body: string; url?: string }[] = [];
  // 로그인 파일을 읽어 상태를 만드는 가짜 사용량
  const makeUsage = (env: Record<string, string>, provider: Provider) => {
    const u = {
      last: { available: false, plan: null, windows: [], takenAt: null, error: null } as UsageView,
      refresh: async () => {
        const f = join(env.CLAUDE_CONFIG_DIR ?? env.CODEX_HOME ?? '/none', provider === 'codex' ? 'auth.json' : 'login');
        const email = existsSync(f) ? readFileSync(f, 'utf8').trim() : null;
        u.last = { ...u.last, login: { loggedIn: !!email, method: 'x', expiresAt: null, email } };
      },
    };
    return u;
  };
  const accounts = new AccountManager({ cfg, store, onChange: () => {}, makeUsage, loginBin: { claude: CLAUDE, codex: CODEX }, notify: (title, body, to) => { notes.push({ title, body, url: to?.url }); } });
  const runner: TurnRunner = { runTurn: async () => ({ ok: true, subtype: 'success', text: '-', costUsd: 0, sessionId: 's', interrupted: false, error: null, contextTokens: 0 }) };
  const slots = new HeavySlots(1); const notifier = new NullNotifier();
  const orch = new Orchestrator({ cfg, store, runner, slots, notifier });
  const search = new Search(store);
  const engine = new Engine({ store, orch, slots, sampler: { cpu: () => 10, mem: async () => 30, procs: async () => [] } });
  const po = new PoHub({ cfg, store, runner, orch, search, notifier });
  const app = createApp({ human: async () => null, session: async () => null, cfg, store, orch, engine, po, search, notifier, accounts });
  store.saveSettings({ ownerLogin: 'me@example.com' });
  const req = (path: string, method = 'GET', body: unknown = {}, who: string | null | 'mac' = 'me@example.com') => {
    const remote = who !== 'mac';
    return app.request(path, {
      method, body: method === 'GET' ? undefined : JSON.stringify(body),
      headers: { host: remote ? 'mac.tail1234.ts.net' : `127.0.0.1:${cfg.port}`, 'content-type': 'application/json', 'x-hivelane': '1', 'user-agent': 'Mozilla/5.0 (Linux; Android 15) Chrome', ...(remote && who ? { 'tailscale-user-login': who } : {}) },
    }, { incoming: { socket: { localPort: remote ? cfg.remotePort : cfg.port, remoteAddress: '127.0.0.1' } } } as never);
  };
  const view = async (id: string): Promise<AiAccountView> => ((await (await req('/api/accounts')).json()) as { accounts: AiAccountView[] }).accounts.find((a) => a.id === id)!;
  return { cfg, store, accounts, req, view, notes };
}

describe('원격에서 AI 계정 로그인', () => {
  it('주인만 · 이미 있는 계정만 · 추가·이름·지우기·API 키는 그대로 맥에서만', async () => {
    const { accounts, req } = setup();
    const a = accounts.add('회사');
    const base = `/api/accounts/${a.id}`;
    for (const who of ['other@example.com', null]) for (const p of ['', '/code', '/cancel']) expect((await req(`${base}/login${p}`, 'POST', { code: 'good-a' }, who)).status).toBe(403);
    expect(accounts.login(a.id).view.phase).toBe('idle');
    expect((await req('/api/accounts', 'POST', { name: '새' })).status).toBe(403);
    expect((await req(base, 'PATCH', { name: '새' })).status).toBe(403);
    expect((await req(base, 'DELETE')).status).toBe(403);
    expect((await req(`${base}/apikey`, 'POST', { key: 'sk-1234567890' })).status).toBe(403);
    expect((await req('/api/accounts/acc-none/login', 'POST')).status).toBe(404);
    expect((await req('/api/accounts/acc-none/login/cancel', 'POST')).status).toBe(404);
    expect((await req(`${base}/login`, 'POST')).status).toBe(200);
    expect((await req(`${base}/login/cancel`, 'POST')).status).toBe(200);
  });

  it('새로 고쳐도 이어지고 · 끝나면 접속·계정만 기록하고 알린다 · 코드는 어디에도 남지 않는다', async () => {
    const { accounts, req, view, notes, store } = setup();
    const out: string[] = [];
    const spies = (['log', 'warn', 'error', 'info'] as const).map((k) => vi.spyOn(console, k).mockImplementation((...x) => { out.push(x.join(' ')); }));
    const a = accounts.add('회사');
    await req(`/api/accounts/${a.id}/login`, 'POST');
    // 화면을 새로 열어도(새 요청) 진행 상태와 주소가 그대로
    await until(async () => !!(await view(a.id)).loginFlow.url);
    expect((await view(a.id)).loginFlow).toMatchObject({ phase: 'waiting', url: 'https://claude.ai/oauth/authorize?x=1' });
    expect((await (await req('/api/state')).json()).acctUsage.accounts.find((x: { id: string }) => x.id === a.id).loginWaiting).toBe(true);
    await until(() => accounts.login(a.id).view.output.includes('browser='));
    expect(accounts.login(a.id).view.output).toContain('browser=/usr/bin/true'); // 원격에서 시작하면 맥 브라우저를 열지 않는다
    // 휴대폰 복사로 줄바꿈이 섞인 코드
    await req(`/api/accounts/${a.id}/login/code`, 'POST', { code: ' good-kim\n#SECRETSTATE ' });
    await until(async () => !!(await view(a.id)).lastLogin);
    const v = await view(a.id);
    expect(v.loginFlow.phase).toBe('done');
    expect(v.lastLogin).toMatchObject({ from: 'remote', device: 'Android', login: 'me@example.com', email: 'kim@x', changed: false, account_id: a.id });
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ title: 'AI 계정 로그인', url: `/#settings/accounts/${a.id}` });
    const db = JSON.stringify(store.db.prepare('SELECT * FROM settings').all());
    for (const s of [db, out.join('\n'), JSON.stringify(v), JSON.stringify(notes)]) { expect(s).not.toContain('SECRETSTATE'); expect(s).not.toContain('good-kim'); }
    spies.forEach((s) => s.mockRestore());
  });

  it('잘린 코드는 다시 넣을 수 있고 · 실패·취소해도 기존 로그인은 그대로 · 다른 계정이면 분명히 표시', async () => {
    const { accounts, req, view, notes } = setup();
    const a = accounts.add('회사');
    const file = join(a.configDir!, 'login');
    writeFileSync(file, 'old@x');
    await accounts.usage(a.id).refresh();
    const go = async (code: string) => { await req(`/api/accounts/${a.id}/login`, 'POST'); await until(() => !!accounts.login(a.id).view.url); await req(`/api/accounts/${a.id}/login/code`, 'POST', { code }); };
    await go('short');
    await until(() => !!accounts.login(a.id).view.codeError);
    expect((await view(a.id)).loginFlow.phase).toBe('waiting');
    // 취소하고 바로 다시 시작: 늦게 끝난 앞 명령이 새 로그인을 끊지 않는다
    await req(`/api/accounts/${a.id}/login/cancel`, 'POST');
    await req(`/api/accounts/${a.id}/login`, 'POST');
    await new Promise((r) => setTimeout(r, 200));
    expect((await view(a.id)).loginFlow.phase).toBe('waiting');
    await req(`/api/accounts/${a.id}/login/cancel`, 'POST');
    await go('wrong-code');
    await until(() => accounts.login(a.id).view.phase === 'failed');
    expect(readFileSync(file, 'utf8')).toBe('old@x');
    expect((await view(a.id)).lastLogin).toBeNull();
    expect(notes).toHaveLength(0);
    await go('good-new');
    await until(async () => !!(await view(a.id)).lastLogin);
    expect((await view(a.id)).lastLogin).toMatchObject({ changed: true, prev_email: 'old@x', email: 'new@x' });
    expect(notes.map((n) => n.title)).toEqual(['다른 계정으로 로그인됨']);
  });

  it('Codex: 기기 코드로 되고, 취소해도 기존 로그인이 지워지지 않는다', async () => {
    const { accounts, req, view } = setup();
    const a = accounts.add('코덱스', 'codex');
    const file = join(a.configDir!, 'auth.json');
    writeFileSync(file, 'old');
    await req(`/api/accounts/${a.id}/login`, 'POST');
    await until(async () => !!(await view(a.id)).loginFlow.userCode);
    expect((await view(a.id)).loginFlow).toMatchObject({ userCode: 'ABCD-12345', url: 'https://auth.openai.com/codex/device' });
    await req(`/api/accounts/${a.id}/login/cancel`, 'POST');
    await until(() => !readdirSync(a.configDir!).some((n) => n.startsWith('.hl-login-')));
    expect(readFileSync(file, 'utf8')).toBe('old');
    await req(`/api/accounts/${a.id}/login`, 'POST');
    writeFileSync(OK, '');
    await until(() => accounts.login(a.id).view.phase === 'done');
    expect(readFileSync(file, 'utf8').trim()).toBe('new');
    expect(readdirSync(a.configDir!)).toEqual(['auth.json']);
  });

  it('로그인이 풀리면 한 번만 알리고 그 계정 화면으로 잇는다 · 읽기 실패는 풀린 것으로 보지 않는다', async () => {
    const refused = { ok: false, interrupted: false, error: 'Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login`' };
    const { accounts, notes } = setup();
    const a = accounts.add('회사');
    const u = accounts.usage(a.id) as unknown as { last: UsageView };
    const set = (loggedIn: boolean, error?: string) => { u.last = { ...u.last, login: { loggedIn, method: null, expiresAt: null, email: loggedIn ? 'a@x' : null, error } }; accounts.watchLogin(a.id); };
    set(false); expect(notes).toHaveLength(0); // 처음부터 로그인 안 한 계정
    set(true); set(false, 'timeout'); expect(notes).toHaveLength(0);
    set(false); set(false);
    expect(notes).toHaveLength(1);
    expect(notes[0]!.url).toBe(`/#settings/accounts/${a.id}`);
    set(true);
    expect(await accounts.judge(a.id, refused)).toBe(true); expect(await accounts.judge(a.id, refused)).toBe(true);
    expect(notes).toHaveLength(2);
  });
});

describe('원격에서 계정 순서·전환 바꾸기', () => {
  it('주인은 계정 고르기·전환만 바꿀 수 있고 다른 설정은 섞여도 통째로 거절', async () => {
    const { accounts, req, store } = setup();
    const a = accounts.add('가'); const b = accounts.add('나');
    const put = (body: unknown, who?: string | null) => req('/api/settings', 'PUT', body, who);
    expect((await put({ accountSwitch: { order: [b.id, a.id] } }, 'other@example.com')).status).toBe(403);
    expect((await put({ accountSwitch: { order: [b.id, a.id] } }, null)).status).toBe(403);
    expect((await put({ accountSwitch: { order: [b.id, a.id], mode: 'auto', thresholdPct: 80 }, defaultAccount: b.id, poAccount: a.id })).status).toBe(200);
    expect(store.getSettings()).toMatchObject({ accountSwitch: { order: [b.id, a.id], mode: 'auto', thresholdPct: 80 }, defaultAccount: b.id, poAccount: a.id });
    expect((await (await req('/api/state', 'GET', {}, 'mac')).json()).settings.accountSwitch.order).toEqual([b.id, a.id]); // 맥 화면에도
    for (const bad of [{ autoApprove: true }, { ownerLogin: 'x@y' }, { slackWebhook: null }, { engine: { cap: 9 } }, { defaultAccount: a.id, autoApprove: true }, { accountSwitch: { mode: 'off' }, ownerLogin: 'x@y' }]) expect((await put(bad)).status).toBe(403);
    expect(store.getSettings()).toMatchObject({ defaultAccount: b.id, ownerLogin: 'me@example.com', accountSwitch: { mode: 'auto' } });
    expect((await put({ autoApprove: true }, 'mac')).status).toBe(200);
  });

  it('돌려쓰기: 기준 아래로 내려오면 쓰는 곳이 없어도 풀리고 · 로그인이 풀린 계정 것은 남긴다', () => {
    const { accounts, store } = setup();
    const a = accounts.add('가'); const b = accounts.add('나'); const c = accounts.add('다');
    store.saveSettings({ accountSwitch: { mode: 'auto', thresholdPct: 90, order: [] } });
    const set = (id: string, pct: number | null) => { (accounts.usage(id) as unknown as { last: UsageView }).last = { available: true, plan: null, takenAt: null, error: null, windows: pct === null ? [] : [{ key: 'w', label: '주간', pct, resets_at: null }], login: { loggedIn: pct !== null, method: null, expiresAt: null, email: null } }; };
    set(a.id, 95); set(b.id, 96); set(c.id, 10);
    accounts.effective(a); accounts.effective(b);
    expect(accounts.switchView().overrides.map((o) => o.from).sort()).toEqual([a.id, b.id].sort());
    set(a.id, null); accounts.watchLogin(a.id);
    set(b.id, 5); accounts.watchLogin(b.id);
    expect(accounts.switchView().overrides.map((o) => o.from)).toEqual([a.id]);
    set(a.id, 3); accounts.watchLogin(a.id);
    expect(accounts.switchView().overrides).toEqual([]);
  });
});
