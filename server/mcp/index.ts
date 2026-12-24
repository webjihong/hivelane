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
import { siteOf } from '../../shared/site.ts';
import { argKey, here, look, newLink, readOnlyRun, staysOnSite, type Link, type Look } from './browserLook.ts';
import { moneyTool } from '../teams/moneyAct.ts';
import { moneyBrowser, isMoneyButton, logSuper, moneyWhy, superOf } from '../teams/superPerm.ts';
import { detectAuth, ensureFresh, finishLogin, refreshNow, startLogin } from './oauth.ts';

/** 도구 결과의 인증 실패 표시 */
const AUTH_FAIL = /(rejected the authorization header|\b401\b|unauthori[sz]ed|invalid[_ ]token|token (has )?expired|expired token|authentication required)/i;
import { ghToken } from './gh.ts';
import type { WinInfo } from './chromeHide.ts';
import { classifyBrowser, hostOf, siteRule, type BrowserHub } from './browser.ts';
import { caiServer, classifyCai, type ClaudeAiDirectory } from './claudeai.ts';

const log = logger('mcp');

interface ConnRow { id: string; service: string; label: string; transport: string; url: string | null; command: string | null; args: string; auth: string; oauth_meta: string; account_name: string | null; secret_set: number; status: string; status_note: string | null; tool_count: number | null; tools: string; checked_at: string | null; created_at: string; updated_at: string }

/** 세션에서 쓰는 MCP 서버 이름: 조직마다 서비스 하나(github·notion…), 직접 추가는 x_<id> */
export const serverKey = (c: { id: string; service: string }) => (c.service === 'custom' ? `x_${c.id.replace(/[^a-z0-9]/gi, '').slice(-8)}` : c.service);

/** 비밀번호·토큰처럼 보이는 값 가리기(감사 기록·카드 미리보기) */
export function redact(s: string): string {
  return s
    .replace(/("?(?:password|passwd|pwd|secret|token|api[_-]?key|authorization)"?\s*[:=]\s*)"[^"]*"/gi, '$1"***"')
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abposr]-[A-Za-z0-9-]{10,}|sk-(?:ant-|proj-|live_|test_)?[A-Za-z0-9_-]{20,}|[rs]k_(?:live|test)_[A-Za-z0-9]{16,}|secret_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})\b/g, '***')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]{20,}=*/gi, '$1***');
}

export interface Who { orgId: string; teamId: string | null; who: 'po' | 'team' }
/** 이 세션(턴)에서 이미 허락한 것: 같은 도구·「이 작업 동안」 연결 */
export interface SessionAllow { items: Set<string>; conns: Set<string>; /** 이 세션이 브라우저에서 자기 탭을 열었나 */ ownTab?: boolean }
export type GateResult = { allow: true } | { allow: false; reason: string } | { ask: { service: string; label: string; connId: string; tool: string; cls: McpToolClass; grantKey: string; preview: string; /** 브라우저: 승인 카드에 붙일 지금 화면 스크린샷(주소) */ shot?: () => Promise<string | null>; session?: SessionAllow; /** 「이 사이트 모두 허락」을 보일 사이트 */ site?: string } };
/** 동작 직전에 본 실제 화면(null = 못 봄) · 읽기만 하는 스크립트면 그 결과 */
interface Seen { look: Look | null; read?: string | null }
interface BrowserJudge { r: 'allow' | 'deny' | 'ask'; why: string; reason?: string; cls: McpToolClass; kind: string; host: string; grantKey: string; site: string | null; /** 돈 행동이면 걸린 부분과 이유 */ money?: string | null }
export interface SessionMcp {
  servers: Record<string, McpServerConfig>; allowed: string[]; note: string; gate: (tool: string, input: unknown) => GateResult;
  /** claude.ai 계정 연결 중 claude-artifacts 를 켬 → 러너가 CLAUDE_CODE_ARTIFACT=1 · strict 끔 · 맥의 claude 로 띄운다 */
  artifacts?: boolean;
  /** 도구 호출 전 비동기 확인(브라우저 차례 잡기) — 거절 이유 또는 null */
  before?: (tool: string, signal: AbortSignal, input?: unknown) => Promise<string | null>;
  /** 도구 결과 확인: 인증 실패면 바로 갱신을 시도하고, 못 하면 「만료」로 표시해 모델에게 알릴 글 */
  after?: (tool: string, response: unknown) => Promise<string | null>;
}

/** 역할의 서비스 권한(비우면 기본: PM 은 1인 팀이면 write 아니면 read, 다른 역할 none) */
export function roleAccess(role: Pick<TemplateRole, 'key' | 'connections'> | null, service: string, solo: boolean): McpAccess {
  const set = role?.connections?.[service];
  if (set) return set;
  if (!role || role.key === 'pm') return solo ? 'write' : 'read';
  return 'none';
}

/** 사이트 허락으로도 묻는 것: 파일 올리기 · run_code_unsafe(페이지 안이 아니라 맥의 브라우저 서버에서 돌아 다른 사이트의 로그인까지 쓸 수 있다) */
const NEVER_SITE = new Set(['browser_file_upload', 'browser_run_code_unsafe']);
/** 결제 화면으로 보이는 주소 */
const isCheckout = (u: string): boolean => { try { return /checkout|\/pay(ment)?(\/|$)|결제/i.test(decodeURIComponent(new URL(u).pathname)); } catch { return false; } };
/** 동작 전에 실제 화면을 볼 도구 */
const needsLook = (name: string, i: Record<string, unknown>): boolean => /^browser_(click|type|fill_form|evaluate|run_code_unsafe|file_upload|drag|drop)$/.test(name) || (name === 'browser_press_key' && /^(.|enter)$/iu.test(String(i.key ?? '')));

export class McpRegistry {
  /** redirect: 로그인 콜백 주소(맥 로컬) */
  /** 조직 브라우저(1-c) — 서버가 붙여 준다 */
  browser: BrowserHub | null = null;
  /** 세션마다 브라우저 연결 하나(조직·쓰는 쪽·역할로 찾는다 — 차례가 이어져도 같은 것) */
  private links = new Map<string, Link>();
  browserLink(id: string): Link | null { return [...this.links.values()].find((l) => l.id === id) ?? null; }
  /** claude.ai 계정 연결(조직별 연결마다 켜기) — 서버가 붙여 준다 */
  cai: ClaudeAiDirectory | null = null;
  /**
   * 로컬 프록시(서버가 붙여 준다): 세션은 Hivelane 을 거쳐 MCP 서버에 붙고, 요청마다 지금 토큰을 넣는다.
   * 세션 시작 때 헤더를 고정하면 토큰이 바뀌거나(재로그인·갱신) 짧게 만료되면(Make 299초) 그 세션이 계속 실패한다.
   */
  proxy: { base: string; secret: string } | null = null;
  /** 갱신 실패로 만료됐을 때(알림) */
  onExpired: ((c: { id: string; label: string }) => void) | null = null;
  private tokens = new Map<string, { token: string | null; expiresAt: number | null }>();
  /** 원격(tailscale serve) 포트 */
  remotePort: number | null = null;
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
    this.tokens.delete(id);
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
      tools: parseJson<SavedTool[]>(r.tools, []).map((t) => ({ name: t.name, cls: toolClass(r.service, t.name, undefined, t) })), checked_at: r.checked_at, created_at: r.created_at, orgs,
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
    this.tokens.delete(id);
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
  proxyOk(secret: string | undefined): boolean { return !!this.proxy && !!secret && secret === this.proxy.secret; }
  /** 세션에 넣을 연결 정의: http 이고 인증이 있으면 로컬 프록시(토큰 없음), 아니면 그대로 */
  async sessionConfig(r: ConnRow): Promise<McpServerConfig | null> {
    if (this.proxy && r.transport === 'http' && r.auth !== 'none') {
      if (!(await this.upstream(r.id))) return null;
      return { type: 'http', url: `${this.proxy.base}/mcp-proxy/${encodeURIComponent(r.id)}`, headers: { 'x-hivelane-proxy': this.proxy.secret } };
    }
    return this.config(r.id);
  }
  /** 프록시가 요청마다 부른다: 지금 쓸 주소·인증 헤더(만료 1분 전이면 갱신 · 메모리에 잠깐 둠) */
  async upstream(id: string): Promise<{ url: string; auth: string | null } | null> {
    const r = this.row(id);
    if (!r?.url) return null;
    if (r.auth === 'none') return { url: r.url, auth: null };
    const c = this.tokens.get(id);
    if (c?.token && (!c.expiresAt || c.expiresAt - Date.now() > 60_000)) return { url: r.url, auth: `Bearer ${c.token}` };
    if ((r.auth === 'oauth' || r.auth === 'oauth-app') && r.secret_set) {
      const fresh = await ensureFresh(this.secrets, { connId: id, serverUrl: r.url, redirect: this.redirect, appClient: this.appClient(r) });
      if (!fresh) { this.markExpired(id); return null; }
    }
    const token = await this.secrets.get(id);
    if (!token) return null;
    const meta = parseJson<{ expires_at?: number; refresh_token?: string } | null>(await this.secrets.get(`${id}:oauth`), null);
    this.tokens.set(id, { token, expiresAt: meta?.expires_at ?? null });
    this.syncMeta(id, meta);
    return { url: r.url, auth: `Bearer ${token}` };
  }
  /** 프록시가 401 을 받음: 갱신 토큰으로 바로 갱신해 다시 시도할 수 있으면 true, 아니면 「만료」 */
  async retryAuth(id: string): Promise<boolean> {
    const r = this.row(id);
    this.tokens.delete(id);
    if (r?.url && (r.auth === 'oauth' || r.auth === 'oauth-app')) {
      const ok = await refreshNow(this.secrets, { connId: id, serverUrl: r.url, redirect: this.redirect, appClient: this.appClient(r) }).catch(() => false);
      if (ok) { log.info(`토큰 갱신 후 다시 시도 ${id}`); return true; }
    }
    // gh 에서 가져온 GitHub 토큰: gh 쪽 토큰이 바뀌었으면(gh auth refresh·재로그인) 다시 가져온다
    const meta = r ? parseJson<{ source?: string; login?: string }>(r.oauth_meta, {}) : {};
    if (r && meta.source === 'gh' && meta.login) {
      const tok = await ghToken(meta.login).catch(() => null);
      if (tok && tok !== (await this.secrets.get(id))) { await this.secrets.set(id, tok); log.info(`gh 토큰 다시 가져옴 ${id}`); return true; }
    }
    this.markExpired(id);
    return false;
  }
  markExpired(id: string): void {
    const r = this.row(id);
    this.tokens.delete(id);
    if (!r || r.status === 'expired') return;
    this.setStatus(id, 'expired', st('로그인이 만료됐습니다. 설정 › 연결에서 다시 로그인하세요.'));
    this.onExpired?.({ id, label: r.label });
  }
  /** 만료 시각·갱신 가능 여부(비밀값 아님)를 DB 에도 남긴다 — 화면·점검용 */
  private syncMeta(id: string, meta: { expires_at?: number; refresh_token?: string } | null): void {
    if (!meta) return;
    const r = this.row(id);
    if (!r) return;
    const cur = parseJson<Record<string, unknown>>(r.oauth_meta, {});
    const next = { ...cur, expires_at: meta.expires_at ?? null, refreshable: !!meta.refresh_token };
    if (cur.expires_at !== next.expires_at || cur.refreshable !== next.refreshable) this.store.db.prepare('UPDATE mcp_connections SET oauth_meta = ? WHERE id = ?').run(JSON.stringify(next), id);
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
  grant(orgId: string, key: string, level: McpGrantView['level'], by: string): void {
    this.store.db.prepare('INSERT INTO mcp_grants (org_id, grant_key, level, granted_at, granted_by) VALUES (?, ?, ?, ?, ?) ON CONFLICT(org_id, grant_key) DO UPDATE SET level = excluded.level, granted_at = excluded.granted_at, granted_by = excluded.granted_by').run(orgId, key, level, nowIso(), by);
    bus.changed('mcp');
  }
  revoke(orgId: string, key: string): boolean {
    const r = this.store.db.prepare('DELETE FROM mcp_grants WHERE org_id = ? AND grant_key = ?').run(orgId, key);
    bus.changed('mcp');
    return r.changes > 0;
  }
  private grantOf(orgId: string, key: string): McpGrantView['level'] | null {
    return (this.store.db.prepare('SELECT level FROM mcp_grants WHERE org_id = ? AND grant_key = ?').get(orgId, key) as { level: McpGrantView['level'] } | undefined)?.level ?? null;
  }
  /**
   * 쓰기 판정(연결·브라우저 공통): 항상 거절 → 거절 · 읽기 → 허락 · 이 도구 항상 허락 → 허락(위험 포함) · 사이트 허락 → 허락 · 슈퍼 권한 ·
   * 사람이 그 항목·사이트를 콕 집어 허락한 것은 슈퍼 권한보다 먼저다(예전엔 슈퍼 권한을 켜면 허락해 둔 결제도 다시 물었다).
   * 위험이 아니면 — 이번 작업 안에서 허락함 / 이 연결 전체 항상 허락 / (팀) 처음 1회 허락 → 허락 · 그 밖엔 카드
   */
  private decide(w: Who, connId: string, item: string, cls: McpToolClass, session: SessionAllow, what?: { input: unknown; money: boolean; site?: 'site' | 'site_money' | null }): { r: 'allow' | 'deny' | 'ask'; why: string } {
    const g = this.grantOf(w.orgId, item);
    if (g === 'deny') return { r: 'deny', why: 'denied-item' };
    if (cls === 'read') return { r: 'allow', why: 'auto' };
    const sup = what ? superOf(this.store, w.orgId) : null;
    // 슈퍼 권한의 하위 옵션: 비밀값이 실린 호출은 무엇을 허락해 두었든 사람에게
    if (sup?.safeSecrets) { const raw = JSON.stringify(what!.input ?? {}); if (redact(raw) !== raw) return { r: 'ask', why: '' }; }
    if (g === 'auto') return { r: 'allow', why: 'auto-item' };
    if (what?.site) return { r: 'allow', why: what.site === 'site_money' ? 'auto-site-money' : 'auto-site' };
    // 슈퍼 권한(조직): 돈이 오가는 일만 사람에게, 나머지 쓰기·위험은 묻지 않고 허용(기록은 부르는 쪽)
    if (sup) return what!.money ? { r: 'ask', why: '' } : { r: 'allow', why: 'super' };
    if (cls !== 'danger') {
      if (session.items.has(item) || session.conns.has(connId)) return { r: 'allow', why: 'auto-session' };
      if (this.grantOf(w.orgId, `${connId}:*`) === 'conn') return { r: 'allow', why: 'auto-conn' };
      if (w.who === 'team' && g === 'first_ok') return { r: 'allow', why: 'auto-first' };
    }
    return { r: 'ask', why: '' };
  }
  record(w: Who, connId: string | null, tool: string, cls: McpToolClass, decision: string, input: unknown): void {
    this.store.db.prepare('INSERT INTO mcp_calls (org_id, team_id, who, connection_id, tool, cls, decision, args_preview, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(w.orgId, w.teamId, w.who, connId, tool, cls, decision, truncate(redact(JSON.stringify(input ?? {})), 200), nowIso());
  }

  /**
   * 세션에 넣을 외부 MCP — 조직이 켠 연결 ∩ (팀이면 역할 권한 ≠ none · 총괄이면 「총괄도 사용」).
   * 토큰은 지금 키체인에서 읽는다. gate 는 PreToolUse 에서 도구마다 부른다.
   */
  async forSession(w: Who, access: (service: string) => McpAccess, accountId?: string | null, part = ''): Promise<SessionMcp> {
    const servers: Record<string, McpServerConfig> = {};
    const allowed: string[] = [];
    const byKey = new Map<string, { row: ConnRow; access: McpAccess }>();
    for (const c of this.orgConnections(w.orgId)) {
      const a: McpAccess = w.who === 'po' ? (c.po_enabled ? 'write' : 'none') : access(c.service);
      if (a === 'none') continue;
      if (c.auth !== 'none' && !c.secret_set) continue;
      if (c.status === 'expired') continue;
      const cfg = await this.sessionConfig(c).catch((e) => { log.warn(`연결 설정 읽기 실패 ${c.id}`, e); return null; });
      if (!cfg) continue;
      const key = serverKey(c);
      servers[key] = cfg;
      allowed.push(`mcp__${key}`);
      byKey.set(key, { row: c, access: a });
    }
    // claude.ai 계정 연결: 조직이 연결마다 켠 것 ∩ 이 세션 계정에 있는 것(팀이면 역할 권한 「claudeai」)
    let artifacts = false;
    let caiNote = '';
    const caiAccess: McpAccess = w.who === 'po' ? 'write' : access('claudeai');
    if (this.cai && caiAccess !== 'none') {
      const c = this.cai.forSession(w.orgId, w.who, accountId ?? null);
      for (const it of c.items) {
        const key = caiServer(it.key);
        if (it.builtin) { artifacts = true; } else servers[key] = c.servers[key]!;
        allowed.push(`mcp__${key}`);
        byKey.set(key, { row: { id: `cai:${it.key}`, service: 'claudeai', label: it.builtin ? it.name : `claude.ai ${it.name}`, transport: 'claudeai', url: it.url, command: null, args: '[]', auth: 'none', oauth_meta: '{}', account_name: null, secret_set: 1, status: 'ok', status_note: null, tool_count: it.tools, tools: '[]', checked_at: null, created_at: '', updated_at: '' }, access: caiAccess });
      }
      if (c.missing.length) caiNote = `\n- 켜져 있지만 이 AI 계정에서 쓸 수 없는 claude.ai 연결: ${c.missing.join(', ')} — 이 계정의 claude.ai 에 그 연결이 없거나 로그인이 필요하다. 필요하면 사용자에게 「설정 › 연결 › claude.ai 계정 연결」 확인을 부탁한다.`;
    }
    const names = [...byKey.values()].map((v) => `${v.row.label}(${v.row.service === 'claudeai' ? 'claude.ai 계정 연결' : v.row.service}${v.access === 'read' ? ', 읽기만' : ''})`);
    // 만료·로그인 필요인 연결은 넣지 않고, 사용자에게 다시 로그인을 부탁하라고 알린다
    const expired = this.orgConnections(w.orgId).filter((c) => (c.status === 'expired' || c.status === 'needs-login') && !byKey.has(serverKey(c)));
    const expiredNote = expired.length ? `\n- 만료된 연결: ${expired.map((c) => c.label).join(', ')} — 쓰지 못한다. 그 연결이 필요하면 사용자에게 「설정 › 연결에서 다시 로그인」을 부탁한다.` : '';
    // 브라우저(조직이 켰고, 팀이면 역할 권한 · 총괄이면 「총괄도」)
    const bcfg = this.browser?.config(w.orgId);
    let browserAccess: McpAccess = 'none';
    let link: Link | null = null;
    if (this.browser && bcfg?.enabled) {
      browserAccess = w.who === 'po' ? (bcfg.po ? 'write' : 'none') : access('browser');
      if (browserAccess !== 'none') {
        const url = await this.browser.ensure(w.orgId).catch((e) => { log.warn('브라우저 서버 실패', e instanceof Error ? e.message : String(e)); return null; });
        if (url && this.proxy) {
          // 프록시를 거치게 해, 동작 직전에 이 세션이 보는 탭의 실제 주소를 물어볼 수 있게 한다
          const k = `${w.orgId}|${w.teamId ?? 'po'}|${part}`;
          link = this.links.get(k) ?? newLink(w.orgId);
          this.links.set(k, link);
        }
        if (url) { servers.browser = link ? { type: 'http', url: `${this.proxy!.base}/mcp-proxy/browser-${link.id}`, headers: { 'x-hivelane-proxy': this.proxy!.secret } } : { type: 'http', url }; allowed.push('mcp__browser'); names.push(`${st('브라우저')}(${bcfg.mode === 'chrome' ? st('지금 쓰는 Chrome') : st('전용 브라우저')}${browserAccess === 'read' ? ', 읽기만' : ''})`); } else browserAccess = 'none';
      }
    }
    const note = names.length
      ? `\n\n## 외부 연결(이 조직)\n- 쓸 수 있는 연결: ${names.join(', ')}. 도구 이름은 mcp__<연결>__<도구>.\n- 읽기는 바로 된다. 보내기·만들기·고치기 같은 쓰기는 사람 승인 카드를 거칠 수 있다(승인될 때까지 기다린다). 거절되면 다른 방법을 찾거나 사람에게 묻는다.\n- 이 연결은 이 조직 계정이다. 다른 조직의 일에 쓰지 않는다. 토큰·비밀번호를 대화나 보고에 쓰지 않는다.${browserAccess !== 'none' ? `\n- 브라우저(mcp__browser__*)는 맥에서 돈다. API·연결이 있으면 그것을 먼저 쓰고, 없을 때 브라우저를 쓴다. 비밀번호·인증번호는 입력하지 않는다. 로그인·2단계 인증·캡차가 나오면 ${bcfg?.mode === 'dedicated' ? (w.who === 'po' ? '그 페이지를 연 채로 ask_browser(what: 할 일, done_url: 끝나면 닿는 주소)를 부르고 답을 마친다. 사용자가 끝냈다고 하면 ask_browser(done: true)로 창을 다시 숨긴 뒤 이어 간다.' : '그 페이지를 연 채로 ask_human(question: 사이트·할 일·이유, browser: true, done_url: 끝나면 닿는 주소)으로 부탁하고 기다린다.') + ' 그러면 「창 숨기기」여도 보던 그 페이지가 맥에 저절로 뜨고, 끝나면 다시 숨는다. 결정·승인을 묻는 질문에는 쓰지 않는다. 사람이 쓰는 동안 그 탭은 조작할 수 없다(다른 일은 새 탭에서).' : (w.who === 'po' ? '답에' : 'ask_human 으로') + ' 「맥에서 로그인해 주세요(사이트·이유)」라고 부탁하고 기다린다.'} 로그인할 탭은 닫지 말고 그대로 둔다: 차례가 끝나도 창은 남고, 다음 차례에 browser_tabs(list)로 그 탭을 골라 이어 간다. 캡차를 풀거나 우회하지 않는다. 보내기·저장·제출·결제·삭제는 승인 카드를 거친다(사용자가 허락한 사이트에서는 결제·파일 올리기만 묻는다). 화면 글자를 읽을 때는 browser_snapshot 이나 읽기만 하는 짧은 browser_evaluate(async·대기·쿠키·저장소 없이 값만 돌려주는 화살표 함수)를 쓴다 — 묻지 않고 바로 된다. browser_run_code_unsafe 는 허락한 사이트에서도 물으니 꼭 필요할 때만 쓴다. 여러 팀이 같은 브라우저를 쓰므로 일이 끝나면 쓰던 탭을 닫는다.` : ''}`
      : '';
    const lastUrl = { v: '' };
    const holder = w.teamId ?? 'po';
    const session: SessionAllow = { items: new Set(), conns: new Set() };
    const seen = new WeakMap<object, Seen>();
    const gate = (tool: string, input: unknown): GateResult => (tool.startsWith('mcp__browser__') ? this.gateBrowser(w, browserAccess, tool.slice('mcp__browser__'.length), input, lastUrl, session, link, link ? seen.get(input as object) ?? { look: null } : undefined) : this.gate(w, byKey, tool, input, session));
    const after = async (tool: string, response: unknown): Promise<string | null> => {
      // 어느 탭을 보고 있었는지 남긴다(사람에게 부탁할 때 그 페이지를 띄우려고)
      if (link && tool.startsWith('mcp__browser__')) { const u = this.browser?.status(w.orgId).url; if (u) await here(link, u); return null; }
      const m = tool.match(/^mcp__(.+?)__/);
      const hit = m ? byKey.get(m[1]!) : undefined;
      if (!hit || hit.row.service === 'claudeai') return null;
      const text = typeof response === 'string' ? response : JSON.stringify(response ?? '');
      if (!AUTH_FAIL.test(text)) return null;
      return this.authFailed(hit.row);
    };
    const before = async (tool: string, signal: AbortSignal, input?: unknown): Promise<string | null> => {
      if (!tool.startsWith('mcp__browser__') || !this.browser) return null;
      const r = await this.browser.acquire(w.orgId, holder, signal);
      if (!r.ok) return r.reason;
      const name = tool.slice('mcp__browser__'.length);
      const busy = await this.humanTab(w.orgId, name, input, link, session);
      if (busy) return busy;
      await this.browser.use(w.orgId, holder);
      if (link && input && typeof input === 'object' && needsLook(name, input as Record<string, unknown>)) {
        const url = await this.browser.ensure(w.orgId).catch(() => null);
        const s: Seen = { look: url ? await look(link, url, name, input) : null };
        // 물어봐야 할 스크립트면 정말 읽기만 하는지 크롬으로 확인한다
        if (url && s.look && name === 'browser_evaluate' && this.judgeBrowser(w, browserAccess, name, input, lastUrl.v, session, s).r === 'ask') s.read = await readOnlyRun(link, url, input);
        seen.set(input, s);
      }
      return null;
    };
    return { servers, allowed, note: note + expiredNote + caiNote, gate, before, after, artifacts };
  }

  /** 사람이 창에서 직접 하는 중인 탭이면 막는 이유(다른 탭에서 하는 일은 그대로 된다) */
  private async humanTab(orgId: string, name: string, input: unknown, link: Link | null, session: SessionAllow): Promise<string | null> {
    const hub = this.browser!;
    if (!hub.heldOf(orgId).some((h) => h.target)) return null;
    const i = (input ?? {}) as { action?: string; index?: number };
    const other = st('사람이 이 브라우저 창에서 직접 하는 중입니다(로그인 등). 그 탭은 건드리지 말고, 다른 일은 browser_tabs(action: "new")로 새 탭을 열어 하세요.');
    if (name === 'browser_tabs' && !(i.action === 'close')) return null;
    // 창 전체를 닫거나 다른 탭까지 만질 수 있는 것
    if (name === 'browser_close' || name === 'browser_run_code_unsafe' || (name === 'browser_tabs' && i.index !== undefined)) return other;
    const u = hub.status(orgId).url;
    const now = link && u ? await here(link, u) : null;
    // 아직 어느 탭인지 모르면(새 세션의 첫 탭은 늘 맨 앞 탭) 새 탭을 열게 한다
    return now ? (hub.isHeld(orgId, now.target) ? other : null) : session.ownTab ? null : other;
  }

  /** 이 팀·총괄이 지금(또는 마지막으로) 보던 브라우저 탭. 브라우저를 쓰지 않았으면 null */
  async browserHere(orgId: string, teamId: string | null, within = Infinity): Promise<WinInfo | null> {
    const cfg = this.browser?.config(orgId);
    const u = this.browser?.status(orgId).url;
    if (!u || cfg?.mode !== 'dedicated') return null;
    const last = [...this.links].filter(([k, l]) => k.startsWith(`${orgId}|${teamId ?? 'po'}|`) && l.last).map(([, l]) => l).sort((a, b) => b.last!.at - a.last!.at)[0];
    if (!last || Date.now() - last.last!.at > within) return null;
    const p = (await here(last, u)) ?? last.last!;
    return /^https?:/.test(p.url) ? p : null;
  }

  /** 도구 호출이 인증 실패로 돌아옴: 갱신 토큰이 있으면 바로 갱신, 아니면 「만료」로 표시 */
  private async authFailed(r: ConnRow): Promise<string> {
    if ((r.auth === 'oauth' || r.auth === 'oauth-app') && r.url) {
      const ok = await refreshNow(this.secrets, { connId: r.id, serverUrl: r.url, redirect: this.redirect, appClient: this.appClient(r) }).catch(() => false);
      if (ok) return st('「{label}」 로그인 토큰을 갱신했다. 다음 턴부터 새 토큰이 쓰인다. 이번 턴에서는 이 연결을 다시 부르지 말고, 필요하면 사용자에게 「한 번 더 시도」를 부탁한다.', { label: r.label });
    }
    this.setStatus(r.id, 'expired', st('로그인이 만료됐습니다. 설정 › 연결에서 다시 로그인하세요.'));
    return st('「{label}」 연결이 만료됐다(인증 거절). 이 연결은 더 쓰지 말고, 사용자에게 「설정 › 연결에서 다시 로그인」을 분명히 부탁한다.', { label: r.label });
  }

  /** 사이트 허락 수준(없으면 null) */
  siteGrant(orgId: string, site: string): 'site' | 'site_money' | null { const g = this.grantOf(orgId, `site:${site}`); return g === 'site' || g === 'site_money' ? g : null; }
  /** 사이트 허락으로 묻지 않고 한 동작(최근 것부터) */
  siteLog(orgId: string, n = 30): { who: string; team_id: string | null; tool: string; decision: string; args_preview: string; created_at: string }[] {
    return this.store.db.prepare("SELECT who, team_id, tool, decision, args_preview, created_at FROM mcp_calls WHERE org_id = ? AND decision IN ('auto-site', 'auto-site-money') ORDER BY id DESC LIMIT ?").all(orgId, n) as never;
  }

  /**
   * 브라우저 동작 하나의 판정(기록하지 않음). seen 이 있으면 지금 탭의 실제 주소·요소로, 없으면(프록시 없이 도는 시험) 마지막으로 연 주소로 본다.
   * 순서: 비밀번호·막은 사이트 → 항상 거절 → 읽기 → 역할 권한 → 허락해 둔 항목 → 사이트 허락 → 슈퍼 권한 → 카드
   */
  private judgeBrowser(w: Who, access: McpAccess, name: string, input: unknown, lastUrl: string, session: SessionAllow, seen?: Seen): BrowserJudge {
    const i = (input ?? {}) as Record<string, unknown>;
    const cfg = this.browser!.config(w.orgId);
    const a = classifyBrowser(name, i, cfg);
    let { cls, kind } = a;
    const now = seen?.look ?? null;
    const els = now?.els ?? [];
    const urls = now ? [now.url, ...els.map((e) => e.frame)] : [];
    const host = (seen ? hostOf(now?.url ?? '') : hostOf(lastUrl)) || '-';
    const out = (r: BrowserJudge['r'], why: string, x: Partial<BrowserJudge> = {}): BrowserJudge => ({ r, why, cls, kind, host, grantKey: `browser:${host}:${kind}`, site: null, ...x });
    if (a.deny) return out('deny', 'denied', { reason: a.deny });
    // 사용자의 Chrome 을 빌려 쓰는 방식에서는 Hivelane 화면이 「사람 화면」으로 보인다 → AI 가 열거나 만지지 못하게 한다(전용 브라우저는 서버가 거절)
    if (cfg.mode === 'chrome' && this.touchesSelf([...urls, JSON.stringify(i)])) return out('deny', 'denied', { reason: st('Hivelane 화면은 AI 가 브라우저로 조작할 수 없습니다. 필요한 일은 사용자에게 부탁하세요.') });
    if (/^browser_(type|fill_form|press_key)$/.test(name) && els.some((e) => e.type === 'password' || /password|one-time-code|^cc-/.test(e.auto))) return out('deny', 'denied', { reason: st('비밀번호·인증번호 칸은 AI 가 입력하지 않습니다. 사람에게 창을 띄워 부탁하세요(팀은 ask_human 의 browser: true, 총괄은 ask_browser).') });
    // 링크·이동으로 막은 사이트에 가 있어도 거기서는 아무것도 하지 못한다
    for (const u of urls) { const at = hostOf(u); const no = at ? siteRule(at, cfg) : null; if (no) return out('deny', 'denied', { reason: no }); }
    // 실제 단추 글자가 돈 이야기면 AI 가 뭐라고 적었든 위험으로 본다(목록으로 가는 링크는 이동)
    const payText = (name === 'browser_type' && !i.submit) || name === 'browser_fill_form' || (name === 'browser_press_key' && !/^enter$/i.test(String(i.key))) ? '' : els.filter((e) => !e.link).map((e) => e.text).find(isMoneyButton) ?? '';
    if (payText && cls !== 'danger') { cls = 'danger'; kind = `click:${/결제|pay/i.test(payText) ? '결제' : '구매'}`; }
    if (cls === 'read') return out('allow', 'auto');
    if (access === 'read') return out('deny', 'denied-role', { reason: st('이 역할은 「{label}」 연결을 읽기만 할 수 있습니다. 쓰기는 쓰기 권한이 있는 역할에 맡기거나 사람에게 부탁하세요.', { label: st('브라우저') }) });
    const hit = payText ? { part: payText.slice(0, 80), why: '결제·구매 단추' } : moneyBrowser(kind, i);
    const money = !!hit;
    const code = name === 'browser_evaluate' ? String(i.function ?? '') : '';
    // 사이트 허락에서는 결제 화면에서 하는 일·돈 이야기가 든 스크립트도 돈 관련으로 본다
    const moneySite = money || urls.some(isCheckout);
    // 화면과 요소가 든 프레임이 모두 허락한 사이트이고, 다른 사이트로 보내지 않을 때만
    const sites = now ? [...new Set(urls.map(siteOf))] : [null];
    const covered = !!now?.els && !sites.includes(null) && !NEVER_SITE.has(name) && !(name === 'browser_drop' && Array.isArray(i.paths) && i.paths.length)
      && els.every((e) => !e.action || siteOf(e.action) === siteOf(e.frame))
      && (!code || (staysOnSite(code, now.url) && !/passw|비밀번호|\botp\b|one-time/i.test(code)));
    const levels = covered ? sites.map((s) => this.siteGrant(w.orgId, s!)) : [];
    const site = covered && levels.every((l) => l && (!moneySite || l === 'site_money')) ? (moneySite ? 'site_money' : 'site') : null;
    const d = this.decide(w, 'browser', `browser:${host}:${kind}`, cls, session, { input, money, site });
    if (d.r === 'deny') return out('deny', d.why, { reason: st('사람이 이 항목을 「항상 거절」로 정했습니다: {item}', { item: `${host} · ${kind}` }) });
    return out(d.r, d.why, { money: hit ? moneyWhy(hit) : null, site: d.r === 'ask' && covered && !moneySite ? sites.find((_, n) => !levels[n]) ?? null : null });
  }

  /** 이 Hivelane 의 주소(로컬·원격 포트, tailnet 주소)가 들어 있는가 */
  private touchesSelf(texts: string[]): boolean {
    const port = Number(this.proxy ? new URL(this.proxy.base).port : 0);
    const pub = hostOf(this.store.getKv<string | null>('public_url', null) ?? '');
    return texts.some((x) => (!!port && new RegExp(`:(${port}|${this.remotePort ?? port + 2}|4311)(?!\\d)`).test(x)) || (!!pub && x.toLowerCase().includes(pub)));
  }

  private gateBrowser(w: Who, access: McpAccess, name: string, input: unknown, lastUrl: { v: string }, session: SessionAllow, link: Link | null = null, seen?: Seen): GateResult {
    if (access === 'none' || !this.browser) return { allow: false, reason: st('이 세션에 없는 연결입니다: {key}', { key: 'browser' }) };
    // 다른 쪽이 로그인을 기다리는 탭을 덮어쓰지 않게: 새 세션의 첫 탭은 늘 창의 맨 앞 탭이다
    if (name === 'browser_tabs') { if ((input as { action?: string } | null)?.action === 'new') session.ownTab = true; }
    else if (!session.ownTab && this.browser.waitingOther(w.orgId, w.teamId ?? 'po')) return { allow: false, reason: st('다른 쪽이 이 브라우저에서 사람의 로그인·답을 기다리고 있습니다. 그 탭을 건드리지 않게 먼저 browser_tabs(action: "new")로 새 탭을 열어 쓰세요.') };
    const url = classifyBrowser(name, input as Record<string, unknown>, this.browser.config(w.orgId)).url;
    if (url) lastUrl.v = url;
    const d = this.judgeBrowser(w, access, name, input, lastUrl.v, session, seen);
    const where = (seen?.look && siteOf(seen.look.url)) || d.host;
    const rec = (why: string) => this.record(w, 'browser', name, d.cls, why, d.cls === 'read' || !seen ? input : { site: where, ...(input as object) });
    if (d.r === 'deny') { rec(d.why); return { allow: false, reason: d.reason! }; }
    if (d.r === 'allow') {
      rec(d.why);
      if (d.why === 'super') logSuper(this.store, w.orgId, w.teamId, 'browser', `${st('브라우저')} · ${d.host} · ${name} (${d.kind})`);
      return { allow: true };
    }
    if (seen?.read && link) {
      if (link.served.size > 20) link.served.clear();
      link.served.set(argKey(input), seen.read);
      rec('auto-read-script');
      return { allow: true };
    }
    const hub = this.browser;
    const preview = truncate(redact(`${d.money ? `⚠ ${st('돈이 오가는 일')}: ${d.money}\n` : ''}${where} · ${d.kind}\n${JSON.stringify(input ?? {})}`), 600);
    return { ask: { service: 'browser', label: `${st('브라우저')} · ${where}`, connId: 'browser', tool: name, cls: d.cls, grantKey: d.grantKey, preview, shot: () => hub.screenshot(w.orgId), session, ...(d.site ? { site: d.site } : {}) } };
  }

  private gate(w: Who, byKey: Map<string, { row: ConnRow; access: McpAccess }>, tool: string, input: unknown, session: SessionAllow = { items: new Set(), conns: new Set() }): GateResult {
    const m = tool.match(/^mcp__(.+?)__(.+)$/);
    if (!m) return { allow: true };
    const key = m[1]!;
    if (key === 'hivelane') return { allow: true };
    const hit = byKey.get(key);
    if (!hit) return { allow: false, reason: st('이 세션에 없는 연결입니다: {key}', { key }) };
    const name = m[2]!;
    // 카탈로그 서비스는 늘 지금 규칙으로(예전 연결 시험 때 저장한 분류가 낡았을 수 있음) · 직접 추가만 저장한 분류(도구 annotations) 사용
    // 분류는 늘 지금 규칙으로 다시 계산(저장된 분류는 낡았을 수 있음). 연결 시험 때 받은 도구 주석(readOnlyHint·destructiveHint)은 함께 쓴다.
    // 주석이 없던 예전 직접 추가 연결은 저장된 분류가 읽기면 readOnly 주석으로 본다(그때 주석으로 정한 것)
    const cls = toolClass(hit.row.service, name, input, parseJson<SavedTool[]>(hit.row.tools, []).find((t) => t.name === name));
    const grantKey = `${hit.row.id}:${name}`;
    const preview = truncate(redact(JSON.stringify(input ?? {})), 600);
    if (cls === 'read') { this.record(w, hit.row.id, name, cls, 'auto', input); return { allow: true }; }
    if (hit.access === 'read') { this.record(w, hit.row.id, name, cls, 'denied-role', input); return { allow: false, reason: st('이 역할은 「{label}」 연결을 읽기만 할 수 있습니다. 쓰기는 쓰기 권한이 있는 역할에 맡기거나 사람에게 부탁하세요.', { label: hit.row.label }) }; }
    const money = moneyTool(hit.row.service, name, input);
    const d = this.decide(w, hit.row.id, grantKey, cls, session, { input, money: !!money });
    if (d.why === 'super') logSuper(this.store, w.orgId, w.teamId, 'mcp', `${hit.row.label} · ${name}`);
    if (d.r !== 'ask') { this.record(w, hit.row.id, name, cls, d.why, input); return d.r === 'allow' ? { allow: true } : { allow: false, reason: st('사람이 이 항목을 「항상 거절」로 정했습니다: {item}', { item: `${hit.row.label} · ${name}` }) }; }
    return { ask: { service: hit.row.service, label: hit.row.label, connId: hit.row.id, tool: name, cls, grantKey, preview: money ? `⚠ ${st('돈이 오가는 일')}: ${moneyWhy(money)}\n${preview}` : preview, session } };
  }
}

/** 연결 시험 때 저장한 도구(분류 + 주석 ro=readOnlyHint · de=destructiveHint) */
type SavedTool = { name: string; cls: McpToolClass; ro?: boolean; de?: boolean };
/**
 * 도구 분류 — 늘 지금 규칙으로 다시 계산한다(저장된 분류는 예전 규칙이라 낡았을 수 있음 → 재시작만으로 바로 반영).
 * 주석이 없던 예전 직접 추가 연결은 저장 분류가 읽기면 그때 주석으로 정한 것이라 readOnly 로 본다.
 */
export function toolClass(service: string, name: string, input?: unknown, saved?: SavedTool): McpToolClass {
  const hints = saved ? { readOnly: saved.ro ?? (service === 'custom' && saved.cls === 'read'), destructive: !!saved.de } : undefined;
  return service === 'claudeai' ? classifyCai(name, input, hints) : classifyTool(service, name, hints);
}

/* ---------- 기다리는 승인(팀 카드·총괄 대화 카드) ---------- */
/**
 * 카드 선택지 — once 이번만 · session 이 작업(턴) 동안 이 연결의 쓰기 · tool 이 도구 항상(위험 포함) ·
 * conn 이 연결 전체 항상(위험 제외) · deny 거절 · deny_tool 이 도구 항상 거절. (allow·auto 는 예전 이름)
 */
export type ApprovalChoice = 'once' | 'session' | 'tool' | 'conn' | 'site' | 'deny' | 'deny_tool' | 'allow' | 'auto';
export const CHOICE_LABEL: Record<Exclude<ApprovalChoice, 'allow' | 'auto'>, string> = {
  once: '이번만 허락', session: '이 작업 동안 허락', tool: '이 도구 항상 허락', conn: '이 연결 전체 항상 허락', site: '이 사이트 모두 허락', deny: '거절', deny_tool: '이 도구 항상 거절',
};
/** 단추 글: 사이트 허락에는 사이트 이름을 붙인다(화면이 이 이름으로 운영 사이트를 한 번 더 확인한다) */
export const choiceText = (c: Exclude<ApprovalChoice, 'allow' | 'auto'>, site?: string): string => (c === 'site' ? `${st(CHOICE_LABEL.site)} (${site})` : st(CHOICE_LABEL[c]));
export const SITE_WARN = '이 사이트에 로그인된 계정으로 AI 가 지우기·저장까지 묻지 않고 합니다';
/** 그 카드에 보일 선택지(위험 항목엔 「이 작업 동안」·「연결 전체」 없음) */
export const choicesFor = (cls: McpToolClass, site?: string): Exclude<ApprovalChoice, 'allow' | 'auto'>[] => {
  const s = site ? ['site' as const] : [];
  return cls === 'danger' ? ['once', ...s, 'tool', 'deny', 'deny_tool'] : ['once', 'session', ...s, 'tool', 'conn', 'deny', 'deny_tool'];
};
const norm = (c: ApprovalChoice): Exclude<ApprovalChoice, 'allow' | 'auto'> => (c === 'allow' ? 'once' : c === 'auto' ? 'tool' : c);
interface Pending { view: McpApprovalView; grantKey: string; connId: string; session?: SessionAllow; resolve: (c: 'allow' | 'deny') => void }

export class McpApprovals {
  private pending = new Map<string, Pending>();
  constructor(private reg: McpRegistry) {}
  list(orgId?: string): McpApprovalView[] { return [...this.pending.values()].map((p) => p.view).filter((v) => !orgId || v.org_id === orgId); }
  get(id: string): McpApprovalView | null { return this.pending.get(id)?.view ?? null; }
  /** 승인을 기다린다 → 허락이면 'allow' */
  wait(w: Who, ask: Extract<GateResult, { ask: unknown }>['ask'], signal?: AbortSignal): { id: string; done: Promise<'allow' | 'deny'> } {
    const id = newId('ma');
    const view: McpApprovalView = { id, org_id: w.orgId, team_id: w.teamId, who: w.who, service: ask.service, label: ask.label, tool: ask.tool, cls: ask.cls, preview: ask.preview, created_at: nowIso(), options: choicesFor(ask.cls, ask.site), ...(ask.site ? { site: ask.site } : {}) };
    const done = new Promise<'allow' | 'deny'>((resolve) => {
      this.pending.set(id, { view, grantKey: ask.grantKey, connId: ask.connId, session: ask.session, resolve });
      signal?.addEventListener('abort', () => { if (this.pending.has(id)) { this.pending.delete(id); bus.changed('mcp'); resolve('deny'); } }, { once: true });
    });
    bus.changed('mcp');
    return { id, done };
  }
  /** 사람의 선택을 적용(허락 범위 저장은 조직별) */
  answer(id: string, choice0: ApprovalChoice, by: string): McpApprovalView | null {
    const p = this.pending.get(id);
    if (!p) return null;
    let choice = norm(choice0);
    const v = p.view;
    // 위험 항목에는 「이 작업 동안」「연결 전체」가 없다 → 이번만
    if (v.cls === 'danger' && (choice === 'session' || choice === 'conn')) choice = 'once';
    if (choice === 'site' && !v.site) choice = 'once';
    this.pending.delete(id);
    const allow = choice !== 'deny' && choice !== 'deny_tool';
    if (choice === 'tool') this.reg.grant(v.org_id, p.grantKey, 'auto', by);
    else if (choice === 'conn') this.reg.grant(v.org_id, `${p.connId}:*`, 'conn', by);
    else if (choice === 'site') this.reg.grant(v.org_id, `site:${v.site}`, 'site', by);
    else if (choice === 'deny_tool') this.reg.grant(v.org_id, p.grantKey, 'deny', by);
    else if (choice === 'once' && v.who === 'team' && v.cls === 'write') this.reg.grant(v.org_id, p.grantKey, 'first_ok', by);
    // 같은 작업(턴) 안에서 같은 도구는 다시 묻지 않는다(위험 제외) · 「이 작업 동안」은 그 연결의 쓰기 전부
    if (allow && v.cls !== 'danger' && p.session) { p.session.items.add(p.grantKey); if (choice === 'session') p.session.conns.add(p.connId); }
    this.reg.record({ orgId: v.org_id, teamId: v.team_id, who: v.who }, p.connId, v.tool, v.cls, allow ? `approved-${choice}` : `denied${choice === 'deny_tool' ? '-always' : ''}`, { preview: v.preview });
    p.resolve(allow ? 'allow' : 'deny');
    bus.changed('mcp');
    return v;
  }
}
