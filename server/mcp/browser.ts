/**
 * 브라우저 조작(1-c) — 조직마다 Playwright MCP 서버 하나(HTTP)를 띄워 총괄·팀 세션이 같이 쓴다.
 * - (가) 전용 브라우저(기본): 조직별 프로필 폴더(~/.hivelane/browser/<org>/profile) · 로그인 유지 · 조직끼리 쿠키 분리
 * - (나) 지금 쓰는 Chrome: Playwright 확장(「Playwright MCP Bridge」)에 붙음 · 연결마다 확장에서 허용
 * 바꾸는 행동(보내기·저장·제출·결제·삭제…)은 승인 규칙(처음 1회 허락 / 위험은 매번)을 따르고, 카드에 지금 화면 스크린샷을 붙인다.
 * 비밀번호 칸 입력은 막는다(사람이 직접 로그인). 여러 팀이 동시에 쓰면 조직 브라우저 잠금으로 차례를 지킨다.
 * 창 숨기기: 크롬을 켜 둔 채 가렸다가, 사람이 할 일(held)이 생기면 그 탭을 그대로 띄우고 끝나면 다시 가린다(chromeHide.ts).
 * 창 수명: Playwright MCP 는 연결이 0이 되면 창을 닫는다(턴이 끝나면 세션 연결이 끊김). 그래서 엔진이 연결 하나(keeper)를 잡고 있고, 닫는 때는 여기(tick)서만 정한다.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { bus } from '../bus.ts';
import { st } from '../i18n.ts';
import { logger } from '../log.ts';
import type { Store } from '../store.ts';
import { canHide, FLAG, relayPath, winCode, writeRelay, type WinInfo, type WinOp } from './chromeHide.ts';
import type { BrowserConfig, McpToolClass } from '../../shared/types.ts';

const log = logger('browser');
export const PLAYWRIGHT_MCP = '@playwright/mcp@0.0.86';
export const DEFAULT_BROWSER: BrowserConfig = { enabled: false, mode: 'dedicated', headless: false, chromeProfile: null, allowed: [], blocked: [], po: true, idleMin: 60, loginHoldMin: 720 };

export function browserConfig(store: Store, orgId: string): BrowserConfig { return { ...DEFAULT_BROWSER, ...store.getKv<Partial<BrowserConfig>>(`browser:${orgId}`, {}) }; }

/* ---------- 바꾸는 행동 판정 ---------- */
/** 위험: 돈·삭제·되돌릴 수 없는 것 */
const DANGER_WORDS = /(결제|주문하기|주문 ?확정|구매|송금|이체|삭제|탈퇴|해지|환불|취소하기|pay|purchase|buy|checkout|order|transfer|delete|remove|refund|unsubscribe|close account)/i;
/** 일반 쓰기: 보내기·저장·제출 등 */
const WRITE_WORDS = /(보내기|전송|발송|저장|제출|등록|게시|올리기|확인|승인|수정|변경|적용|답장|댓글|send|submit|save|post|publish|confirm|apply|update|reply|comment|create|upload|sign up|register)/i;
/** 화면 이동(읽기) */
const NAV_WORDS = /(link|링크|tab|탭|menu|메뉴|검색|search|next|다음|이전|prev|more|더 ?보기|열기|open|닫기|close|필터|filter|정렬|sort|페이지|page)/i;
const PASSWORD = /(password|passwd|비밀번호|암호|패스워드|pin|otp|인증 ?번호|보안 ?코드|cvc|cvv|card number|카드 ?번호)/i;

export interface BrowserAction { cls: McpToolClass; kind: string; deny?: string; url?: string }

const textOf = (v: unknown): string => (typeof v === 'string' ? v : v == null ? '' : JSON.stringify(v));

/** 브라우저 도구 호출 하나의 판정. 읽기(자동) / 쓰기(처음 1회 허락) / 위험(매번) / 거절(비밀번호 등) */
export function classifyBrowser(tool: string, input: Record<string, unknown> | null | undefined, cfg: Pick<BrowserConfig, 'allowed' | 'blocked'>): BrowserAction {
  const i = input ?? {};
  const el = `${textOf(i.element)} ${textOf(i.ref)}`;
  switch (tool) {
    case 'browser_navigate': {
      const url = textOf(i.url);
      const host = hostOf(url);
      const no = host ? siteRule(host, cfg) : null;
      if (no) return { cls: 'read', kind: 'navigate', deny: no };
      return { cls: 'read', kind: 'navigate', url };
    }
    case 'browser_type':
      if (PASSWORD.test(el)) return { cls: 'danger', kind: 'password', deny: st('비밀번호·인증번호 칸은 AI 가 입력하지 않습니다. 사람에게 창을 띄워 부탁하세요(팀은 ask_human 의 browser: true, 총괄은 ask_browser).') };
      return i.submit ? { cls: 'write', kind: 'submit' } : { cls: 'read', kind: 'type' };
    case 'browser_fill_form': {
      const fields = textOf(i.fields);
      if (PASSWORD.test(fields)) return { cls: 'danger', kind: 'password', deny: st('비밀번호·인증번호 칸은 AI 가 입력하지 않습니다. 사람에게 창을 띄워 부탁하세요(팀은 ask_human 의 browser: true, 총괄은 ask_browser).') };
      return { cls: 'read', kind: 'fill' };
    }
    case 'browser_click': {
      // 링크·탭·메뉴는 화면 이동(읽기) — 「결제 내역 링크」 같은 것
      if (/(\blink\b|링크|\btab\b|탭|\bmenu\b|메뉴)/i.test(el)) return { cls: 'read', kind: 'click' };
      if (DANGER_WORDS.test(el)) return { cls: 'danger', kind: `click:${(el.match(DANGER_WORDS)?.[0] ?? '').toLowerCase()}` };
      if (WRITE_WORDS.test(el)) return { cls: 'write', kind: `click:${(el.match(WRITE_WORDS)?.[0] ?? '').toLowerCase()}` };
      if (NAV_WORDS.test(el)) return { cls: 'read', kind: 'click' };
      // 무엇을 누르는지 애매한 버튼은 승인(처음 1회)
      if (/(button|버튼|submit)/i.test(el)) return { cls: 'write', kind: 'click:button' };
      return { cls: 'read', kind: 'click' };
    }
    case 'browser_press_key': return /^enter$/i.test(textOf(i.key)) ? { cls: 'write', kind: 'enter' } : { cls: 'read', kind: 'key' };
    case 'browser_file_upload': return { cls: 'danger', kind: 'upload' };
    case 'browser_evaluate':
    case 'browser_run_code_unsafe': return { cls: 'danger', kind: 'script' };
    case 'browser_drag':
    case 'browser_drop': return { cls: 'write', kind: 'drag' };
    default: return { cls: 'read', kind: tool.replace(/^browser_/, '') };
  }
}

/** 「막을 사이트」·「허용 사이트」에 걸리면 거절 이유 */
export function siteRule(host: string, cfg: Pick<BrowserConfig, 'allowed' | 'blocked'>): string | null {
  if (cfg.blocked.some((d) => matchDomain(host, d))) return st('이 조직에서 막은 사이트입니다: {host}', { host });
  if (cfg.allowed.length && !cfg.allowed.some((d) => matchDomain(host, d))) return st('이 조직의 허용 목록에 없는 사이트입니다: {host}', { host });
  return null;
}

export function hostOf(url: string): string | null { try { return new URL(url).hostname.toLowerCase(); } catch { return null; } }
/** example.com 은 example.com·*.example.com 모두 */
export function matchDomain(host: string, pattern: string): boolean {
  const p = pattern.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^\*\./, '').replace(/\/.*$/, '');
  return !!p && (host === p || host.endsWith(`.${p}`));
}

/* ---------- 조직 브라우저 잠금(탭 충돌 방지) ---------- */
const LOCK_IDLE_MS = 90_000;
const LOCK_WAIT_MS = 120_000;

/* ---------- 프로세스 ---------- */
interface Proc { child: ChildProcess; port: number; url: string; key: string; ready: Promise<boolean> }
interface Keeper { client: Client; url: string }
/** 창을 쓴 쪽(팀 id · po · user)마다 마지막 사용 시각과 사람을 기다리는지 */
interface Use { at: number; login: boolean; waiting: boolean }
/** 쓴 쪽의 지금 상태: busy = 턴이 도는 중 · waiting = 사람의 답을 기다림 */
export type HolderState = 'busy' | 'waiting' | 'none';
const TICK_MS = 30_000;
/** 답을 마치며 사람에게 로그인을 부탁했나 */
const LOGIN_ASK = /(로그인|2단계|인증|캡차|log ?in|sign ?in|captcha|verification|two-factor|2fa)/i;
/** 사람이 이 브라우저 창에서 직접 할 일 하나(로그인·2단계 인증·캡차) */
export interface Held {
  id: string; holder: string; url: string;
  /** 크롬의 탭 번호. 탭이 닫혔거나 브라우저를 다시 켰으면 null(다음에 열 때 주소로 새로 연다) */ target: string | null;
  /** 이 주소에 닿으면 끝난 것으로 본다(AI 가 분명히 준 것만) */ doneUrl: string | null;
  /** 부탁받자마자 창을 띄우는가(글자 추측으로 붙은 것은 단추만) */ auto: boolean;
  shown: boolean; at: number; hits?: number;
}
const WATCH_MS = 3_000;
/** 답·부탁 글이 로그인 부탁으로 보이는가(보조: 단추만 붙인다) */
export const asksLogin = (text: string): boolean => LOGIN_ASK.test(text);
/** 끝난 주소인가: 같은 사이트이고 경로가 그 아래 */
export function atDone(url: string, done: string): boolean {
  try { const u = new URL(url), d = new URL(done); const p = d.pathname.replace(/\/+$/, ''); return u.origin === d.origin && (u.pathname === p || u.pathname.startsWith(`${p}/`)); } catch { return false; }
}
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class BrowserHub {
  private procs = new Map<string, Proc>();
  private locks = new Map<string, { holder: string; at: number }>();
  private keepers = new Map<string, Keeper>();
  private keeping = new Map<string, Promise<Client>>();
  private uses = new Map<string, Map<string, Use>>();
  private ports = new Map<string, number>();
  /** 창 숨기기가 켜져 있어도 사람이 로그인하도록 보이는 창으로 연 조직(그 창이 닫힐 때까지) */
  private visible = new Set<string>();
  private held = new Map<string, Held[]>();
  private winq = new Map<string, Promise<unknown>>();
  private watcher: NodeJS.Timeout | null = null;
  private watching = false;
  /** 그 부탁이 아직 살아 있나(답했거나 팀이 끝났으면 false → 창을 다시 숨긴다) */
  stillAsked: (orgId: string, h: Held) => boolean = () => true;
  /** 끝난 주소에 닿음 → 답이 온 것처럼 이어서 하게 */
  onDone: (orgId: string, h: Held) => void = () => {};
  private queues = new Map<string, Promise<unknown>>();
  private timer: NodeJS.Timeout | null = null;
  /** 창을 쓴 팀·총괄의 지금 상태(index.ts 가 넣는다) */
  holderState: (orgId: string, holder: string) => HolderState = () => 'none';
  constructor(private store: Store, private home: string, private spawnFn: typeof spawn = spawn, private hides: () => boolean = canHide) {}

  /** 조직마다 띄우기·멈추기를 한 번에 하나씩(같은 프로필로 둘이 뜨지 않게) */
  private serial<T>(orgId: string, fn: () => Promise<T>): Promise<T> {
    const p = (this.queues.get(orgId) ?? Promise.resolve()).then(fn, fn);
    this.queues.set(orgId, p.catch(() => undefined));
    return p;
  }

  dirOf(orgId: string): string { return join(this.home, 'browser', orgId.replace(/[^a-z0-9-]/gi, '')); }
  config(orgId: string): BrowserConfig { return browserConfig(this.store, orgId); }
  setConfig(orgId: string, patch: Partial<BrowserConfig>): BrowserConfig {
    const before = this.keyOf(orgId);
    const next = { ...this.config(orgId), ...patch };
    next.allowed = [...new Set(next.allowed.map((d) => d.trim()).filter(Boolean))].slice(0, 100);
    next.blocked = [...new Set(next.blocked.map((d) => d.trim()).filter(Boolean))].slice(0, 100);
    this.store.setKv(`browser:${orgId}`, next);
    // 방식·도메인이 바뀌면 다음 사용 때 새로 띄운다(닫는 시간·총괄 사용만 바꾸면 열린 창은 그대로)
    if (!next.enabled || 'headless' in patch || this.keyOf(orgId) !== before) void this.stop(orgId);
    bus.changed('mcp');
    return next;
  }
  status(orgId: string): { running: boolean; url: string | null } { const p = this.procs.get(orgId); return { running: !!p && p.child.exitCode == null, url: p?.url ?? null }; }

  private keyOf(orgId: string): string { return JSON.stringify(this.argsFor(orgId, 0)); }
  private argsFor(orgId: string, port: number): string[] {
    const c = this.config(orgId);
    const dir = this.dirOf(orgId);
    const a = ['-y', PLAYWRIGHT_MCP, '--port', String(port), '--host', '127.0.0.1', '--output-dir', join(dir, 'out'), '--image-responses', 'omit'];
    if (c.mode === 'chrome') {
      a.push('--extension', '--session-name', `Hivelane ${this.store.getOrg(orgId)?.name ?? orgId}`.slice(0, 40));
      if (c.chromeProfile) a.push('--profile-dir-name', c.chromeProfile);
    } else {
      a.push('--user-data-dir', join(dir, 'profile'), '--shared-browser-context', '--idle-timeout', '0');
      if (this.hiding(orgId)) a.push('--executable-path', relayPath(this.home));
      else if (c.headless && !this.visible.has(orgId)) a.push('--headless');
    }
    if (c.allowed.length) a.push('--allowed-origins', c.allowed.join(';'));
    if (c.blocked.length) a.push('--blocked-origins', c.blocked.join(';'));
    return a;
  }

  /** 크롬을 켜 둔 채 가리는 방식을 쓰는가 */
  private hiding(orgId: string): boolean { const c = this.config(orgId); return c.mode === 'dedicated' && c.headless && this.hides(); }
  private flag(orgId: string): string { return join(this.dirOf(orgId), FLAG); }

  /** 조직 브라우저 서버 주소(필요하면 띄운다) */
  ensure(orgId: string): Promise<string> { return this.serial(orgId, () => this.start(orgId)); }

  private async start(orgId: string): Promise<string> {
    const c = this.config(orgId);
    const key = this.keyOf(orgId);
    const cur = this.procs.get(orgId);
    if (cur && cur.child.exitCode == null && cur.key === key) { if (await cur.ready) return cur.url; }
    if (cur) await this.shut(orgId);
    // 지난 서버가 갑자기 꺼지며 남긴 것(같은 프로필이면 새 창이 뜨지 못한다)
    await this.killLeft(orgId);
    const dir = this.dirOf(orgId);
    mkdirSync(join(dir, 'out'), { recursive: true, mode: 0o700 });
    if (c.mode === 'dedicated') mkdirSync(join(dir, 'profile'), { recursive: true, mode: 0o700 });
    rmSync(this.flag(orgId), { force: true });
    if (this.hiding(orgId)) writeRelay(this.home);
    const port = await freePort(this.ports.get(orgId));
    this.ports.set(orgId, port);
    // cwd = out: 스크린샷 같은 파일이 조직 폴더 안에만 남게 · 심박 제한은 넉넉히(기본 5초면 서버가 잠깐 바쁠 때 연결이 끊겨 창이 닫힌다)
    const child = this.spawnFn('npx', this.argsFor(orgId, port), { cwd: join(dir, 'out'), stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PLAYWRIGHT_MCP_PING_TIMEOUT_MS: '60000' } });
    child.stderr?.on('data', (b: Buffer) => log.debug(`playwright(${orgId})`, b.toString().trim().slice(0, 300)));
    child.on('exit', (code) => { log.info(`브라우저 서버 종료 ${orgId} (${code})`); if (this.procs.get(orgId)?.child === child) { this.procs.delete(orgId); this.dropKeeper(orgId); this.lost(orgId); } bus.changed('mcp'); });
    const url = `http://127.0.0.1:${port}/mcp`;
    const ready = waitPort(port, 90_000);
    this.procs.set(orgId, { child, port, url, key, ready });
    if (!(await ready)) { await this.shut(orgId); throw new Error(st('브라우저 서버를 띄우지 못했습니다(Node·네트워크 확인)')); }
    bus.changed('mcp');
    return url;
  }

  /** 멈추기: 창·서버를 끄고 남은 프로세스가 없을 때까지 본다 */
  async stop(orgId: string): Promise<void> {
    await this.serial(orgId, async () => { this.uses.delete(orgId); this.visible.delete(orgId); await this.shut(orgId); this.lost(orgId); });
  }
  private async shut(orgId: string): Promise<void> {
    const p = this.procs.get(orgId);
    if (!p) return;
    this.procs.delete(orgId);
    this.dropKeeper(orgId);
    this.lost(orgId);
    p.child.kill('SIGTERM');
    for (let i = 0; i < 25 && (await this.left(orgId)).length; i++) await sleep(200);
    await this.killLeft(orgId);
    bus.changed('mcp');
  }
  async stopAll(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.watcher) clearInterval(this.watcher);
    this.watcher = null;
    await Promise.all([...this.procs.keys()].map((id) => this.stop(id)));
  }

  /** 이 조직 폴더를 쓰는 브라우저 서버·크롬 프로세스(우리가 띄운 인자로만 찾는다 — 사용자의 Chrome 은 해당 없음) */
  private async left(orgId: string, only: 'all' | 'chrome' = 'all'): Promise<number[]> {
    const dir = this.dirOf(orgId);
    const chrome = `--user-data-dir=${join(dir, 'profile')}`;
    const srv = `--output-dir ${join(dir, 'out')}`;
    const has = (cmd: string, arg: string) => `${cmd} `.includes(`${arg} `);
    return (await listProcs()).filter((p) => p.pid !== process.pid && !p.cmd.includes(' --type=') && (has(p.cmd, chrome) || (only === 'all' && has(p.cmd, srv)))).map((p) => p.pid);
  }
  private async killLeft(orgId: string, only: 'all' | 'chrome' = 'all'): Promise<void> {
    for (const sig of ['SIGTERM', 'SIGKILL'] as const) {
      const pids = await this.left(orgId, only);
      if (!pids.length) return;
      log.info(`남은 브라우저 프로세스 정리 ${orgId} ${sig} ${pids.join(',')}`);
      for (const pid of pids) { try { process.kill(pid, sig); } catch { /* 이미 끝남 */ } }
      for (let i = 0; i < 20 && (await this.left(orgId, only)).length; i++) await sleep(150);
    }
  }
  /** 서버를 켤 때: 지난 서버가 남긴 것을 모든 조직에서 치운다 · 방치된 창 보기 시작 */
  async begin(): Promise<void> {
    this.timer ??= setInterval(() => void this.tick().catch((e) => log.warn('창 정리 실패', e)), TICK_MS);
    this.timer.unref();
    // 재시작 전에 부탁해 둔 것: 탭은 사라졌으니 「창 열기」를 누르면 그 주소로 새로 연다(저절로 띄우지는 않는다)
    for (const o of this.store.listOrgs()) {
      const l = this.store.getKv<Held[]>(`browserheld:${o.id}`, []).filter((h) => h.holder !== 'user');
      if (l.length) this.setHeld(o.id, l.map((h) => ({ ...h, target: null, shown: false })));
    }
    for (const o of this.store.listOrgs()) await this.serial(o.id, async () => { if (!this.procs.has(o.id)) await this.killLeft(o.id); });
  }

  /* ---------- 창 유지(keeper) ---------- */
  private dropKeeper(orgId: string): void {
    const k = this.keepers.get(orgId);
    this.keepers.delete(orgId);
    if (k) void k.client.close().catch(() => {});
  }
  /** 엔진 연결을 붙인다. 도구를 한 번 불러야 Playwright 가 연결로 센다(사용자가 창을 닫았으면 이때 다시 열린다) */
  private hold(orgId: string): Promise<Client> {
    const on = this.keeping.get(orgId);
    if (on) return on;
    const p = (async () => {
      const url = await this.ensure(orgId);
      const k = this.keepers.get(orgId);
      if (k?.url === url) {
        try { await ping(k.client); return k.client; } catch (e) { log.debug('유지 연결을 다시 만듦', e instanceof Error ? e.message : String(e)); }
      }
      this.dropKeeper(orgId);
      const client = new Client({ name: 'hivelane-keeper', version: '1' });
      client.onclose = () => { if (this.keepers.get(orgId)?.client === client) this.keepers.delete(orgId); };
      try { await client.connect(new StreamableHTTPClientTransport(new URL(url))); await ping(client); } catch (e) { await client.close().catch(() => {}); throw e; }
      this.keepers.set(orgId, { client, url });
      return client;
    })().finally(() => this.keeping.delete(orgId));
    this.keeping.set(orgId, p);
    return p;
  }
  private touch(orgId: string, holder: string, login: boolean): void {
    const m = this.uses.get(orgId) ?? new Map<string, Use>();
    this.uses.set(orgId, m);
    // AI 가 다시 쓰기 시작했으면 「맥에서 열어 로그인」 기다림은 끝
    if (holder !== 'user') m.delete('user');
    m.set(holder, { at: Date.now(), login, waiting: login });
  }
  /** 세션이 브라우저 도구를 쓰기 직전: 턴이 끝나도 창이 남게 엔진 연결을 먼저 붙인다 */
  async use(orgId: string, holder: string): Promise<void> {
    this.touch(orgId, holder, false);
    // 확장 방식은 연결마다 사용자가 허용해야 하고 창도 사용자의 것이라 붙이지 않는다
    if (this.config(orgId).mode !== 'dedicated') return;
    await this.hold(orgId).catch((e) => log.warn('창 유지 연결 실패', e instanceof Error ? e.message : String(e)));
  }
  /** 답을 마친 쪽이 로그인을 부탁했으면 오래 기다린다(팀은 holderState 로 안다) */
  replied(orgId: string, holder: string, text: string): void {
    const u = this.uses.get(orgId)?.get(holder);
    if (u && !u.login && LOGIN_ASK.test(text)) { u.at = Date.now(); u.login = u.waiting = true; }
  }
  /** 다른 쪽이 사람의 로그인·답을 기다리며 열어 둔 창인가(그 탭을 덮어쓰지 않게) */
  waitingOther(orgId: string, holder: string): boolean {
    return [...(this.uses.get(orgId) ?? [])].some(([h, u]) => h !== holder && h !== 'user' && (u.login || this.holderState(orgId, h) === 'waiting'));
  }
  /** 「맥에서 열어 로그인」: 새 탭으로 열고, 창 숨기기가 켜져 있어도 보이게 한다(「다시 숨기기」를 누르거나 탭을 닫을 때까지) */
  async open(orgId: string, url: string): Promise<void> {
    this.touch(orgId, 'user', true);
    if (this.config(orgId).mode !== 'dedicated') {
      const r = await (await this.hold(orgId)).callTool({ name: 'browser_tabs', arguments: { action: 'new', url } });
      if (r.isError) throw new Error(textOut(r) || 'browser error');
      return;
    }
    const h: Held = { id: randomUUID().slice(0, 8), holder: 'user', url, target: null, doneUrl: null, auto: true, shown: false, at: Date.now() };
    this.setHeld(orgId, [...this.heldOf(orgId).filter((x) => x.holder !== 'user'), h]);
    try { await this.show(orgId, h.id, true); } catch (e) { this.release(orgId, h.id); throw e; }
  }

  /* ---------- 사람이 할 일: 띄우기 · 다시 숨기기 ---------- */
  heldOf(orgId: string): Held[] { return this.held.get(orgId) ?? []; }
  private setHeld(orgId: string, l: Held[]): void {
    if (l.length) this.held.set(orgId, l); else this.held.delete(orgId);
    this.store.setKv(`browserheld:${orgId}`, l);
    if (l.length && !this.watcher) { this.watcher = setInterval(() => void this.watch(), WATCH_MS); this.watcher.unref(); }
    if (!this.held.size && this.watcher) { clearInterval(this.watcher); this.watcher = null; }
    bus.changed('mcp');
  }
  /** 브라우저가 꺼짐: 탭 번호는 더 쓸 수 없다(부탁은 남아 「창 열기」로 다시 연다) */
  private lost(orgId: string): void {
    rmSync(this.flag(orgId), { force: true });
    const l = this.heldOf(orgId);
    if (l.length) this.setHeld(orgId, l.filter((h) => h.holder !== 'user' || !h.target).map((h) => ({ ...h, target: null, shown: false })));
  }
  private patch(orgId: string, id: string, p: Partial<Held>): void { this.setHeld(orgId, this.heldOf(orgId).map((h) => (h.id === id ? { ...h, ...p } : h))); }

  /** 팀·총괄이 사람에게 창에서 할 일을 부탁함. auto 면 지금 띄운다(먼저 띄운 것이 있으면 그것이 끝난 뒤) */
  askHeld(orgId: string, holder: string, a: { page: WinInfo; doneUrl?: string | null; auto: boolean; id?: string }): Held {
    const h: Held = { id: a.id ?? randomUUID().slice(0, 8), holder, url: a.page.url, target: a.page.target, doneUrl: a.doneUrl ?? null, auto: a.auto, shown: false, at: Date.now() };
    const u = this.uses.get(orgId)?.get(holder);
    if (u) { u.at = Date.now(); u.login = u.waiting = true; }
    this.setHeld(orgId, [...this.heldOf(orgId).filter((x) => x.holder !== holder), h]);
    if (h.auto) this.next(orgId);
    return h;
  }
  /** 아무것도 띄우지 않은 상태면 기다리던 부탁 중 가장 먼저 온 것을 띄운다 */
  private next(orgId: string): void {
    const l = this.heldOf(orgId);
    const h = l.some((x) => x.shown) ? null : l.find((x) => x.auto && x.target);
    if (h) void this.show(orgId, h.id, false).catch((e) => log.warn('창 띄우기 실패', e instanceof Error ? e.message : String(e)));
  }
  private inWin<T>(orgId: string, fn: () => Promise<T>): Promise<T> {
    const p = (this.winq.get(orgId) ?? Promise.resolve()).then(fn, fn);
    this.winq.set(orgId, p.catch(() => undefined));
    return p;
  }
  private async win(orgId: string, target: string | null, op: WinOp): Promise<WinInfo | null> {
    const r = await (await this.hold(orgId)).callTool({ name: 'browser_run_code_unsafe', arguments: { code: winCode(target, op) } }, undefined, { timeout: 20_000 });
    if (r.isError) throw new Error(textOut(r) || 'browser error');
    const got = /^### Result\n(.*)$/m.exec(textOut(r));
    return got ? (JSON.parse(got[1]!) as WinInfo | null) : null;
  }
  /**
   * 그 부탁의 탭을 띄운다. focus = 사용자가 맥에서 「창 열기」를 누름(크롬을 앞으로).
   * 아니면 키 입력은 쓰던 앱에 둔 채 창만 맨 앞에 보인다. 탭이 없어졌으면 그 주소로 새로 연다. 없는 부탁이면 false
   */
  show(orgId: string, id: string, focus: boolean): Promise<boolean> {
    return this.inWin(orgId, async () => {
      const find = () => this.heldOf(orgId).find((h) => h.id === id);
      if (!find()) return false;
      const hiding = this.hiding(orgId);
      // 창을 숨겼다 띄울 수 없는 곳(맥이 아님): 예전처럼 보이는 브라우저로 다시 켠다
      if (this.config(orgId).headless && !hiding) this.visible.add(orgId);
      await this.hold(orgId);
      let target = find()?.target ?? null;
      let page = target ? await this.win(orgId, target, 'info') : null;
      if (!page) {
        const h = find();
        if (!h) return false;
        const r = await (await this.hold(orgId)).callTool({ name: 'browser_tabs', arguments: { action: 'new', url: h.url } });
        if (r.isError) throw new Error(textOut(r) || 'browser error');
        page = await this.win(orgId, null, 'info');
        if (!page) throw new Error(st('브라우저 창을 열지 못했습니다'));
        target = page.target;
        this.patch(orgId, id, { target });
      }
      const others = this.heldOf(orgId).filter((h) => h.shown && h.id !== id);
      if (hiding) {
        if (!focus && page.pages > 1 && (others.length || !existsSync(this.flag(orgId)))) {
          // 탭을 고르면 크롬이 앞으로 나온다. 가린 채로 고르면 지킴이가 곧바로 되돌린다
          if (existsSync(this.flag(orgId))) { rmSync(this.flag(orgId), { force: true }); await sleep(400); }
          await this.win(orgId, target, 'select');
          await sleep(250);
        }
        // 기다리는 사이 답이 왔으면 띄우지 않는다
        if (!find()) return false;
        writeFileSync(this.flag(orgId), '');
        await sleep(400);
      }
      await this.win(orgId, target, focus ? 'front' : 'raise');
      if (!find()) { this.settle(orgId); return false; }
      this.setHeld(orgId, this.heldOf(orgId).map((h) => ({ ...h, shown: h.id === id })));
      return true;
    });
  }
  /** 부탁이 끝남(답함·완료 확인·팀 종료): 다음 부탁을 띄우거나 창을 다시 숨긴다 */
  release(orgId: string, id: string): void {
    const l = this.heldOf(orgId);
    if (!l.some((h) => h.id === id)) return;
    this.setHeld(orgId, l.filter((h) => h.id !== id));
    this.settle(orgId);
  }
  releaseBy(orgId: string, holder: string): boolean {
    const l = this.heldOf(orgId).filter((h) => h.holder === holder);
    for (const h of l) this.release(orgId, h.id);
    return l.length > 0;
  }
  private settle(orgId: string): void {
    if (this.heldOf(orgId).some((h) => h.shown)) return;
    rmSync(this.flag(orgId), { force: true });
    this.next(orgId);
  }
  /** 부탁이 살아 있는지 · 끝난 주소에 닿았는지 · 사용자가 탭을 닫았는지 */
  async watch(): Promise<void> {
    if (this.watching) return;
    this.watching = true;
    try {
      for (const [orgId, l] of [...this.held]) for (const h of l) {
        if (h.holder !== 'user' && !this.stillAsked(orgId, h)) { this.release(orgId, h.id); continue; }
        if (!h.target || !h.shown || !this.keepers.has(orgId)) continue;
        // 사용자가 크롬을 껐으면 물어보는 것만으로 다시 켜진다 → 먼저 있는지 본다
        if (!(await this.left(orgId, 'chrome')).length) { this.lost(orgId); break; }
        const p = await this.win(orgId, h.target, 'info').catch(() => undefined);
        if (p === undefined || !this.heldOf(orgId).some((x) => x.id === h.id)) continue;
        if (!p) {
          if (h.holder === 'user') this.release(orgId, h.id); else { this.patch(orgId, h.id, { target: null, shown: false }); this.settle(orgId); }
          continue;
        }
        if (!h.doneUrl) continue;
        const hits = atDone(p.url, h.doneUrl) && !p.secret ? (h.hits ?? 0) + 1 : 0;
        if (hits !== (h.hits ?? 0)) this.patch(orgId, h.id, { hits });
        // 지나가는 중간 화면이 아닌지 두 번 이어서 본다
        if (hits >= 2) { this.release(orgId, h.id); this.onDone(orgId, h); }
      }
    } catch (e) { log.warn('창 확인 실패', e instanceof Error ? e.message : String(e)); } finally { this.watching = false; }
  }
  /** 사람이 쓰는 중인 탭인가 */
  isHeld(orgId: string, target: string): boolean { return this.heldOf(orgId).some((h) => h.target === target); }

  /** 방치된 창 닫기(30초마다). 로그인·답을 기다리는 중이면 loginHoldMin 까지 남긴다 */
  async tick(now = Date.now()): Promise<void> {
    for (const [orgId, m] of [...this.uses]) {
      const c = this.config(orgId);
      let keep = false;
      for (const [h, u] of m) {
        const s = h === 'user' ? 'none' : this.holderState(orgId, h);
        const waiting = s !== 'busy' && (s === 'waiting' || u.login);
        // 일하는 중이거나 막 답을 받았으면 지금 쓴 것으로 친다(오래 기다린 뒤 이어 가자마자 닫히지 않게)
        if (s === 'busy' || (u.waiting && !waiting)) u.at = Math.max(u.at, now);
        u.waiting = waiting;
        const limit = waiting ? (c.loginHoldMin && c.idleMin ? Math.max(c.loginHoldMin, c.idleMin) : 0) : c.idleMin;
        if (!limit || now - u.at < limit * 60_000) keep = true;
      }
      if (!keep) await this.closeWindow(orgId, m);
    }
  }
  private closeWindow(orgId: string, seen: Map<string, Use>): Promise<void> {
    const at = Math.max(...[...seen.values()].map((u) => u.at));
    return this.serial(orgId, async () => {
      // 줄을 기다리는 사이 다시 쓰기 시작했으면 그만둔다
      if (this.uses.get(orgId) !== seen || [...seen.values()].some((u) => u.at > at)) return;
      this.uses.delete(orgId);
      log.info(`오래 쓰지 않은 브라우저 창을 닫음 ${orgId}`);
      if (this.visible.delete(orgId)) { await this.shut(orgId); return; }
      this.dropKeeper(orgId);
      this.lost(orgId);
      // 서버는 두고 창만 닫는다(로그인은 프로필에 남고, 다음에 쓸 때 다시 열린다)
      if (this.config(orgId).mode === 'dedicated') await this.killLeft(orgId, 'chrome');
      bus.changed('mcp');
    });
  }

  /** 조직 브라우저의 도구 하나를 직접 부른다(승인 카드 스크린샷) */
  async call(orgId: string, name: string, args: Record<string, unknown>): Promise<string> {
    const url = await this.ensure(orgId);
    const client = new Client({ name: 'hivelane-browser', version: '1' });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(url)));
      return textOut(await client.callTool({ name, arguments: args }));
    } finally { await client.close().catch(() => {}); }
  }

  /** 지금 화면 스크린샷(승인 카드용) → 파일 이름. 실패하면 null */
  async screenshot(orgId: string): Promise<string | null> {
    // 사람이 창에서 입력하는 중이면 찍지 않는다(입력값이 그림에 남지 않게)
    if (!this.status(orgId).running || this.heldOf(orgId).some((h) => h.shown)) return null;
    const file = `approve-${Date.now()}.png`;
    try {
      await this.call(orgId, 'browser_take_screenshot', { filename: file });
      this.prune(orgId);
      return existsSync(join(this.dirOf(orgId), 'out', file)) ? file : null;
    } catch (e) { log.warn('승인 스크린샷 실패', e instanceof Error ? e.message : String(e)); return null; }
  }
  shotPath(orgId: string, file: string): string | null {
    if (!/^[\w.-]+\.png$/.test(file)) return null;
    const p = join(this.dirOf(orgId), 'out', file);
    return existsSync(p) ? p : null;
  }
  /** 7일 지난 스크린샷 지우기 */
  private prune(orgId: string): void {
    const out = join(this.dirOf(orgId), 'out');
    try { for (const f of readdirSync(out)) { const p = join(out, f); if (Date.now() - statSync(p).mtimeMs > 7 * 86400_000) rmSync(p, { force: true }); } } catch { /* 없으면 그만 */ }
  }
  /** 로그아웃(프로필 지우기) — 전용 브라우저만 */
  async resetProfile(orgId: string): Promise<void> {
    await this.stop(orgId);
    rmSync(join(this.dirOf(orgId), 'profile'), { recursive: true, force: true });
  }

  /** 조직 브라우저 차례 잡기: 다른 쪽이 90초 안에 썼으면 최대 2분 기다린다 */
  async acquire(orgId: string, holder: string, signal?: AbortSignal): Promise<{ ok: true } | { ok: false; reason: string }> {
    const t0 = Date.now();
    for (;;) {
      const l = this.locks.get(orgId);
      if (!l || l.holder === holder || Date.now() - l.at > LOCK_IDLE_MS) { this.locks.set(orgId, { holder, at: Date.now() }); return { ok: true }; }
      if (signal?.aborted) return { ok: false, reason: st('취소됨') };
      if (Date.now() - t0 > LOCK_WAIT_MS) return { ok: false, reason: st('다른 쪽({holder})이 이 조직 브라우저를 쓰는 중입니다. 잠시 뒤 다시 하거나 다른 일을 먼저 하세요.', { holder: l.holder }) };
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  unlock(orgId: string, holder: string): void { if (this.locks.get(orgId)?.holder === holder) this.locks.delete(orgId); }
  lockOf(orgId: string): { holder: string; at: number } | null { return this.locks.get(orgId) ?? null; }
}

const textOut = (r: object): string => ((r as { content?: { type: string; text?: string }[] }).content ?? []).map((c) => c.text ?? '').join('\n');
async function ping(c: Client): Promise<void> {
  const r = await c.callTool({ name: 'browser_tabs', arguments: { action: 'list' } }, undefined, { timeout: 30_000 });
  if (r.isError) throw new Error(textOut(r));
}
function listProcs(): Promise<{ pid: number; cmd: string }[]> {
  return new Promise((ok) => execFile('ps', ['-axww', '-o', 'pid=,command='], { maxBuffer: 32 * 1024 * 1024 }, (_e, out) => ok(String(out ?? '').split('\n').flatMap((l) => { const m = /^\s*(\d+)\s+(.*)$/.exec(l); return m ? [{ pid: Number(m[1]), cmd: m[2]! }] : []; }))));
}
/** 빈 포트. 전에 쓰던 번호가 비어 있으면 그것(다시 띄워도 세션이 아는 주소가 그대로) */
async function freePort(want = 0): Promise<number> {
  if (want) { const p = await freePortAt(want).catch(() => 0); if (p) return p; }
  return freePortAt(0);
}
function freePortAt(n: number): Promise<number> {
  return new Promise((ok, fail) => {
    const s = createServer();
    s.listen(n, '127.0.0.1', () => { const a = s.address(); const p = typeof a === 'object' && a ? a.port : 0; s.close(() => ok(p)); });
    s.on('error', fail);
  });
}
async function waitPort(port: number, ms: number): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const ok = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'GET' }).then(() => true).catch(() => false);
    if (ok) return true;
    await new Promise((r) => setTimeout(r, 700));
  }
  return false;
}
