/** 화면 상태: 스냅샷·대화·연결·라우트·토스트. useSyncExternalStore 로 구독한다. SSE 로 서버 변경을 받는다. */
import { normTurnActivity } from './compat.ts';
import { useSyncExternalStore } from 'react';
import type { ChatView, ResourceView, StateSnapshot, UsageView } from '../../shared/types.ts';
import { ApiError, clearSendKey, READ_MS, request, SEND_MS, sendKey, Waiting, type SendOpts } from './send.ts';
import { t } from './i18n.ts';

/* ---------- 작은 스토어 ---------- */
export interface Box<T> { get(): T; set(v: T | ((p: T) => T)): void; subscribe(fn: () => void): () => void }
export function box<T>(init: T): Box<T> {
  let v = init;
  const subs = new Set<() => void>();
  return {
    get: () => v,
    set(n) { v = typeof n === 'function' ? (n as (p: T) => T)(v) : n; subs.forEach((f) => f()); },
    subscribe(fn) { subs.add(fn); return () => { subs.delete(fn); }; },
  };
}
export function useBox<T>(b: Box<T>): T { return useSyncExternalStore(b.subscribe, b.get, b.get); }

/* ---------- API ---------- */
function errorText(j: unknown, status: number): string {
  if (j && typeof j === 'object' && 'error' in j) {
    const e = (j as { error: unknown; detail?: unknown }).error;
    const detail = (j as { detail?: unknown }).detail;
    const extra = Array.isArray(detail) ? ` (${detail.map(String).join(', ')})` : '';
    return `${String(e)}${extra}`;
  }
  return t('요청 실패 (HTTP {status})', { status });
}

/** 총괄·팀에게 보내는 말: 따로 정하지 않아도 시간 제한과 열쇠를 붙인다(두 번 가지 않게) */
const SAY = /^\/api\/(chat|teams\/[^/]+\/(message|answer))$/;
const READ = /^\/api\/(state|chat|teams\/[^/?]+)(\?|$)/;
const waiting = new Waiting();
/** 서버가 대답하지 않은 지 몇 초(대답하고 있으면 0) */
export const silentSec = box<number>(0);
const lookSilent = (): void => { const n = Math.floor(waiting.silent() / 1000); if (n !== silentSec.get()) silentSec.set(n); };
setInterval(lookSilent, 1000);

/** 시간 안에 못 받은 읽기가 있으면 대답할 때까지 다시 받는다(실시간 연결이 살아 있으면 저절로 다시 받지 않는다) */
let retry: ReturnType<typeof setTimeout> | null = null;
function readLater(): void {
  retry ??= setTimeout(() => { retry = null; void refreshState(); void refreshChat(); emitLive({ type: 'state' }); }, 3000);
}

export async function api<T>(path: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' = 'GET', body?: unknown, o: SendOpts = {}): Promise<T> {
  const write = method !== 'GET';
  const say = write && SAY.test(path); const read = !write && READ.test(path);
  // 입력창이 아닌 곳(답 버튼 등)도 못 받은 같은 말을 다시 누르면 같은 열쇠
  const mine = say && !o.key ? `api:${currentOrg.get()}:${path}` : null;
  const opts: SendOpts = say ? { ms: SEND_MS, ...o, key: o.key ?? sendKey(mine!, JSON.stringify(body ?? {})) } : read ? { ms: READ_MS, ...o } : o;
  const id = waiting.start(path);
  let r: Awaited<ReturnType<typeof request>>;
  try {
    r = await request(path, {
      method,
      // 서버는 변경 요청에 JSON + X-Hivelane 헤더를 요구한다(CSRF 차단)
      headers: { ...(write ? { 'content-type': 'application/json', 'x-hivelane': '1' } : {}), 'x-hivelane-org': currentOrg.get() },
      body: write ? JSON.stringify(body ?? {}) : undefined,
    }, opts, { timeout: t('서버가 대답하지 않습니다'), cancel: t('취소했습니다'), offline: t('서버에 연결할 수 없습니다') });
    waiting.end(id, 'answer');
    if (mine) clearSendKey(mine);
  } catch (e) {
    waiting.end(id, e instanceof ApiError && e.why === 'timeout' ? 'timeout' : 'none');
    if (read && e instanceof ApiError && e.why === 'timeout') readLater();
    if (e instanceof ApiError && o.onFail) { e.quiet = true; o.onFail(e); }
    throw e;
  } finally { lookSilent(); }
  if (!r.ok) {
    const e = new ApiError(errorText(r.body, r.status), 'refused', r.status);
    if (o.onFail) { e.quiet = true; o.onFail(e); }
    throw e;
  }
  return r.body as T;
}

/* ---------- 토스트 ---------- */
export interface Toast { id: number; text: string; tone: 'crit' | 'good' | 'info' }
export const toasts = box<Toast[]>([]);

/** 맥 앱(Electron) 안에서 열렸는지. 앱 안에서는 웹 푸시가 안 되므로 맥 알림으로 받는다. */
export const isDesktopApp = typeof navigator !== 'undefined' && /\bElectron\//.test(navigator.userAgent);
declare global { interface Window { hlDesktop?: { focus(): void } } }

/** 서버 알림 한 건을 맥 알림으로 띄운다(맥 앱 안에서만). 누르면 앱 창을 앞으로 가져와 그 대화로 간다. */
export function showDesktopNotice(n: { id?: string; title: string; body: string; url?: string; tag?: string }): void {
  if (!isDesktopApp || typeof Notification === 'undefined' || Notification.permission === 'denied') return;
  const note = new Notification(n.title, { body: n.body.slice(0, 300), tag: n.tag, silent: false });
  // 정말 떴는지 서버에 알린다. 답이 없으면 서버가 휴대폰으로 바로 보낸다
  const ack = (what: 'shown' | 'opened') => { if (n.id) void api('/api/notice/ack', 'POST', { id: n.id, what }).catch(() => {}); };
  note.onshow = () => ack('shown');
  note.onclick = () => {
    ack('opened');
    window.hlDesktop?.focus();
    window.focus();
    const hash = n.url?.includes('#') ? n.url.slice(n.url.indexOf('#')) : '';
    if (hash) location.hash = hash;
  };
}
let toastSeq = 0;
export function toast(text: string, tone: Toast['tone'] = 'info'): void {
  const id = ++toastSeq;
  toasts.set((l) => [...l.slice(-3), { id, text, tone }]);
  setTimeout(() => toasts.set((l) => l.filter((t) => t.id !== id)), tone === 'crit' ? 7000 : 3500);
}
/** 동작을 실행하고 실패하면 토스트. 성공 여부를 돌려준다. */
export async function act<T>(fn: () => Promise<T>, okText?: string): Promise<T | undefined> {
  try {
    const r = await fn();
    if (okText) toast(okText, 'good');
    return r;
  } catch (e) {
    if (!(e instanceof ApiError && e.quiet)) toast(e instanceof Error ? e.message : String(e), 'crit');
    return undefined;
  }
}

/* ---------- 라우트 ---------- */
/** home: 데스크톱은 「할 일」, 휴대폰은 채널 목록 · now: 「할 일」 · list: 채널 목록(휴대폰) */
export type Route = { name: 'now'; /** 펼쳐 보일 할 일 번호(#now/12) */ focus?: number[] } | { name: 'home' | 'list' | 'po' | 'scripts' | 'templates' | 'orgs' | 'restart' } | { name: 'settings'; tab?: string } | { name: 'prs'; focus?: string } | { name: 'finished'; tab: 'teams' | 'log' } | { name: 'team'; id: string; detail?: boolean } | { name: 'terminal'; id?: string } | { name: 'super'; id: string };
function parseRoute(): Route {
  const h = decodeURIComponent(location.hash.slice(1));
  if (h.startsWith('team-')) { const id = h.slice(5); return id.endsWith('/detail') ? { name: 'team', id: id.slice(0, -7), detail: true } : { name: 'team', id }; }
  if (h.startsWith('now/')) return { name: 'now', focus: h.slice(4).split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0) };
  if (h.startsWith('prs/')) return { name: 'prs', focus: h.slice(4) };
  if (h === 'terminal') return { name: 'terminal' };
  if (h.startsWith('terminal/')) return { name: 'terminal', id: h.slice(9) };
  if (h === 'scripts') return { name: 'scripts' };
  if (h === 'finished' || h === 'finished/log') return { name: 'finished', tab: h === 'finished/log' ? 'log' : 'teams' };
  if (h.startsWith('settings/')) return { name: 'settings', tab: h.slice(9) };
  if (h.startsWith('super-')) return { name: 'super', id: h.slice(6) };
  if (h === 'orgs') return { name: 'orgs' };
  if (h === 'restart') return { name: 'restart' };
  if (h === 'po' || h === 'templates' || h === 'settings' || h === 'now' || h === 'list' || h === 'prs') return { name: h };
  return { name: 'home' };
}
export const route = box<Route>(parseRoute());
window.addEventListener('hashchange', () => { route.set(parseRoute()); window.scrollTo(0, 0); });
export const go = (hash: string): void => { location.hash = hash; };

/* ---------- 조직(워크스페이스) ---------- */
const ORG_KEY = 'hl.org';
/** 화면이 보고 있는 조직. 알림 링크의 ?org= 가 있으면 그 조직으로 */
export const currentOrg = box<string>((() => {
  try {
    const q = new URLSearchParams(location.search).get('org');
    if (q) { localStorage.setItem(ORG_KEY, q); history.replaceState(null, '', location.pathname + location.hash); return q; }
    return localStorage.getItem(ORG_KEY) || 'o-default';
  } catch { return 'o-default'; }
})());
/** 조직 바꾸기: 총괄 대화를 그 조직 것으로 다시 받는다 */
export function setOrg(id: string): void {
  if (id === currentOrg.get()) return;
  currentOrg.set(id);
  try { localStorage.setItem(ORG_KEY, id); } catch { /* 저장 안 됨 */ }
  chat.set([]);
  void refreshChat();
}

/**
 * 사용자가 조직을 고를 때(전환기·⌘1~9·목록 고르기). 팀 채널·터미널·전체 보기에 있었으면 그 조직의 「할 일」로 간다
 * (다른 조직 팀 채널에 머물면 화면이 그 팀의 조직으로 되돌아가 「눌러도 안 바뀌는」 것처럼 보였다)
 */
export function switchOrg(id: string): void {
  const r = route.get();
  if (r.name === 'team' || r.name === 'terminal' || r.name === 'orgs') go('#now');
  setOrg(id);
}

/** 고른 조직 것만 남긴 상태(팀·제안·프로젝트·스크립트·PR). 터미널·자원·계정은 공통이라 그대로 */
export function scopeSnap(s: StateSnapshot | null, org: string): StateSnapshot | null {
  if (!s?.orgs?.length) return s;
  const id = s.orgs.some((o) => o.id === org) ? org : s.orgs[0]!.id;
  const mine = (x: { org_id?: string | null }) => (x.org_id ?? 'o-default') === id;
  const projects = s.projects.filter(mine);
  const pids = new Set(projects.map((p) => p.id));
  const inProj = (pid: string | null | undefined) => (pid ? pids.has(pid) : id === s.orgs![0]!.id);
  const po = s.poByOrg?.[id];
  const names = new Set(projects.map((p) => p.name)); // PR 오류는 프로젝트 이름으로 온다
  return {
    ...s, projects, teams: s.teams.filter(mine), proposals: s.proposals.filter(mine),
    scripts: s.scripts.filter((x) => inProj(x.project_id)), prs: s.prs.filter((x) => inProj(x.project_id)), repos: s.repos.filter((x) => inProj(x.project_id)),
    prErrors: Object.fromEntries(Object.entries(s.prErrors ?? {}).filter(([k]) => names.has(k))),
    todosByOrg: s.todosByOrg?.[id] ? { [id]: s.todosByOrg[id] } : undefined,
    poBusy: po ? po.busy : s.poBusy, poUnread: po ? po.unread : s.poUnread,
    finishedCount: s.finishedByOrg?.[id] ?? s.finishedCount, gitClean: s.gitCleanByOrg?.[id] ?? s.gitClean,
  };
}

/* ---------- 상태 ---------- */
export const snapshot = box<StateSnapshot | null>(null);
export const chat = box<ChatView[]>([]);
export const conn = box<'connecting' | 'ok' | 'down'>('connecting');
export const openAgent = box<string | null>(null);
/** 이번 세션에서 처리한 제안의 결과(승인/거절). 서버는 대기 중 제안만 준다. */
export const proposalOutcome = box<Record<string, 'approved' | 'rejected'>>({});

/** 서버가 화면보다 옛 버전(재시작 전)이어도 새 목록 값이 비지 않게 */
function withDefaults(s: StateSnapshot): StateSnapshot {
  return { ...s, prs: s.prs ?? [], prErrors: s.prErrors ?? {}, repos: s.repos ?? [], scripts: s.scripts ?? [], finishedCount: s.finishedCount ?? { done: 0, failed: 0, archived: 0 }, gitClean: s.gitClean ?? { remove: 0, ask: 0, takenAt: null, running: false }, usage: s.usage ?? { available: false, plan: null, windows: [], takenAt: null, error: null }, poUnread: s.poUnread ?? 0 };
}

/** 저절로 하는 새로 받기: 대답이 없을 때는 위쪽 띠가 알리므로 토스트를 띄우지 않는다 */
const quietToast = (e: unknown): void => { if (!(e instanceof ApiError && e.why === 'timeout')) toast(e instanceof Error ? e.message : String(e), 'crit'); };
let fetching: Promise<void> | null = null;
let again: Promise<void> | null = null;
/** 받는 중에 또 부르면 끝난 뒤 한 번만 더 받는다(서버가 느릴 때 같은 요청이 쌓이지 않게) */
export function refreshState(): Promise<void> {
  if (fetching) return again ??= fetching.then(() => { again = null; return refreshState(); });
  return fetching = (async () => { try { snapshot.set(withDefaults(await api<StateSnapshot>('/api/state'))); } catch (e) { quietToast(e); } finally { fetching = null; } })();
}
export async function refreshChat(): Promise<void> {
  const org = currentOrg.get();
  try { const l = await api<ChatView[]>('/api/chat'); if (org === currentOrg.get()) chat.set(l); /* 늦게 온 다른 조직 대화는 버린다 */ } catch (e) { quietToast(e); }
}

/* ---------- 버스(SSE 이벤트를 화면 조각에 나눠 준다) ---------- */
export interface AgentEvent { id: number; agent_id: string; team_id: string | null; kind: string; name: string | null; body: string; created_at: string }
export type LiveEvent = { type: 'state' } | { type: 'agent_event'; agentId: string; teamId: string | null; event: AgentEvent } | { type: 'script_out'; runId: number; chunk: string };
const liveSubs = new Set<(e: LiveEvent) => void>();
export function onLive(fn: (e: LiveEvent) => void): () => void { liveSubs.add(fn); return () => { liveSubs.delete(fn); }; }
const emitLive = (e: LiveEvent): void => liveSubs.forEach((f) => f(e));

export function debounce(fn: () => void, ms: number): () => void {
  let t: ReturnType<typeof setTimeout> | null = null;
  return () => { if (t) clearTimeout(t); t = setTimeout(() => { t = null; fn(); }, ms); };
}
const refetchState = debounce(() => { void refreshState(); }, 250);

interface RawChatRow { id: number; role: string; body: string; proposal_id: string | null; links: string | null; tone: string | null; team_id: string | null; created_at: string; org_id?: string | null; activity?: string | null }
function toChat(r: RawChatRow): ChatView {
  let links: ChatView['links'] = [];
  if (r.links) { try { const p: unknown = JSON.parse(r.links); if (Array.isArray(p)) links = p.filter((x): x is { label: string; href: string } => !!x && typeof x === 'object' && typeof (x as { label?: unknown }).label === 'string' && typeof (x as { href?: unknown }).href === 'string'); } catch { /* 링크 없음 */ } }
  const role: ChatView['role'] = r.role === 'user' || r.role === 'po' ? r.role : 'event';
  let activity: ChatView['activity'] = null;
  if (r.activity) { try { activity = normTurnActivity(JSON.parse(r.activity)); } catch { /* 요약 없음 */ } }
  return { id: r.id, role, body: r.body, proposal_id: r.proposal_id, links, tone: r.tone, team_id: r.team_id, created_at: r.created_at, activity };
}
function parse<T>(ev: Event): T | null {
  if (!(ev instanceof MessageEvent) || typeof ev.data !== 'string') return null;
  try { return JSON.parse(ev.data) as T; } catch { return null; }
}

let es: EventSource | null = null;
let backoff = 1000;
export function connect(): void {
  es?.close();
  const s = new EventSource('/api/events');
  es = s;
  s.addEventListener('hello', () => {
    const wasDown = conn.get() !== 'ok';
    conn.set('ok'); backoff = 1000;
    if (wasDown) { void refreshState(); void refreshChat(); emitLive({ type: 'state' }); }
  });
  s.addEventListener('state', () => { refetchState(); emitLive({ type: 'state' }); });
  s.addEventListener('resource', (ev) => {
    const d = parse<{ sample: ResourceView }>(ev);
    if (d?.sample) snapshot.set((p) => (p ? { ...p, resource: d.sample } : p));
  });
  s.addEventListener('notice', (ev) => {
    const d = parse<{ notice: { id?: string; title: string; body: string; url?: string; tag?: string } }>(ev);
    if (d?.notice) showDesktopNotice(d.notice);
  });
  s.addEventListener('usage', (ev) => {
    const d = parse<{ usage: UsageView }>(ev);
    if (d?.usage) snapshot.set((p) => (p ? { ...p, usage: d.usage } : p));
  });
  s.addEventListener('chat', (ev) => {
    const d = parse<{ row: RawChatRow }>(ev);
    if (!d?.row) return;
    const row = toChat(d.row);
    // 다른 조직의 총괄 대화는 이 화면에 붙이지 않는다
    if ((d.row.org_id ?? 'o-default') === currentOrg.get()) chat.set((l) => (l.some((c) => c.id === row.id) ? l : [...l, row]));
    if (row.proposal_id) refetchState();
  });
  s.addEventListener('agent_event', (ev) => {
    const d = parse<{ agentId: string; teamId: string | null; event: AgentEvent }>(ev);
    if (d) emitLive({ type: 'agent_event', agentId: d.agentId, teamId: d.teamId, event: d.event });
  });
  s.addEventListener('script_out', (ev) => {
    const d = parse<{ runId: number; chunk: string }>(ev);
    if (d) emitLive({ type: 'script_out', runId: d.runId, chunk: d.chunk });
  });
  s.onerror = () => {
    s.close();
    if (es !== s) return;
    conn.set('down');
    setTimeout(connect, backoff);
    backoff = Math.min(backoff * 2, 15000);
  };
}

/* ---------- 매초 시계 ---------- */
export const clock = box<number>(Date.now());
setInterval(() => clock.set(Date.now()), 1000);
