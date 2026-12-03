/**
 * 브라우저 조작(1-c) — 조직마다 Playwright MCP 서버 하나(HTTP)를 띄워 총괄·팀 세션이 같이 쓴다.
 * - (가) 전용 브라우저(기본): 조직별 프로필 폴더(~/.hivelane/browser/<org>/profile) · 로그인 유지 · 조직끼리 쿠키 분리
 * - (나) 지금 쓰는 Chrome: Playwright 확장(「Playwright MCP Bridge」)에 붙음 · 연결마다 확장에서 허용
 * 바꾸는 행동(보내기·저장·제출·결제·삭제…)은 승인 규칙(처음 1회 허락 / 위험은 매번)을 따르고, 카드에 지금 화면 스크린샷을 붙인다.
 * 비밀번호 칸 입력은 막는다(사람이 직접 로그인). 여러 팀이 동시에 쓰면 조직 브라우저 잠금으로 차례를 지킨다.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { bus } from '../bus.ts';
import { st } from '../i18n.ts';
import { logger } from '../log.ts';
import type { Store } from '../store.ts';
import type { BrowserConfig, McpToolClass } from '../../shared/types.ts';

const log = logger('browser');
export const PLAYWRIGHT_MCP = '@playwright/mcp@0.0.86';
export const DEFAULT_BROWSER: BrowserConfig = { enabled: false, mode: 'dedicated', headless: false, chromeProfile: null, allowed: [], blocked: [], po: true };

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
      if (host && cfg.blocked.some((d) => matchDomain(host, d))) return { cls: 'read', kind: 'navigate', deny: st('이 조직에서 막은 사이트입니다: {host}', { host }) };
      if (host && cfg.allowed.length && !cfg.allowed.some((d) => matchDomain(host, d))) return { cls: 'read', kind: 'navigate', deny: st('이 조직의 허용 목록에 없는 사이트입니다: {host}', { host }) };
      return { cls: 'read', kind: 'navigate', url };
    }
    case 'browser_type':
      if (PASSWORD.test(el)) return { cls: 'danger', kind: 'password', deny: st('비밀번호·인증번호 칸은 AI 가 입력하지 않습니다. ask_human 으로 「맥에서 로그인해 주세요」라고 부탁하세요.') };
      return i.submit ? { cls: 'write', kind: 'submit' } : { cls: 'read', kind: 'type' };
    case 'browser_fill_form': {
      const fields = textOf(i.fields);
      if (PASSWORD.test(fields)) return { cls: 'danger', kind: 'password', deny: st('비밀번호·인증번호 칸은 AI 가 입력하지 않습니다. ask_human 으로 「맥에서 로그인해 주세요」라고 부탁하세요.') };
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

export class BrowserHub {
  private procs = new Map<string, Proc>();
  private locks = new Map<string, { holder: string; at: number }>();
  constructor(private store: Store, private home: string, private spawnFn: typeof spawn = spawn) {}

  dirOf(orgId: string): string { return join(this.home, 'browser', orgId.replace(/[^a-z0-9-]/gi, '')); }
  config(orgId: string): BrowserConfig { return browserConfig(this.store, orgId); }
  setConfig(orgId: string, patch: Partial<BrowserConfig>): BrowserConfig {
    const next = { ...this.config(orgId), ...patch };
    next.allowed = [...new Set(next.allowed.map((d) => d.trim()).filter(Boolean))].slice(0, 100);
    next.blocked = [...new Set(next.blocked.map((d) => d.trim()).filter(Boolean))].slice(0, 100);
    this.store.setKv(`browser:${orgId}`, next);
    // 방식·도메인이 바뀌면 다음 사용 때 새로 띄운다
    void this.stop(orgId);
    bus.changed('mcp');
    return next;
  }
  status(orgId: string): { running: boolean; url: string | null } { const p = this.procs.get(orgId); return { running: !!p && p.child.exitCode == null, url: p?.url ?? null }; }

  private argsFor(orgId: string, port: number): string[] {
    const c = this.config(orgId);
    const dir = this.dirOf(orgId);
    const a = ['-y', PLAYWRIGHT_MCP, '--port', String(port), '--host', '127.0.0.1', '--output-dir', join(dir, 'out'), '--image-responses', 'omit'];
    if (c.mode === 'chrome') {
      a.push('--extension', '--session-name', `Hivelane ${this.store.getOrg(orgId)?.name ?? orgId}`.slice(0, 40));
      if (c.chromeProfile) a.push('--profile-dir-name', c.chromeProfile);
    } else {
      a.push('--user-data-dir', join(dir, 'profile'), '--shared-browser-context');
      if (c.headless) a.push('--headless');
    }
    if (c.allowed.length) a.push('--allowed-origins', c.allowed.join(';'));
    if (c.blocked.length) a.push('--blocked-origins', c.blocked.join(';'));
    return a;
  }

  /** 조직 브라우저 서버 주소(필요하면 띄운다) */
  async ensure(orgId: string): Promise<string> {
    const c = this.config(orgId);
    const key = JSON.stringify(c);
    const cur = this.procs.get(orgId);
    if (cur && cur.child.exitCode == null && cur.key === key) { if (await cur.ready) return cur.url; }
    if (cur) await this.stop(orgId);
    const dir = this.dirOf(orgId);
    mkdirSync(join(dir, 'out'), { recursive: true, mode: 0o700 });
    if (c.mode === 'dedicated') mkdirSync(join(dir, 'profile'), { recursive: true, mode: 0o700 });
    const port = await freePort();
    // cwd = out: 스크린샷 같은 파일이 조직 폴더 안에만 남게
    const child = this.spawnFn('npx', this.argsFor(orgId, port), { cwd: join(dir, 'out'), stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env } });
    child.stderr?.on('data', (b: Buffer) => log.debug(`playwright(${orgId})`, b.toString().trim().slice(0, 300)));
    child.on('exit', (code) => { log.info(`브라우저 서버 종료 ${orgId} (${code})`); if (this.procs.get(orgId)?.child === child) this.procs.delete(orgId); bus.changed('mcp'); });
    const url = `http://127.0.0.1:${port}/mcp`;
    const ready = waitPort(port, 90_000);
    this.procs.set(orgId, { child, port, url, key, ready });
    if (!(await ready)) { await this.stop(orgId); throw new Error(st('브라우저 서버를 띄우지 못했습니다(Node·네트워크 확인)')); }
    bus.changed('mcp');
    return url;
  }

  async stop(orgId: string): Promise<void> {
    const p = this.procs.get(orgId);
    if (!p) return;
    this.procs.delete(orgId);
    p.child.kill('SIGTERM');
    bus.changed('mcp');
  }
  async stopAll(): Promise<void> { for (const id of [...this.procs.keys()]) await this.stop(id); }

  /** 조직 브라우저의 도구 하나를 직접 부른다(「브라우저 열기」·승인 카드 스크린샷) */
  async call(orgId: string, name: string, args: Record<string, unknown>): Promise<string> {
    const url = await this.ensure(orgId);
    const client = new Client({ name: 'hivelane-browser', version: '1' });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(url)));
      const r = await client.callTool({ name, arguments: args });
      return ((r.content as { type: string; text?: string }[] | undefined) ?? []).map((c) => c.text ?? '').join('\n');
    } finally { await client.close().catch(() => {}); }
  }

  /** 지금 화면 스크린샷(승인 카드용) → 파일 이름. 실패하면 null */
  async screenshot(orgId: string): Promise<string | null> {
    if (!this.status(orgId).running) return null;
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
  release(orgId: string, holder: string): void { if (this.locks.get(orgId)?.holder === holder) this.locks.delete(orgId); }
  lockOf(orgId: string): { holder: string; at: number } | null { return this.locks.get(orgId) ?? null; }
}

async function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => { const a = s.address(); const p = typeof a === 'object' && a ? a.port : 0; s.close(() => ok(p)); });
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
