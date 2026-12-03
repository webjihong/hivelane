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
import { makeRepo, testEnv } from './helpers.ts';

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
    e.approvals.answer(p.id, 'auto', '사용자');
    expect(await p.done).toBe('allow');
    expect('ask' in s.gate('mcp__slack__send_message', { text: 'again' })).toBe(true);
    expect(e.reg.grants(e.a)).toHaveLength(0);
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
    const cfgs: Record<string, object> = { [e.a]: { enabled: true, mode: 'dedicated', headless: true, chromeProfile: null, allowed: [], blocked: [], po: true } };
    e.reg.browser = {
      config: (org: string) => ({ enabled: false, mode: 'dedicated', headless: false, chromeProfile: null, allowed: [], blocked: [], po: true, ...(cfgs[org] ?? {}) }),
      ensure: async () => 'http://127.0.0.1:1/mcp',
      acquire: async () => ({ ok: true }),
      screenshot: async () => { shots++; return 'approve-1.png'; },
    } as never;
    const w = { orgId: e.a, teamId: 't1', who: 'team' as const };
    const s = await e.reg.forSession(w, () => 'write');
    expect(s.servers.browser).toMatchObject({ type: 'http' });
    expect(s.note).toContain('맥에서 로그인해 주세요');
    expect(Object.keys((await e.reg.forSession({ orgId: e.b, teamId: 't2', who: 'team' }, () => 'write')).servers)).not.toContain('browser');
    expect(s.gate('mcp__browser__browser_navigate', { url: 'https://admin.shop.com/' })).toEqual({ allow: true });
    const g = s.gate('mcp__browser__browser_click', { element: '보내기 버튼' });
    expect('ask' in g && g.ask.grantKey).toBe('browser:admin.shop.com:click:보내기');
    expect(await (g as { ask: { shot: () => Promise<string> } }).ask.shot()).toBe('approve-1.png');
    const p = e.approvals.wait(w, (g as { ask: never }).ask);
    e.approvals.answer(p.id, 'allow', '사용자');
    expect(s.gate('mcp__browser__browser_click', { element: '보내기 버튼' })).toEqual({ allow: true });
    // 다른 사이트에선 다시 묻는다
    s.gate('mcp__browser__browser_navigate', { url: 'https://mail.example.org/' });
    expect('ask' in s.gate('mcp__browser__browser_click', { element: '보내기 버튼' })).toBe(true);
    expect('ask' in s.gate('mcp__browser__browser_click', { element: '결제하기' })).toBe(true);
    expect(shots).toBe(1);
    // 읽기만 역할은 바꾸는 행동 거절
    const ro = await e.reg.forSession(w, () => 'read');
    expect(ro.gate('mcp__browser__browser_click', { element: '저장' })).toMatchObject({ allow: false });
  });

  it('조직 브라우저 차례: 다른 팀이 쓰는 중이면 기다리고, 오래 쓰지 않으면 넘겨받는다', async () => {
    const { BrowserHub } = await import('../server/mcp/browser.ts');
    const e = env();
    const hub = new BrowserHub(e.store, '/tmp/hl-browser-test');
    expect(await hub.acquire(e.a, 't1')).toEqual({ ok: true });
    expect(await hub.acquire(e.a, 't1')).toEqual({ ok: true });
    const ac = new AbortController();
    const waiting = hub.acquire(e.a, 't2', ac.signal);
    setTimeout(() => hub.release(e.a, 't1'), 100);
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
