/**
 * 외부 MCP 연결 — 등록(플랫폼) · 조직별 켜기·계정 선택 · 역할 권한 · 세션 주입 · 승인 규칙 · 감사 기록.
 * 비밀값은 키체인(SecretStore)에만 두고 세션을 시작할 때 읽어 헤더로 넣는다(DB·로그·기억에 남기지 않는다).
 * 승인 규칙(설계 §9.1):
 *   팀 — read 자동 · write 는 그 항목에 「처음 1회 허락」이 있으면 자동, 없으면 카드 · danger 는 매번 카드(사용자가 「이 항목 자동 승인」을 고르면 그 항목만 자동)
 *   총괄 — read 자동 · write·danger 는 매번 카드(기록·자동 승인 없음)
 */
import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk';
import { bus } from '../bus.ts';
import { st } from '../i18n.ts';
import { logger } from '../log.ts';
import type { SecretStore } from '../backup/index.ts';
import type { Store } from '../store.ts';
import { newId, nowIso, parseJson, truncate } from '../util.ts';
import type { McpAccess, McpApprovalView, McpCatalogView, McpConnectionView, McpGrantView, McpToolClass, TemplateRole } from '../../shared/types.ts';
import { CATALOG, catalogOf, classifyTool } from './catalog.ts';
import { detectAuth, ensureFresh, finishLogin, startLogin } from './oauth.ts';
import { ghToken } from './gh.ts';
import { classifyBrowser, hostOf, type BrowserHub } from './browser.ts';

const log = logger('mcp');

interface ConnRow { id: string; service: string; label: string; transport: string; url: string | null; command: string | null; args: string; auth: string; oauth_meta: string; account_name: string | null; secret_set: number; status: string; status_note: string | null; tool_count: number | null; tools: string; checked_at: string | null; created_at: string; updated_at: string }

/** 세션에서 쓰는 MCP 서버 이름: 조직마다 서비스 하나(github·notion…), 직접 추가는 x_<id> */
export const serverKey = (c: { id: string; service: string }) => (c.service === 'custom' ? `x_${c.id.replace(/[^a-z0-9]/gi, '').slice(-8)}` : c.service);

/** 비밀번호·토큰처럼 보이는 값 가리기(감사 기록·카드 미리보기) */
export function redact(s: string): string {
  return s
    .replace(/("?(?:password|passwd|pwd|secret|token|api[_-]?key|authorization)"?\s*[:=]\s*)"[^"]*"/gi, '$1"***"')
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abposr]-[A-Za-z0-9-]{10,}|sk-[A-Za-z0-9]{20,}|secret_[A-Za-z0-9]{20,})\b/g, '***');
}

export interface Who { orgId: string; teamId: string | null; who: 'po' | 'team' }
export type GateResult = { allow: true } | { allow: false; reason: string } | { ask: { service: string; label: string; connId: string; tool: string; cls: McpToolClass; grantKey: string; preview: string; /** 브라우저: 승인 카드에 붙일 지금 화면 스크린샷(주소) */ shot?: () => Promise<string | null> } };
export interface SessionMcp {
  servers: Record<string, McpServerConfig>; allowed: string[]; note: string; gate: (tool: string, input: unknown) => GateResult;
  /** 도구 호출 전 비동기 확인(브라우저 차례 잡기) — 거절 이유 또는 null */
  before?: (tool: string, signal: AbortSignal) => Promise<string | null>;
}

/** 역할의 서비스 권한(비우면 기본: PM 은 1인 팀이면 write 아니면 read, 다른 역할 none) */
export function roleAccess(role: Pick<TemplateRole, 'key' | 'connections'> | null, service: string, solo: boolean): McpAccess {
  const set = role?.connections?.[service];
  if (set) return set;
  if (!role || role.key === 'pm') return solo ? 'write' : 'read';
  return 'none';
}

export class McpRegistry {
  /** redirect: 로그인 콜백 주소(맥 로컬) */
  /** 조직 브라우저(1-c) — 서버가 붙여 준다 */
  browser: BrowserHub | null = null;
  constructor(private store: Store, private secrets: SecretStore, private redirect = 'http://127.0.0.1:4310/api/mcp/oauth/callback') {}
  get callbackUrl(): string { return this.redirect; }

  /* ---------- 로그인(OAuth) ---------- */
  private appClient(r: ConnRow): boolean { return r.auth === 'oauth-app'; }
  /** Slack 처럼 사용자가 등록한 앱: client id(공개값은 DB 에도 표시용) · secret 은 키체인 */
  async setAppClient(id: string, clientId: string, clientSecret: string | null): Promise<void> {
    const r = this.row(id);
    if (!r) throw new Error(st('연결이 없습니다'));
    await this.secrets.set(`${id}:client`, JSON.stringify({ client_id: clientId.trim(), ...(clientSecret?.trim() ? { client_secret: clientSecret.trim() } : {}) }));
    this.store.db.prepare('UPDATE mcp_connections SET oauth_meta = ?, updated_at = ? WHERE id = ?').run(JSON.stringify({ ...parseJson<Record<string, unknown>>(r.oauth_meta, {}), client_id: clientId.trim(), app_client: true }), nowIso(), id);
    bus.changed('mcp');
  }
  /** GitHub: 이 맥의 gh CLI 로그인 토큰을 가져와 키체인에 넣는다 */
  async importGh(id: string, login: string): Promise<void> {
    const r = this.row(id);
    if (!r || r.service !== 'github') throw new Error(st('연결이 없습니다'));
    const tok = await ghToken(login);
    if (!tok) throw new Error(st('gh 에서 「{login}」 토큰을 가져오지 못했습니다. 터미널에서 gh auth login 으로 로그인했는지 확인하세요.', { login }));
    await this.setSecret(id, tok);
    this.store.db.prepare('UPDATE mcp_connections SET oauth_meta = ?, account_name = ? WHERE id = ?').run(JSON.stringify({ ...parseJson<Record<string, unknown>>(r.oauth_meta, {}), source: 'gh', login }), `@${login}`, id);
    bus.changed('mcp');
  }
  /** 직접 추가: 주소가 로그인(OAuth 동적 등록)을 지원하면 「로그인」, 아니면 토큰 */
  async detect(id: string): Promise<McpConnectionView | null> {
    const r = this.row(id);
    if (!r || r.service !== 'custom' || !r.url) return this.get(id);
    const a = await detectAuth(r.url);
    const auth = a === 'oauth' ? 'oauth' : a === 'none' ? 'none' : 'token';
    this.store.db.prepare('UPDATE mcp_connections SET auth = ?, status_note = ? WHERE id = ?').run(auth, a === 'unknown' ? st('로그인 방식을 확인하지 못해 토큰으로 둡니다') : null, id);
    bus.changed('mcp');
    return this.get(id);
  }
  /** 로그인 시작 → 브라우저로 열 주소(이미 로그인돼 있으면 null) */
  async login(id: string): Promise<string | null> {
    const r = this.row(id);
    if (!r || !r.url) throw new Error(st('연결이 없습니다'));
    if (r.auth !== 'oauth' && r.auth !== 'oauth-app') throw new Error(st('이 연결은 로그인을 지원하지 않습니다(토큰을 쓰세요)'));
    if (this.appClient(r) && !(await this.secrets.get(`${id}:client`))) throw new Error(st('먼저 앱의 Client ID·Secret 을 넣으세요(등록 안내 참고)'));
    const { url } = await startLogin(this.secrets, { connId: id, serverUrl: r.url, redirect: this.redirect, appClient: this.appClient(r) });
    if (!url) this.markLoggedIn(id);
    return url;
  }
  async loginCallback(state: string, code: string): Promise<McpConnectionView | null> {
    const id = await finishLogin(this.secrets, { state, code, redirect: this.redirect, appClientOf: (cid) => { const r = this.row(cid); return !!r && this.appClient(r); } });
    this.markLoggedIn(id);
    return this.get(id);
  }
  private markLoggedIn(id: string): void {
    this.store.db.prepare("UPDATE mcp_connections SET secret_set = 1, status = 'new', status_note = NULL, updated_at = ? WHERE id = ?").run(nowIso(), id);
    bus.changed('mcp');
  }

  /* ---------- 카탈로그·연결 ---------- */
  catalog(): McpCatalogView[] {
    return CATALOG.map((c) => ({ service: c.service, name: c.name, category: c.category, transport: c.transport, url: c.url ?? null, auth: c.auth, tokenOk: !!c.tokenOk, tokenHint: c.tokenHint ?? null, docs: c.docs, phase: c.phase }));
  }
  private row(id: string): ConnRow | undefined { return this.store.db.prepare('SELECT * FROM mcp_connections WHERE id = ?').get(id) as ConnRow | undefined; }
  private view(r: ConnRow): McpConnectionView {
    const orgs = (this.store.db.prepare('SELECT org_id, enabled, po_enabled FROM org_connections WHERE connection_id = ?').all(r.id) as { org_id: string; enabled: number; po_enabled: number }[]).map((o) => ({ org_id: o.org_id, enabled: !!o.enabled, po_enabled: !!o.po_enabled }));
    return {
      id: r.id, service: r.service, label: r.label, transport: r.transport as 'http' | 'stdio', url: r.url, command: r.command, args: parseJson<string[]>(r.args, []),
      auth: r.auth as McpConnectionView['auth'], account_name: r.account_name, secret_set: !!r.secret_set, status: r.status as McpConnectionView['status'], status_note: r.status_note,
      tools: parseJson<{ name: string; cls: McpToolClass }[]>(r.tools, []), checked_at: r.checked_at, created_at: r.created_at, orgs,
      client_id: parseJson<{ client_id?: string }>(r.oauth_meta, {}).client_id ?? null,
    };
  }
  list(): McpConnectionView[] { return (this.store.db.prepare('SELECT * FROM mcp_connections ORDER BY service, label').all() as ConnRow[]).map((r) => this.view(r)); }
  get(id: string): McpConnectionView | null { const r = this.row(id); return r ? this.view(r) : null; }

  create(p: { service: string; label?: string; url?: string | null; command?: string | null; args?: string[] }): McpConnectionView {
    const c = catalogOf(p.service);
    if (!c) throw new Error(st('알 수 없는 서비스입니다'));
    if (c.phase !== 1) throw new Error(st('아직 준비 중인 서비스입니다'));
    if (c.service === 'browser') throw new Error(st('브라우저는 조직마다 켭니다(연결 › 브라우저)'));
    const url = p.service === 'custom' ? (p.url?.trim() || null) : c.url ?? null;
    const command = p.service === 'custom' ? (p.command?.trim() || null) : null;
    if (p.service === 'custom' && !url && !command) throw new Error(st('주소(URL) 또는 실행 명령이 필요합니다'));
    if (url && !/^https?:\/\//.test(url)) throw new Error(st('주소는 http(s):// 로 시작해야 합니다'));
    const id = newId('mc');
    const ts = nowIso();
    this.store.db.prepare(`INSERT INTO mcp_connections (id, service, label, transport, url, command, args, auth, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, p.service, (p.label?.trim() || c.name).slice(0, 60), command ? 'stdio' : 'http', url, command, JSON.stringify(p.args ?? []), c.auth, ts, ts);
    bus.changed('mcp');
    return this.get(id)!;
  }
  update(id: string, p: { label?: string; account_name?: string | null }): McpConnectionView | null {
    if (!this.row(id)) return null;
    if (p.label !== undefined) this.store.db.prepare('UPDATE mcp_connections SET label = ?, updated_at = ? WHERE id = ?').run(p.label.trim().slice(0, 60) || 'MCP', nowIso(), id);
    if (p.account_name !== undefined) this.store.db.prepare('UPDATE mcp_connections SET account_name = ?, updated_at = ? WHERE id = ?').run(p.account_name, nowIso(), id);
    bus.changed('mcp');
    return this.get(id);
  }
  async remove(id: string): Promise<boolean> {
    if (!this.row(id)) return false;
    await this.secrets.del(id).catch(() => {});
    await this.secrets.del(`${id}:oauth`).catch(() => {});
    await this.secrets.del(`${id}:client`).catch(() => {});
    this.store.db.prepare('DELETE FROM org_connections WHERE connection_id = ?').run(id);
    this.store.db.prepare('DELETE FROM mcp_connections WHERE id = ?').run(id);
    bus.changed('mcp');
    return true;
  }
  /** 토큰 저장(키체인). DB 에는 「있음」만 */
  async setSecret(id: string, secret: string | null): Promise<void> {
    if (!this.row(id)) throw new Error(st('연결이 없습니다'));
    if (secret) await this.secrets.set(id, secret.trim()); else await this.secrets.del(id);
    this.store.db.prepare('UPDATE mcp_connections SET secret_set = ?, status = ?, status_note = NULL, updated_at = ? WHERE id = ?').run(secret ? 1 : 0, secret ? 'new' : 'needs-login', nowIso(), id);
    bus.changed('mcp');
  }
  setStatus(id: string, status: McpConnectionView['status'], note: string | null, tools?: { name: string; cls: McpToolClass }[], account?: string | null): void {
    this.store.db.prepare('UPDATE mcp_connections SET status = ?, status_note = ?, checked_at = ?, updated_at = ? WHERE id = ?').run(status, note ? truncate(redact(note), 300) : null, nowIso(), nowIso(), id);
    if (tools) this.store.db.prepare('UPDATE mcp_connections SET tools = ?, tool_count = ? WHERE id = ?').run(JSON.stringify(tools), tools.length, id);
    if (account !== undefined && account) this.store.db.prepare('UPDATE mcp_connections SET account_name = ? WHERE id = ?').run(account, id);
    bus.changed('mcp');
  }
  /** 연결 정의(비밀값 포함, 세션 주입·연결 시험용 · 밖으로 내보내지 않는다) */
  async config(id: string): Promise<McpServerConfig | null> {
    const r = this.row(id);
    if (!r) return null;
    // 로그인 연결은 만료가 가까우면 refresh token 으로 갱신(못 하면 「만료」 · 세션에 넣지 않음)
    if ((r.auth === 'oauth' || r.auth === 'oauth-app') && r.url && r.secret_set) {
      const fresh = await ensureFresh(this.secrets, { connId: id, serverUrl: r.url, redirect: this.redirect, appClient: this.appClient(r) });
      if (!fresh) { if (r.status !== 'expired') this.setStatus(id, 'expired', st('로그인이 만료됐습니다. 설정 › 연결에서 다시 로그인하세요.')); return null; }
    }
    const secret = r.auth === 'none' ? null : await this.secrets.get(id);
    if (r.transport === 'stdio') {
      return { type: 'stdio', command: r.command!, args: parseJson<string[]>(r.args, []), env: secret ? { MCP_TOKEN: secret } : {} };
    }
    return { type: 'http', url: r.url!, ...(secret ? { headers: { Authorization: `Bearer ${secret}` } } : {}) };
  }

  /* ---------- 조직 ---------- */
  /** 조직에 연결 켜기(서비스마다 계정 하나 — 같은 서비스의 다른 계정은 끈다) */
  setOrg(orgId: string, connId: string, p: { enabled?: boolean; po_enabled?: boolean }): void {
    const r = this.row(connId);
    if (!r) throw new Error(st('연결이 없습니다'));
    const cur = this.store.db.prepare('SELECT enabled, po_enabled FROM org_connections WHERE org_id = ? AND connection_id = ?').get(orgId, connId) as { enabled: number; po_enabled: number } | undefined;
    const enabled = p.enabled ?? (cur ? !!cur.enabled : true);
    const po = p.po_enabled ?? (cur ? !!cur.po_enabled : true);
    this.store.db.transaction(() => {
      if (enabled && r.service !== 'custom') {
        this.store.db.prepare(`UPDATE org_connections SET enabled = 0 WHERE org_id = ? AND connection_id != ? AND connection_id IN (SELECT id FROM mcp_connections WHERE service = ?)`).run(orgId, connId, r.service);
      }
      this.store.db.prepare('INSERT INTO org_connections (org_id, connection_id, enabled, po_enabled) VALUES (?, ?, ?, ?) ON CONFLICT(org_id, connection_id) DO UPDATE SET enabled = excluded.enabled, po_enabled = excluded.po_enabled').run(orgId, connId, enabled ? 1 : 0, po ? 1 : 0);
    })();
    bus.changed('mcp');
  }
  /** 조직이 켠 연결 */
  orgConnections(orgId: string): (ConnRow & { po_enabled: number })[] {
    return this.store.db.prepare('SELECT c.*, o.po_enabled FROM org_connections o JOIN mcp_connections c ON c.id = o.connection_id WHERE o.org_id = ? AND o.enabled = 1 ORDER BY c.service').all(orgId) as (ConnRow & { po_enabled: number })[];
  }

  /* ---------- 허락·자동 승인 ---------- */
  grants(orgId?: string): McpGrantView[] {
    return (orgId ? this.store.db.prepare('SELECT * FROM mcp_grants WHERE org_id = ? ORDER BY granted_at DESC').all(orgId) : this.store.db.prepare('SELECT * FROM mcp_grants ORDER BY granted_at DESC').all()) as McpGrantView[];
  }
  grant(orgId: string, key: string, level: 'first_ok' | 'auto', by: string): void {
    this.store.db.prepare('INSERT INTO mcp_grants (org_id, grant_key, level, granted_at, granted_by) VALUES (?, ?, ?, ?, ?) ON CONFLICT(org_id, grant_key) DO UPDATE SET level = excluded.level, granted_at = excluded.granted_at, granted_by = excluded.granted_by').run(orgId, key, level, nowIso(), by);
    bus.changed('mcp');
  }
  revoke(orgId: string, key: string): boolean {
    const r = this.store.db.prepare('DELETE FROM mcp_grants WHERE org_id = ? AND grant_key = ?').run(orgId, key);
    bus.changed('mcp');
    return r.changes > 0;
  }
  private grantOf(orgId: string, key: string): 'first_ok' | 'auto' | null {
    return (this.store.db.prepare('SELECT level FROM mcp_grants WHERE org_id = ? AND grant_key = ?').get(orgId, key) as { level: 'first_ok' | 'auto' } | undefined)?.level ?? null;
  }
  record(w: Who, connId: string | null, tool: string, cls: McpToolClass, decision: string, input: unknown): void {
    this.store.db.prepare('INSERT INTO mcp_calls (org_id, team_id, who, connection_id, tool, cls, decision, args_preview, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(w.orgId, w.teamId, w.who, connId, tool, cls, decision, truncate(redact(JSON.stringify(input ?? {})), 200), nowIso());
  }

  /**
   * 세션에 넣을 외부 MCP — 조직이 켠 연결 ∩ (팀이면 역할 권한 ≠ none · 총괄이면 「총괄도 사용」).
   * 토큰은 지금 키체인에서 읽는다. gate 는 PreToolUse 에서 도구마다 부른다.
   */
  async forSession(w: Who, access: (service: string) => McpAccess): Promise<SessionMcp> {
    const servers: Record<string, McpServerConfig> = {};
    const allowed: string[] = [];
    const byKey = new Map<string, { row: ConnRow; access: McpAccess }>();
    for (const c of this.orgConnections(w.orgId)) {
      const a: McpAccess = w.who === 'po' ? (c.po_enabled ? 'write' : 'none') : access(c.service);
      if (a === 'none') continue;
      if (c.auth !== 'none' && !c.secret_set) continue;
      const cfg = await this.config(c.id).catch((e) => { log.warn(`연결 설정 읽기 실패 ${c.id}`, e); return null; });
      if (!cfg) continue;
      const key = serverKey(c);
      servers[key] = cfg;
      allowed.push(`mcp__${key}`);
      byKey.set(key, { row: c, access: a });
    }
    const names = [...byKey.values()].map((v) => `${v.row.label}(${v.row.service}${v.access === 'read' ? ', 읽기만' : ''})`);
    // 브라우저(조직이 켰고, 팀이면 역할 권한 · 총괄이면 「총괄도」)
    const bcfg = this.browser?.config(w.orgId);
    let browserAccess: McpAccess = 'none';
    if (this.browser && bcfg?.enabled) {
      browserAccess = w.who === 'po' ? (bcfg.po ? 'write' : 'none') : access('browser');
      if (browserAccess !== 'none') {
        const url = await this.browser.ensure(w.orgId).catch((e) => { log.warn('브라우저 서버 실패', e instanceof Error ? e.message : String(e)); return null; });
        if (url) { servers.browser = { type: 'http', url }; allowed.push('mcp__browser'); names.push(`${st('브라우저')}(${bcfg.mode === 'chrome' ? st('지금 쓰는 Chrome') : st('전용 브라우저')}${browserAccess === 'read' ? ', 읽기만' : ''})`); } else browserAccess = 'none';
      }
    }
    const note = names.length
      ? `\n\n## 외부 연결(이 조직)\n- 쓸 수 있는 연결: ${names.join(', ')}. 도구 이름은 mcp__<연결>__<도구>.\n- 읽기는 바로 된다. 보내기·만들기·고치기 같은 쓰기는 사람 승인 카드를 거칠 수 있다(승인될 때까지 기다린다). 거절되면 다른 방법을 찾거나 사람에게 묻는다.\n- 이 연결은 이 조직 계정이다. 다른 조직의 일에 쓰지 않는다. 토큰·비밀번호를 대화나 보고에 쓰지 않는다.${browserAccess !== 'none' ? `\n- 브라우저(mcp__browser__*)는 맥에서 돈다. API·연결이 있으면 그것을 먼저 쓰고, 없을 때 브라우저를 쓴다. 비밀번호·인증번호는 입력하지 않는다. 로그인·2단계 인증·캡차가 나오면 ask_human 으로 「맥에서 로그인해 주세요(사이트·이유)」라고 부탁하고 기다린다. 캡차를 풀거나 우회하지 않는다. 보내기·저장·제출·결제·삭제는 승인 카드를 거친다. 여러 팀이 같은 브라우저를 쓰므로 일이 끝나면 쓰던 탭을 닫는다.` : ''}`
      : '';
    const lastUrl = { v: '' };
    const holder = w.teamId ?? 'po';
    const gate = (tool: string, input: unknown): GateResult => (tool.startsWith('mcp__browser__') ? this.gateBrowser(w, browserAccess, tool.slice('mcp__browser__'.length), input, lastUrl) : this.gate(w, byKey, tool, input));
    const before = async (tool: string, signal: AbortSignal): Promise<string | null> => {
      if (!tool.startsWith('mcp__browser__') || !this.browser) return null;
      const r = await this.browser.acquire(w.orgId, holder, signal);
      return r.ok ? null : r.reason;
    };
    return { servers, allowed, note, gate, before };
  }

  private gateBrowser(w: Who, access: McpAccess, name: string, input: unknown, lastUrl: { v: string }): GateResult {
    if (access === 'none' || !this.browser) return { allow: false, reason: st('이 세션에 없는 연결입니다: {key}', { key: 'browser' }) };
    const a = classifyBrowser(name, input as Record<string, unknown>, this.browser.config(w.orgId));
    if (a.deny) { this.record(w, 'browser', name, a.cls, 'denied', input); return { allow: false, reason: a.deny }; }
    if (a.url) lastUrl.v = a.url;
    if (a.cls === 'read') { this.record(w, 'browser', name, a.cls, 'auto', input); return { allow: true }; }
    if (access === 'read') { this.record(w, 'browser', name, a.cls, 'denied-role', input); return { allow: false, reason: st('이 역할은 「{label}」 연결을 읽기만 할 수 있습니다. 쓰기는 쓰기 권한이 있는 역할에 맡기거나 사람에게 부탁하세요.', { label: st('브라우저') }) }; }
    const host = hostOf(lastUrl.v) ?? '-';
    const grantKey = `browser:${host}:${a.kind}`;
    if (w.who === 'team') {
      const g = this.grantOf(w.orgId, grantKey);
      if (a.cls === 'write' && g) { this.record(w, 'browser', name, a.cls, 'auto-first', input); return { allow: true }; }
      if (a.cls === 'danger' && g === 'auto') { this.record(w, 'browser', name, a.cls, 'auto-item', input); return { allow: true }; }
    }
    const hub = this.browser;
    const preview = truncate(redact(`${host} · ${a.kind}\n${JSON.stringify(input ?? {})}`), 600);
    return { ask: { service: 'browser', label: `${st('브라우저')} · ${host}`, connId: 'browser', tool: name, cls: a.cls, grantKey, preview, shot: () => hub.screenshot(w.orgId) } };
  }

  private gate(w: Who, byKey: Map<string, { row: ConnRow; access: McpAccess }>, tool: string, input: unknown): GateResult {
    const m = tool.match(/^mcp__(.+?)__(.+)$/);
    if (!m) return { allow: true };
    const key = m[1]!;
    if (key === 'hivelane') return { allow: true };
    const hit = byKey.get(key);
    if (!hit) return { allow: false, reason: st('이 세션에 없는 연결입니다: {key}', { key }) };
    const name = m[2]!;
    const known = parseJson<{ name: string; cls: McpToolClass }[]>(hit.row.tools, []).find((t) => t.name === name)?.cls;
    const cls = known ?? classifyTool(hit.row.service, name);
    const grantKey = `${hit.row.id}:${name}`;
    const preview = truncate(redact(JSON.stringify(input ?? {})), 600);
    if (cls === 'read') { this.record(w, hit.row.id, name, cls, 'auto', input); return { allow: true }; }
    if (hit.access === 'read') { this.record(w, hit.row.id, name, cls, 'denied-role', input); return { allow: false, reason: st('이 역할은 「{label}」 연결을 읽기만 할 수 있습니다. 쓰기는 쓰기 권한이 있는 역할에 맡기거나 사람에게 부탁하세요.', { label: hit.row.label }) }; }
    if (w.who === 'team') {
      const g = this.grantOf(w.orgId, grantKey);
      if (cls === 'write' && g) { this.record(w, hit.row.id, name, cls, 'auto-first', input); return { allow: true }; }
      if (cls === 'danger' && g === 'auto') { this.record(w, hit.row.id, name, cls, 'auto-item', input); return { allow: true }; }
    }
    return { ask: { service: hit.row.service, label: hit.row.label, connId: hit.row.id, tool: name, cls, grantKey, preview } };
  }
}

/* ---------- 기다리는 승인(팀 카드·총괄 대화 카드) ---------- */
export type ApprovalChoice = 'allow' | 'deny' | 'auto';
interface Pending { view: McpApprovalView; grantKey: string; resolve: (c: ApprovalChoice) => void }

export class McpApprovals {
  private pending = new Map<string, Pending>();
  constructor(private reg: McpRegistry) {}
  list(orgId?: string): McpApprovalView[] { return [...this.pending.values()].map((p) => p.view).filter((v) => !orgId || v.org_id === orgId); }
  get(id: string): McpApprovalView | null { return this.pending.get(id)?.view ?? null; }
  /** 승인을 기다린다. 결과에 따라 허락 기록(팀 write = 처음 1회 허락, danger + auto = 그 항목만 자동) */
  wait(w: Who, ask: Extract<GateResult, { ask: unknown }>['ask'], signal?: AbortSignal): { id: string; done: Promise<ApprovalChoice> } {
    const id = newId('ma');
    const view: McpApprovalView = { id, org_id: w.orgId, team_id: w.teamId, who: w.who, service: ask.service, label: ask.label, tool: ask.tool, cls: ask.cls, preview: ask.preview, created_at: nowIso() };
    const done = new Promise<ApprovalChoice>((resolve) => {
      this.pending.set(id, { view, grantKey: ask.grantKey, resolve });
      signal?.addEventListener('abort', () => { if (this.pending.has(id)) { this.pending.delete(id); bus.changed('mcp'); resolve('deny'); } }, { once: true });
    });
    bus.changed('mcp');
    return { id, done };
  }
  answer(id: string, choice: ApprovalChoice, by: string): McpApprovalView | null {
    const p = this.pending.get(id);
    if (!p) return null;
    this.pending.delete(id);
    const v = p.view;
    // 총괄은 매번 — 기록하지 않는다
    if (v.who === 'team' && choice !== 'deny') {
      if (v.cls === 'write') this.reg.grant(v.org_id, p.grantKey, 'first_ok', by);
      else if (v.cls === 'danger' && choice === 'auto') this.reg.grant(v.org_id, p.grantKey, 'auto', by);
    }
    this.reg.record({ orgId: v.org_id, teamId: v.team_id, who: v.who }, p.grantKey.split(':')[0] ?? null, v.tool, v.cls, choice === 'deny' ? 'denied' : choice === 'auto' ? 'approved-auto' : 'approved', { preview: v.preview });
    p.resolve(choice === 'auto' && (v.who === 'po' || v.cls !== 'danger') ? 'allow' : choice);
    bus.changed('mcp');
    return v;
  }
}
