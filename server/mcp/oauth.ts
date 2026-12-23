/**
 * 외부 연결 로그인(OAuth) — MCP SDK 의 auth() 로 발견·동적 등록(DCR)·PKCE·토큰 교환·갱신을 한다.
 * - Notion·Make: 앱 등록 없이 로그인(DCR)
 * - Slack(oauth-app): 사용자가 만든 앱의 client id·secret 으로 로그인
 * 비밀값(토큰·client 정보·code verifier)은 모두 키체인(SecretStore)에만 둔다.
 *   <id>         지금 쓸 access token(세션 주입은 이것만 읽는다)
 *   <id>:oauth   {access_token, refresh_token, expires_at, …}
 *   <id>:client  {client_id, client_secret?}
 */
import { auth, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { randomBytes } from 'node:crypto';
import type { SecretStore } from '../backup/index.ts';
import { logger } from '../log.ts';
import { parseJson } from '../util.ts';

const log = logger('mcp-oauth');

export interface StoredTokens extends OAuthTokens { expires_at?: number }

/** 로그인 중인 흐름(state → 연결) — 10분 지나면 버린다 */
interface Flow { connId: string; serverUrl: string; verifier: string | null; at: number; /** 이 로그인에서 새로 등록한 앱 정보 — 성공했을 때만 저장(지금 토큰은 옛 앱 정보로만 갱신된다) */ client?: OAuthClientInformationMixed }
const flows = new Map<string, Flow>();
const sweep = () => { const now = Date.now(); for (const [k, f] of flows) if (now - f.at > 10 * 60_000) flows.delete(k); };

/** flowState 가 있으면 새 로그인: 저장된 토큰은 못 본 척하고(갱신 대신 새 로그인) 끝까지 건드리지 않다가, 성공했을 때 한 번에 바꾼다 */
class Provider implements OAuthClientProvider {
  authUrl: URL | null = null;
  constructor(private secrets: SecretStore, private connId: string, private redirect: string, private flowState: string | null, private appClient: boolean) {}
  get redirectUrl() { return this.redirect; }
  get clientMetadata(): OAuthClientMetadata {
    return { client_name: 'Hivelane', redirect_uris: [this.redirect], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: this.appClient ? 'client_secret_post' : 'none' };
  }
  state() { return this.flowState ?? randomBytes(16).toString('hex'); }
  private flow(): Flow | null { return (this.flowState && flows.get(this.flowState)) || null; }
  async clientInformation(): Promise<OAuthClientInformationMixed | undefined> {
    const mine = this.flow()?.client;
    if (mine) return mine;
    const raw = await this.secrets.get(`${this.connId}:client`);
    return raw ? parseJson<OAuthClientInformationMixed | undefined>(raw, undefined) : undefined;
  }
  async saveClientInformation(info: OAuthClientInformationMixed) {
    const f = this.flow();
    if (f) { f.client = info; return; }
    await this.secrets.set(`${this.connId}:client`, JSON.stringify(info));
  }
  async tokens(): Promise<OAuthTokens | undefined> {
    if (this.flowState) return undefined;
    const raw = await this.secrets.get(`${this.connId}:oauth`);
    return raw ? parseJson<OAuthTokens | undefined>(raw, undefined) : undefined;
  }
  async saveTokens(t: OAuthTokens) {
    const client = this.flow()?.client;
    if (client) await this.secrets.set(`${this.connId}:client`, JSON.stringify(client));
    const stored: StoredTokens = { ...t, ...(t.expires_in ? { expires_at: Date.now() + t.expires_in * 1000 } : {}) };
    await this.secrets.set(`${this.connId}:oauth`, JSON.stringify(stored));
    await this.secrets.set(this.connId, t.access_token);
  }
  redirectToAuthorization(url: URL) { this.authUrl = url; }
  saveCodeVerifier(v: string) { const f = this.flow(); if (f) f.verifier = v; }
  codeVerifier() { const f = this.flow(); if (!f?.verifier) throw new Error('no code verifier'); return f.verifier; }
}

/** 로그인 시작: 브라우저로 열 주소를 돌려준다(이미 유효하면 null) */
export async function startLogin(secrets: SecretStore, p: { connId: string; serverUrl: string; redirect: string; appClient: boolean }): Promise<{ url: string | null }> {
  sweep();
  const state = randomBytes(16).toString('hex');
  flows.set(state, { connId: p.connId, serverUrl: p.serverUrl, verifier: null, at: Date.now() });
  const prov = new Provider(secrets, p.connId, p.redirect, state, p.appClient);
  const r = await auth(prov, { serverUrl: p.serverUrl });
  if (r === 'AUTHORIZED') { flows.delete(state); return { url: null }; }
  if (!prov.authUrl) throw new Error('authorization url missing');
  return { url: prov.authUrl.toString() };
}

/** 콜백: state 로 흐름을 찾아 코드 교환 → 토큰 저장 */
export async function finishLogin(secrets: SecretStore, p: { state: string; code: string; redirect: string; appClientOf: (connId: string) => boolean }): Promise<string> {
  const f = flows.get(p.state);
  if (!f) throw new Error('로그인 요청을 찾지 못했습니다(10분이 지났거나 이미 끝남). 다시 「로그인」을 누르세요.');
  const prov = new Provider(secrets, f.connId, p.redirect, p.state, p.appClientOf(f.connId));
  const r = await auth(prov, { serverUrl: f.serverUrl, authorizationCode: p.code });
  flows.delete(p.state);
  if (r !== 'AUTHORIZED') throw new Error('로그인을 끝내지 못했습니다');
  return f.connId;
}

/** 세션 주입 직전: 만료(1분 여유)면 refresh token 으로 갱신. 갱신 못 하면 false */
export async function ensureFresh(secrets: SecretStore, p: { connId: string; serverUrl: string; redirect: string; appClient: boolean }): Promise<boolean> {
  const raw = await secrets.get(`${p.connId}:oauth`);
  if (!raw) return !!(await secrets.get(p.connId)); // 토큰을 직접 넣은 경우
  const t = parseJson<StoredTokens | null>(raw, null);
  if (!t) return false;
  if (!t.expires_at || t.expires_at - Date.now() > 60_000) return true;
  if (!t.refresh_token) return false;
  try {
    const r = await auth(new Provider(secrets, p.connId, p.redirect, null, p.appClient), { serverUrl: p.serverUrl });
    return r === 'AUTHORIZED';
  } catch (e) {
    log.warn(`토큰 갱신 실패 ${p.connId}`, e instanceof Error ? e.message : String(e));
    return false;
  }
}

/** 직접 추가한 MCP 주소가 로그인(OAuth + 동적 등록)을 지원하나: oauth 로그인 가능 · token 토큰 필요 · none 인증 없음 · unknown 확인 못 함 */
export async function detectAuth(serverUrl: string): Promise<'oauth' | 'token' | 'none' | 'unknown'> {
  try {
    const res = await fetch(serverUrl, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'hivelane', version: '1' } } }), signal: AbortSignal.timeout(15_000) });
    if (res.ok) return 'none';
    if (res.status !== 401 && res.status !== 403) return 'unknown';
    const { discoverOAuthServerInfo } = await import('@modelcontextprotocol/sdk/client/auth.js');
    const info = await discoverOAuthServerInfo(serverUrl);
    return info.authorizationServerMetadata?.registration_endpoint ? 'oauth' : 'token';
  } catch { return 'unknown'; }
}

/** 도구 호출이 인증 실패로 돌아왔을 때: 갱신 토큰이 있으면 만료 시각과 상관없이 바로 갱신 */
export async function refreshNow(secrets: SecretStore, p: { connId: string; serverUrl: string; redirect: string; appClient: boolean }): Promise<boolean> {
  const t = parseJson<StoredTokens | null>(await secrets.get(`${p.connId}:oauth`), null);
  if (!t?.refresh_token) return false;
  try { return (await auth(new Provider(secrets, p.connId, p.redirect, null, p.appClient), { serverUrl: p.serverUrl })) === 'AUTHORIZED'; } catch { return false; }
}
