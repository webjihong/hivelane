import { describe, expect, it } from 'vitest';
import type { TurnHandle, TurnResult, TurnSpec } from '../server/agents/runner.ts';
import { classifyTool } from '../server/mcp/catalog.ts';
import { McpApprovals, McpRegistry, redact, roleAccess } from '../server/mcp/index.ts';
import { memorySecrets } from '../server/mcp/secrets.ts';
import { NullNotifier } from '../server/notify/index.ts';
import { HeavySlots } from '../server/po/slots.ts';
import { DEFAULT_BLOCKED, DEFAULT_HEAVY, DEFAULT_ORG } from '../server/store.ts';
import type { TeamTools } from '../server/teams/tools.ts';
import { Orchestrator, type TurnRunner } from '../server/teams/orchestrator.ts';
import { makeRepo, testEnv, tmp } from './helpers.ts';

const TOKEN_A = 'ghp_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const TOKEN_B = 'ghp_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';

function env() {
  const { cfg, store } = testEnv();
  const secrets = memorySecrets();
  const reg = new McpRegistry(store, secrets);
  const approvals = new McpApprovals(reg);
  const b = store.insertOrg({ name: '게임' });
  return { cfg, store, secrets, reg, approvals, a: DEFAULT_ORG, b: b.id };
}
const cfgHeader = (s: unknown) => (s as { headers?: Record<string, string> }).headers?.Authorization;

describe('외부 연결(MCP) 기반', () => {
  it('토큰은 비밀 보관소(키체인)에만 — DB 에는 「있음」만 · 조직마다 다른 계정을 세션에 넣는다', async () => {
    const e = env();
    const ca = e.reg.create({ service: 'github', label: 'GitHub 회사' });
    const cb = e.reg.create({ service: 'github', label: 'GitHub 개인' });
    await e.reg.setSecret(ca.id, TOKEN_A);
    await e.reg.setSecret(cb.id, TOKEN_B);
    const dump = JSON.stringify(e.store.db.prepare('SELECT * FROM mcp_connections').all());
    expect(dump).not.toContain(TOKEN_A);
    expect(e.reg.get(ca.id)!.secret_set).toBe(true);
    e.reg.setOrg(e.a, ca.id, { enabled: true });
    e.reg.setOrg(e.b, cb.id, { enabled: true });
    const sa = await e.reg.forSession({ orgId: e.a, teamId: null, who: 'team' }, () => 'write');
    const sb = await e.reg.forSession({ orgId: e.b, teamId: null, who: 'team' }, () => 'write');
    expect(cfgHeader(sa.servers.github)).toBe(`Bearer ${TOKEN_A}`);
    expect(cfgHeader(sb.servers.github)).toBe(`Bearer ${TOKEN_B}`);
    expect(sa.allowed).toEqual(['mcp__github']);
    // 같은 조직에 같은 서비스 다른 계정을 켜면 앞의 것은 꺼진다(서비스마다 계정 하나)
    e.reg.setOrg(e.a, cb.id, { enabled: true });
    expect(cfgHeader((await e.reg.forSession({ orgId: e.a, teamId: null, who: 'team' }, () => 'write')).servers.github)).toBe(`Bearer ${TOKEN_B}`);
    // 연결 해제 → 키체인에서도 지움
    await e.reg.remove(ca.id);
    expect(e.secrets.all.has(ca.id)).toBe(false);
  });

  it('역할 권한: none 이면 넣지 않고, read 면 쓰기 도구를 막는다 · 기본은 PM(1인 팀 write, 아니면 read)·다른 역할 none', async () => {
    const e = env();
    const c = e.reg.create({ service: 'notion' });
    await e.reg.setSecret(c.id, 'secret_xxx');
    e.reg.setOrg(e.a, c.id, {});
    expect(Object.keys((await e.reg.forSession({ orgId: e.a, teamId: 't', who: 'team' }, () => 'none')).servers)).toHaveLength(0);
    const ro = await e.reg.forSession({ orgId: e.a, teamId: 't', who: 'team' }, () => 'read');
    expect(ro.gate('mcp__notion__search', {})).toEqual({ allow: true });
    expect(ro.gate('mcp__notion__create_page', {})).toMatchObject({ allow: false });
    expect(roleAccess({ key: 'pm' }, 'notion', true)).toBe('write');
    expect(roleAccess({ key: 'pm' }, 'notion', false)).toBe('read');
    expect(roleAccess({ key: 'dev' }, 'notion', false)).toBe('none');
    expect(roleAccess({ key: 'dev', connections: { notion: 'write' } }, 'notion', false)).toBe('write');
  });

  it('팀 승인 규칙: 읽기 자동 · 일반 쓰기는 처음 1회 허락 뒤 자동 · 위험은 매번(「이 항목 자동 승인」이면 그 항목만) · 되돌리기', async () => {
    const e = env();
    const c = e.reg.create({ service: 'github' });
    await e.reg.setSecret(c.id, TOKEN_A);
    e.reg.setOrg(e.a, c.id, {});
    const w = { orgId: e.a, teamId: 't1', who: 'team' as const };
    const s = await e.reg.forSession(w, () => 'write');
    expect(s.gate('mcp__github__list_issues', {})).toEqual({ allow: true });
    // 일반 쓰기: 처음은 카드
    const g1 = s.gate('mcp__github__create_issue', { title: 'x' });
    expect('ask' in g1 && g1.ask.cls).toBe('write');
    const p1 = e.approvals.wait(w, (g1 as { ask: never }).ask);
    e.approvals.answer(p1.id, 'allow', '사용자');
    expect(await p1.done).toBe('allow');
    expect(s.gate('mcp__github__create_issue', { title: 'y' })).toEqual({ allow: true }); // 다음부터 자동
    // 위험: 승인해도 다음에 또 묻는다
    const g2 = s.gate('mcp__github__merge_pull_request', { n: 1 });
    expect('ask' in g2 && g2.ask.cls).toBe('danger');
    const p2 = e.approvals.wait(w, (g2 as { ask: never }).ask);
    e.approvals.answer(p2.id, 'allow', '사용자');
    expect('ask' in s.gate('mcp__github__merge_pull_request', { n: 2 })).toBe(true);
    // 「이 항목 자동 승인」 → 그 항목만 자동
    const p3 = e.approvals.wait(w, (s.gate('mcp__github__merge_pull_request', { n: 3 }) as { ask: never }).ask);
    e.approvals.answer(p3.id, 'auto', '사용자');
    expect(s.gate('mcp__github__merge_pull_request', { n: 4 })).toEqual({ allow: true });
    expect('ask' in s.gate('mcp__github__delete_file', {})).toBe(true);
    // 설정에서 되돌리기
    const key = e.reg.grants(e.a).find((g) => g.level === 'auto')!.grant_key;
    e.reg.revoke(e.a, key);
    expect('ask' in s.gate('mcp__github__merge_pull_request', { n: 5 })).toBe(true);
    // 감사 기록에 토큰 없음
    expect(JSON.stringify(e.store.db.prepare('SELECT * FROM mcp_calls').all())).not.toContain(TOKEN_A);
  });

  it('총괄: 읽기 자동, 쓰기는 매번 허락(기록·자동 승인 없음) · 「총괄도 사용」을 끄면 넣지 않음', async () => {
    const e = env();
    const c = e.reg.create({ service: 'slack' });
    await e.reg.setSecret(c.id, 'xoxp-123456789012-abc');
    e.reg.setOrg(e.a, c.id, {});
    const w = { orgId: e.a, teamId: null, who: 'po' as const };
    const s = await e.reg.forSession(w, () => 'write');
    expect(s.gate('mcp__slack__search_messages', {})).toEqual({ allow: true });
    const p = e.approvals.wait(w, (s.gate('mcp__slack__send_message', { text: 'hi' }) as { ask: never }).ask);
    e.approvals.answer(p.id, 'once', '사용자');
    expect(await p.done).toBe('allow');
    // 총괄의 「이번만」은 기록하지 않는다(다음 작업에선 다시 묻는다)
    expect(e.reg.grants(e.a)).toHaveLength(0);
    const s2 = await e.reg.forSession(w, () => 'write');
    expect('ask' in s2.gate('mcp__slack__send_message', { text: 'again' })).toBe(true);
    e.reg.setOrg(e.a, c.id, { po_enabled: false });
    expect(Object.keys((await e.reg.forSession(w, () => 'write')).servers)).toHaveLength(0);
  });

  it('도구 분류와 비밀 가리기', () => {
    expect(classifyTool('github', 'get_issue')).toBe('read');
    expect(classifyTool('github', 'create_issue')).toBe('write');
    expect(classifyTool('github', 'merge_pull_request')).toBe('danger');
    expect(classifyTool('make', 'run_scenario')).toBe('danger');
    expect(classifyTool('custom', 'whatever')).toBe('write');
    expect(redact(`{"token":"abc","q":"${TOKEN_A}"}`)).not.toContain('abc');
    expect(redact(TOKEN_A)).toBe('***');
  });

  it('팀 세션: 쓰기 도구는 팀 승인 카드(질문)를 띄우고 사람이 답할 때까지 기다린다 → 승인되면 이어서', async () => {
    const e = env();
    const c = e.reg.create({ service: 'github' });
    await e.reg.setSecret(c.id, TOKEN_A);
    e.reg.setOrg(e.a, c.id, {});
    const repo = makeRepo();
    const project = e.store.insertProject({ name: 'demo', path: repo, base_ref: 'main', deps_strategy: 'none', heavy_patterns: DEFAULT_HEAVY, blocked_patterns: DEFAULT_BLOCKED, memory_paths: [], default_template_id: 'tpl-ops' });
    const seen: { servers: string[]; results: string[] } = { servers: [], results: [] };
    const runner: TurnRunner = {
      async runTurn(spec: TurnSpec, h: TurnHandle): Promise<TurnResult> {
        seen.servers = Object.keys(spec.mcpServers ?? {});
        const sig = new AbortController().signal;
        const r1 = await spec.mcpGate!('mcp__github__create_issue', { title: 'bug' }, sig);
        seen.results.push(r1.allow ? 'allow' : 'deny');
        const r2 = await spec.mcpGate!('mcp__github__create_issue', { title: 'bug2' }, sig);
        seen.results.push(r2.allow ? 'allow' : 'deny');
        (spec.toolsImpl as TeamTools).report('done', '이슈 2개 만듦');
        void h;
        return { ok: true, subtype: 'success', text: '', costUsd: 0, sessionId: 's', interrupted: false, error: null, contextTokens: 10 };
      },
    };
    const orch = new Orchestrator({ cfg: e.cfg, store: e.store, runner, slots: new HeavySlots(2), notifier: new NullNotifier(), mcp: { reg: e.reg, approvals: e.approvals } });
    const roles = e.store.getTemplate('tpl-ops')!.roles.map((r) => (r.key === 'pm' ? { ...r, connections: { github: 'write' as const } } : r));
    const team = orch.createStanding({ org_id: e.a, name: 'ops', project_id: project.id, template_id: null, roles, brief: 'x' });
    orch.message(team.id, '이슈 만들어', 'user');
    const t0 = Date.now();
    while (!e.store.getTeam(team.id)!.question && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 20));
    const q = JSON.parse(e.store.getTeam(team.id)!.question!);
    expect(q.kind).toBe('mcp');
    expect(e.store.getTeam(team.id)!.state).toBe('waiting_human');
    expect(seen.servers).toContain('github');
    orch.answer(team.id, '승인');
    await orch.idle();
    expect(seen.results).toEqual(['allow', 'allow']); // 두 번째는 처음 1회 허락으로 자동
    // 승인 답은 「지시」로 치지 않는다(마지막 지시한 쪽 유지)
    const last = e.store.db.prepare("SELECT kind FROM messages WHERE team_id = ? AND from_label = '사용자' ORDER BY id DESC LIMIT 1").get(team.id) as { kind: string };
    expect(last.kind).toBe('approval');
  });
});

describe('로그인(OAuth) 토큰 신선도', () => {
  it('직접 넣은 토큰은 그대로 · 로그인 토큰은 만료 전이면 그대로, 만료 + refresh 없음이면 false', async () => {
    const { ensureFresh } = await import('../server/mcp/oauth.ts');
    const s = memorySecrets();
    const p = { connId: 'c1', serverUrl: 'https://example.invalid/mcp', redirect: 'http://127.0.0.1/cb', appClient: false };
    expect(await ensureFresh(s, p)).toBe(false);
    await s.set('c1', 'tok');
    expect(await ensureFresh(s, p)).toBe(true);
    await s.set('c1:oauth', JSON.stringify({ access_token: 'tok', token_type: 'bearer', expires_at: Date.now() + 3600_000 }));
    expect(await ensureFresh(s, p)).toBe(true);
    await s.set('c1:oauth', JSON.stringify({ access_token: 'tok', token_type: 'bearer', expires_at: Date.now() - 1000 }));
    expect(await ensureFresh(s, p)).toBe(false);
  });
});

describe('브라우저(1-c)', () => {
  it('바꾸는 행동 판정: 조회 자동 · 보내기·저장은 쓰기 · 결제·삭제·업로드·스크립트는 위험 · 애매한 버튼은 승인 · 비밀번호 칸·막은 사이트는 거절', async () => {
    const { classifyBrowser, matchDomain } = await import('../server/mcp/browser.ts');
    const cfg = { allowed: [], blocked: ['bank.example.com'] };
    expect(classifyBrowser('browser_navigate', { url: 'https://admin.shop.com/orders' }, cfg).cls).toBe('read');
    expect(classifyBrowser('browser_navigate', { url: 'https://bank.example.com/' }, cfg).deny).toBeTruthy();
    expect(classifyBrowser('browser_navigate', { url: 'https://x.com' }, { allowed: ['shop.com'], blocked: [] }).deny).toBeTruthy();
    expect(classifyBrowser('browser_snapshot', {}, cfg).cls).toBe('read');
    expect(classifyBrowser('browser_click', { element: '주문 검색 링크' }, cfg).cls).toBe('read');
    expect(classifyBrowser('browser_click', { element: '메일 보내기 버튼' }, cfg).cls).toBe('write');
    expect(classifyBrowser('browser_click', { element: '결제하기 button' }, cfg).cls).toBe('danger');
    expect(classifyBrowser('browser_click', { element: 'Delete account' }, cfg).cls).toBe('danger');
    expect(classifyBrowser('browser_click', { element: 'OK button' }, cfg).cls).toBe('write');
    expect(classifyBrowser('browser_type', { element: '비밀번호 입력', text: 'x' }, cfg).deny).toBeTruthy();
    expect(classifyBrowser('browser_fill_form', { fields: [{ name: 'Password', value: 'x' }] }, cfg).deny).toBeTruthy();
    expect(classifyBrowser('browser_type', { element: '검색어', text: 'a', submit: true }, cfg).cls).toBe('write');
    expect(classifyBrowser('browser_file_upload', {}, cfg).cls).toBe('danger');
    expect(classifyBrowser('browser_evaluate', {}, cfg).cls).toBe('danger');
    expect(matchDomain('admin.shop.com', 'shop.com')).toBe(true);
    expect(matchDomain('evilshop.com', 'shop.com')).toBe(false);
  });

  it('조직 브라우저를 켠 조직만 세션에 넣고, 쓰기는 「도메인·행동」 단위로 처음 1회 허락 · 위험은 매번 + 스크린샷', async () => {
    const e = env();
    let shots = 0;
    let used = 0;
    let other = false;
    const cfgs: Record<string, object> = { [e.a]: { enabled: true, mode: 'dedicated', headless: true, chromeProfile: null, allowed: [], blocked: [], po: true } };
    e.reg.browser = {
      config: (org: string) => ({ enabled: false, mode: 'dedicated', headless: false, chromeProfile: null, allowed: [], blocked: [], po: true, ...(cfgs[org] ?? {}) }),
      ensure: async () => 'http://127.0.0.1:1/mcp',
      acquire: async () => ({ ok: true }),
      use: async () => { used++; },
      waitingOther: () => other, heldOf: () => [], status: () => ({ running: false, url: null }),
      screenshot: async () => { shots++; return 'approve-1.png'; },
    } as never;
    const w = { orgId: e.a, teamId: 't1', who: 'team' as const };
    const s = await e.reg.forSession(w, () => 'write');
    expect(s.servers.browser).toMatchObject({ type: 'http' });
    expect(s.note).toContain('browser: true');
    expect(Object.keys((await e.reg.forSession({ orgId: e.b, teamId: 't2', who: 'team' }, () => 'write')).servers)).not.toContain('browser');
    expect(s.gate('mcp__browser__browser_navigate', { url: 'https://admin.shop.com/' })).toEqual({ allow: true });
    const g = s.gate('mcp__browser__browser_click', { element: '보내기 버튼' });
    expect('ask' in g && g.ask.grantKey).toBe('browser:admin.shop.com:click:보내기');
    expect(await (g as { ask: { shot: () => Promise<string> } }).ask.shot()).toBe('approve-1.png');
    const p = e.approvals.wait(w, (g as { ask: never }).ask);
    e.approvals.answer(p.id, 'allow', '사용자');
    expect(s.gate('mcp__browser__browser_click', { element: '보내기 버튼' })).toEqual({ allow: true });
    // 사용자의 Chrome 을 빌려 쓰는 방식에서는 Hivelane 화면을 열 수 없다(다른 포트의 개발 서버는 된다)
    const was = { ...cfgs[e.a] }; const px = e.reg.proxy;
    e.reg.proxy = { base: 'http://127.0.0.1:4310', secret: 's' };
    e.store.setKv('public_url', 'https://mac.tail1.ts.net');
    cfgs[e.a] = { ...was, mode: 'chrome' };
    for (const url of ['http://127.0.0.1:4310/', 'http://localhost:4312/#home', 'https://mac.tail1.ts.net/']) expect(s.gate('mcp__browser__browser_navigate', { url }), url).toMatchObject({ allow: false });
    expect(s.gate('mcp__browser__browser_navigate', { url: 'http://localhost:43100/' })).toEqual({ allow: true });
    cfgs[e.a] = was; e.reg.proxy = px;
    // 다른 사이트에선 다시 묻는다
    s.gate('mcp__browser__browser_navigate', { url: 'https://mail.example.org/' });
    expect('ask' in s.gate('mcp__browser__browser_click', { element: '보내기 버튼' })).toBe(true);
    expect('ask' in s.gate('mcp__browser__browser_click', { element: '결제하기' })).toBe(true);
    expect(shots).toBe(1);
    // 도구를 쓰기 직전마다 창 유지 연결을 붙인다
    expect(await s.before!('mcp__browser__browser_navigate', new AbortController().signal)).toBeNull();
    expect(used).toBe(1);
    // 다른 쪽이 로그인을 기다리면 그 탭을 덮어쓰지 못하고, 새 탭을 연 뒤엔 쓸 수 있다
    other = true;
    expect(s.gate('mcp__browser__browser_navigate', { url: 'https://a.com/' })).toMatchObject({ allow: false });
    expect(s.gate('mcp__browser__browser_tabs', { action: 'new' })).toEqual({ allow: true });
    expect(s.gate('mcp__browser__browser_navigate', { url: 'https://a.com/' })).toEqual({ allow: true });
    // 창 숨기기가 켜진 조직은 로그인 부탁 방법을 따로 안내한다
    expect(s.note).toContain('맥에 저절로 뜨고, 끝나면 다시 숨는다');
    // 읽기만 역할은 바꾸는 행동 거절
    const ro = await e.reg.forSession(w, () => 'read');
    expect(ro.gate('mcp__browser__browser_click', { element: '저장' })).toMatchObject({ allow: false });
  });

  it('조직 브라우저 차례: 다른 팀이 쓰는 중이면 기다리고, 오래 쓰지 않으면 넘겨받는다', async () => {
    const { BrowserHub } = await import('../server/mcp/browser.ts');
    const e = env();
    const hub = new BrowserHub(e.store, tmp());
    expect(await hub.acquire(e.a, 't1')).toEqual({ ok: true });
    expect(await hub.acquire(e.a, 't1')).toEqual({ ok: true });
    const ac = new AbortController();
    const waiting = hub.acquire(e.a, 't2', ac.signal);
    setTimeout(() => hub.unlock(e.a, 't1'), 100);
    expect(await waiting).toEqual({ ok: true });
    expect(hub.lockOf(e.a)?.holder).toBe('t2');
  });
});

describe('로그인 우선 연결', () => {
  it('gh auth status 에서 계정·활성·권한 범위만 읽는다(토큰은 안 읽음)', async () => {
    const { parseGhStatus } = await import('../server/mcp/gh.ts');
    const out = `github.com\n  ✓ Logged in to github.com account alice (keyring)\n  - Active account: true\n  - Git operations protocol: https\n  - Token: gho_************************************\n  - Token scopes: 'gist', 'read:org', 'repo'\n\n  ✓ Logged in to github.com account bob (keyring)\n  - Active account: false\n  - Token scopes: 'repo', 'workflow'\n`;
    const a = parseGhStatus(out);
    expect(a).toEqual([{ login: 'alice', active: true, scopes: ['gist', 'read:org', 'repo'] }, { login: 'bob', active: false, scopes: ['repo', 'workflow'] }]);
    expect(JSON.stringify(a)).not.toContain('gho_');
  });

  it('직접 추가한 주소: 인증 없이 되면 none, 401 인데 로그인 정보가 없으면 토큰으로', async () => {
    const { detectAuth } = await import('../server/mcp/oauth.ts');
    const { createServer } = await import('node:http');
    const srv = createServer((req, res) => {
      if (req.url?.startsWith('/open')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"jsonrpc":"2.0","id":1,"result":{}}'); return; }
      res.writeHead(401); res.end();
    });
    await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', () => ok()));
    const port = (srv.address() as { port: number }).port;
    expect(await detectAuth(`http://127.0.0.1:${port}/open`)).toBe('none');
    expect(['token', 'unknown']).toContain(await detectAuth(`http://127.0.0.1:${port}/locked`));
    srv.close();
  });

  it('로그인을 지원하지 않는 연결에 로그인을 시작하면 거절', async () => {
    const e = env();
    const c = e.reg.create({ service: 'github' });
    await expect(e.reg.login(c.id)).rejects.toThrow();
  });
});


describe('허락 카드 선택지', () => {
  async function setup() {
    const e = env();
    const c = e.reg.create({ service: 'make' });
    await e.reg.setSecret(c.id, 'tok');
    e.reg.setOrg(e.a, c.id, {});
    e.reg.setOrg(e.b, c.id, {});
    return { e, c };
  }
  const ask = (g: unknown) => (g as { ask: never }).ask;

  it('같은 작업(턴) 안에서 허락한 도구는 다시 묻지 않고, 「이 작업 동안」은 그 연결의 쓰기 전부(위험 제외) · 다음 작업은 다시 묻는다', async () => {
    const { e } = await setup();
    const w = { orgId: e.a, teamId: null, who: 'po' as const };
    const s = await e.reg.forSession(w, () => 'write');
    const p = e.approvals.wait(w, ask(s.gate('mcp__make__scenarios_update', { id: 1 })));
    expect(e.approvals.get(p.id)!.options).toEqual(['once', 'session', 'tool', 'conn', 'deny', 'deny_tool']);
    e.approvals.answer(p.id, 'once', '사용자');
    expect(s.gate('mcp__make__scenarios_update', { id: 2 })).toEqual({ allow: true });
    expect('ask' in s.gate('mcp__make__hooks_create', {})).toBe(true);
    const p2 = e.approvals.wait(w, ask(s.gate('mcp__make__hooks_create', {})));
    e.approvals.answer(p2.id, 'session', '사용자');
    expect(s.gate('mcp__make__folders_create', {})).toEqual({ allow: true });
    expect('ask' in s.gate('mcp__make__scenarios_run', {})).toBe(true); // 위험은 그대로
    const next = await e.reg.forSession(w, () => 'write');
    expect('ask' in next.gate('mcp__make__scenarios_update', {})).toBe(true);
  });

  it('「이 도구 항상」·「이 연결 전체 항상」(위험 제외)·「이 도구 항상 거절」은 조직별로 저장되고 되돌릴 수 있다', async () => {
    const { e, c } = await setup();
    const wa = { orgId: e.a, teamId: null, who: 'po' as const };
    const sa = await e.reg.forSession(wa, () => 'write');
    let p = e.approvals.wait(wa, ask(sa.gate('mcp__make__scenarios_update', {})));
    e.approvals.answer(p.id, 'tool', '사용자');
    p = e.approvals.wait(wa, ask(sa.gate('mcp__make__hooks_create', {})));
    e.approvals.answer(p.id, 'conn', '사용자');
    p = e.approvals.wait(wa, ask(sa.gate('mcp__make__keys_delete', {})));
    expect(e.approvals.get(p.id)!.options).toEqual(['once', 'tool', 'deny', 'deny_tool']); // 위험 카드
    e.approvals.answer(p.id, 'deny_tool', '사용자');
    expect(await p.done).toBe('deny');
    const fresh = await e.reg.forSession(wa, () => 'write');
    expect(fresh.gate('mcp__make__scenarios_update', {})).toEqual({ allow: true });
    expect(fresh.gate('mcp__make__data-stores_create', {})).toEqual({ allow: true }); // 연결 전체(위험 아님)
    expect('ask' in fresh.gate('mcp__make__scenarios_run', {})).toBe(true); // 연결 전체여도 위험은 묻는다
    expect(fresh.gate('mcp__make__keys_delete', {})).toMatchObject({ allow: false });
    // 다른 조직엔 적용 안 됨
    const sb = await e.reg.forSession({ orgId: e.b, teamId: null, who: 'po' }, () => 'write');
    expect('ask' in sb.gate('mcp__make__scenarios_update', {})).toBe(true);
    // 되돌리기
    e.reg.revoke(e.a, `${c.id}:*`);
    expect('ask' in (await e.reg.forSession(wa, () => 'write')).gate('mcp__make__data-stores_create', {})).toBe(true);
    expect(e.reg.grants(e.a).map((g) => g.level).sort()).toEqual(['auto', 'deny']);
  });

  it('위험 항목은 「이 도구 항상 허락」만 따로 가능', async () => {
    const { e } = await setup();
    const w = { orgId: e.a, teamId: 't', who: 'team' as const };
    const s = await e.reg.forSession(w, () => 'write');
    const p = e.approvals.wait(w, ask(s.gate('mcp__make__scenarios_run', {})));
    e.approvals.answer(p.id, 'conn', '사용자'); // 위험엔 연결 전체가 없다 → 이번만
    expect(e.reg.grants(e.a)).toHaveLength(0);
    const p2 = e.approvals.wait(w, ask(s.gate('mcp__make__scenarios_run', {})));
    e.approvals.answer(p2.id, 'tool', '사용자');
    expect(s.gate('mcp__make__scenarios_run', {})).toEqual({ allow: true });
  });
});

describe('토큰: 로컬 프록시가 요청마다 최신 토큰 · 401 이면 갱신 재시도 · 실패면 만료', () => {
  it('세션에는 토큰 대신 프록시 주소 · 토큰이 바뀌면 떠 있는 세션도 새 토큰 · 갱신 못 하면 만료 + 알림 + 안내', async () => {
    const e = env();
    const expired: string[] = [];
    e.reg.proxy = { base: 'http://127.0.0.1:4310', secret: 'sec' };
    e.reg.onExpired = (c) => expired.push(c.label);
    const c = e.reg.create({ service: 'make', label: 'Make' });
    await e.reg.setSecret(c.id, 'old');
    e.reg.setOrg(e.a, c.id, {});
    const s = await e.reg.forSession({ orgId: e.a, teamId: null, who: 'po' }, () => 'write');
    const cfg = s.servers.make as { url: string; headers: Record<string, string> };
    expect(cfg.url).toBe(`http://127.0.0.1:4310/mcp-proxy/${c.id}`);
    expect(JSON.stringify(cfg)).not.toContain('old');
    expect(e.reg.proxyOk('sec')).toBe(true);
    expect(e.reg.proxyOk('x')).toBe(false);
    expect((await e.reg.upstream(c.id))!.auth).toBe('Bearer old');
    await e.reg.setSecret(c.id, 'new'); // 재로그인
    expect((await e.reg.upstream(c.id))!.auth).toBe('Bearer new');
    // 갱신 토큰 없이 401 → 만료
    expect(await e.reg.retryAuth(c.id)).toBe(false);
    expect(e.reg.get(c.id)!.status).toBe('expired');
    expect(expired).toEqual(['Make']);
    const note = await s.after!('mcp__make__scenarios_update', 'MCP server "make" rejected the Authorization header');
    expect(note).toContain('설정 › 연결');
    // 만료 연결은 다음 세션에 넣지 않고 안내만
    const s2 = await e.reg.forSession({ orgId: e.a, teamId: null, who: 'po' }, () => 'write');
    expect(s2.servers.make).toBeUndefined();
    expect(s2.note).toContain('만료된 연결: Make');
  });

  it('프록시 경로: 비밀 헤더 없으면 403 · 원격 포트 403 · 401 이면 갱신 실패로 만료 응답', async () => {
    const { createServer } = await import('node:http');
    const hits: string[] = [];
    const up = createServer((req, res) => { hits.push(req.headers.authorization ?? ''); if (req.headers.authorization === 'Bearer good') { res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 's1' }); res.end('{"jsonrpc":"2.0","id":1,"result":{}}'); } else { res.writeHead(401); res.end(); } });
    await new Promise<void>((ok) => up.listen(0, '127.0.0.1', () => ok()));
    const port = (up.address() as { port: number }).port;
    const { createApp } = await import('../server/http/app.ts');
    const { Engine } = await import('../server/po/engine.ts');
    const { PoHub } = await import('../server/po/hub.ts');
    const { Search } = await import('../server/search/index.ts');
    const e = env();
    e.reg.proxy = { base: 'http://127.0.0.1:4310', secret: 'sec' };
    const c = e.reg.create({ service: 'custom', url: `http://127.0.0.1:${port}/mcp` });
    e.store.db.prepare("UPDATE mcp_connections SET auth = 'token' WHERE id = ?").run(c.id);
    await e.reg.setSecret(c.id, 'good');
    const runner: TurnRunner = { runTurn: async () => ({ ok: true, subtype: 'success', text: '-', costUsd: 0, sessionId: 's', interrupted: false, error: null, contextTokens: 0 }) };
    const notifier = new NullNotifier();
    const orch = new Orchestrator({ cfg: e.cfg, store: e.store, runner, slots: new HeavySlots(1), notifier });
    const engine = new Engine({ store: e.store, orch, slots: new HeavySlots(1), sampler: { cpu: () => 10, mem: async () => 30, procs: async () => [] } });
    const po = new PoHub({ cfg: e.cfg, store: e.store, runner, orch, search: new Search(e.store), notifier });
    const app = createApp({ human: async () => null, session: async () => null, cfg: e.cfg, store: e.store, orch, engine, po, search: new Search(e.store), notifier, mcp: { reg: e.reg, approvals: e.approvals } });
    const call = (secret: string | null, localPort = e.cfg.port) => app.request(`/mcp-proxy/${c.id}`, { method: 'POST', headers: { host: `127.0.0.1:${e.cfg.port}`, 'content-type': 'application/json', accept: 'application/json', ...(secret ? { 'x-hivelane-proxy': secret } : {}) }, body: '{"jsonrpc":"2.0","id":1,"method":"initialize"}' }, { incoming: { socket: { localPort, remoteAddress: '127.0.0.1' } } });
    expect((await call(null)).status).toBe(403);
    expect((await call('sec', e.cfg.remotePort)).status).toBe(403);
    const ok = await call('sec');
    expect(ok.status).toBe(200);
    expect(ok.headers.get('mcp-session-id')).toBe('s1');
    expect(hits.at(-1)).toBe('Bearer good');
    await e.reg.setSecret(c.id, 'bad'); // 토큰이 바뀜(떠 있는 세션도 다음 요청부터 새 값)
    const r = await call('sec');
    expect(r.status).toBe(401);
    expect(hits.at(-1)).toBe('Bearer bad');
    expect(e.reg.get(c.id)!.status).toBe('expired');
    up.close();
  });
});
