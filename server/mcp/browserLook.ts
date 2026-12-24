/**
 * 브라우저 동작 직전의 실제 상태 보기. AI 가 적은 설명이 아니라 그 세션이 지금 보고 있는 탭에서 직접 읽는다.
 * - 세션의 Playwright 연결은 Hivelane 프록시(/mcp-proxy/browser-<id>)를 거친다. 그래서 같은 연결(= 같은 「지금 탭」·같은 ref)에 우리 질문을 끼워 넣을 수 있다.
 * - 읽기 스크립트: 크롬의 throwOnSideEffect 로 돌린다. 화면·저장소·네트워크를 건드리면 크롬이 그 자리에서 막는다.
 *   끝까지 돌면 그 결과를 그대로 세션에 준다(원래 스크립트를 다시 돌리지 않는다 — 두 번째에 다르게 움직일 수 있어서).
 */
import { randomUUID } from 'node:crypto';
import { winCode, type WinInfo } from './chromeHide.ts';

export interface LookEl { frame: string; text: string; type: string; auto: string; link: boolean; action: string | null }
/** els null = 요소를 못 찾음 */
export interface Look { url: string; els: LookEl[] | null }
export interface Link {
  id: string; orgId: string; sid: string | null; version: string | null;
  /** 지금 열려 있는 연결(둘 이상이면 어느 탭인지 몰라 보지 않는다) */ streams: Set<string>;
  /** 이미 읽어 둔 스크립트 결과(인자 → 결과) */ served: Map<string, string>;
  /** 이 세션이 마지막으로 보던 탭(턴이 끝나 연결이 끊긴 뒤에도 사람에게 띄울 수 있게) */ last?: WinInfo & { at: number };
}
export const newLink = (orgId: string): Link => ({ id: randomUUID(), orgId, sid: null, version: null, streams: new Set(), served: new Map() });

/** 키 순서와 상관없는 인자 비교 */
export const argKey = (v: unknown): string => {
  if (Array.isArray(v)) return `[${v.map(argKey).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.entries(v).filter(([, x]) => x !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => `${JSON.stringify(k)}:${argKey(x)}`).join(',')}}`;
  return JSON.stringify(v) ?? 'null';
};

/** 이 세션의 연결에 코드를 끼워 돌린다. 어느 연결인지 확실하지 않으면 null */
async function ask(link: Link, url: string, code: string, ms: number): Promise<unknown> {
  // 앞 차례의 연결이 막 닫히는 중일 수 있어 잠깐 기다려 본다
  for (let i = 0; i < 10 && link.streams.size > 1; i++) await new Promise((r) => setTimeout(r, 200));
  if (!link.sid || link.streams.size > 1) return null;
  const id = `hl-${randomUUID()}`;
  const res = await fetch(url, {
    method: 'POST', signal: AbortSignal.timeout(ms),
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-session-id': link.sid, ...(link.version ? { 'mcp-protocol-version': link.version } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'browser_run_code_unsafe', arguments: { code } } }),
  });
  if (!res.ok) { await res.body?.cancel(); return null; }
  for (const line of (await res.text()).split('\n')) {
    const s = line.startsWith('data:') ? line.slice(5).trim() : line.trim();
    if (!s.startsWith('{')) continue;
    let m: { id?: unknown; result?: { isError?: boolean; content?: { text?: string }[] } };
    try { m = JSON.parse(s) as typeof m; } catch { continue; }
    if (m.id !== id || !m.result || m.result.isError) continue;
    // 「### Result\n<JSON>\n### …」 — JSON.stringify 결과라 줄바꿈이 없다
    const got = /^### Result\n(.*)$/m.exec(m.result.content?.map((c) => c.text ?? '').join('\n') ?? '');
    try { return got ? JSON.parse(got[1]!) : null; } catch { return null; }
  }
  return null;
}

/** 동작이 가리키는 요소들(ref 또는 선택자) */
function targetsOf(tool: string, i: Record<string, unknown>): string[] {
  const one = (o: Record<string, unknown>, a: string, b: string) => String(o[a] ?? o[b] ?? '');
  if (tool === 'browser_fill_form') return (Array.isArray(i.fields) ? i.fields : []).map((f) => one(f as Record<string, unknown>, 'target', 'ref'));
  if (tool === 'browser_drag') return [one(i, 'startTarget', 'startRef'), one(i, 'endTarget', 'endRef')];
  return i.target === undefined && i.ref === undefined ? [] : [one(i, 'target', 'ref')];
}

const LOOK = (targets: string[], focus: boolean) => `async (page) => {
  const read = async (h) => {
    let f = await h.ownerFrame();
    while (f && f.url().startsWith('about:') && f.parentFrame()) f = f.parentFrame();
    const d = await h.evaluate((n) => {
      const e = (n.closest && n.closest('button,a,label,summary,[role=button],[role=link],[role=tab],[role=menuitem],input,select,textarea')) || n;
      const s = (v) => String(v == null ? '' : v).slice(0, 200);
      const at = (x, k) => (x.getAttribute ? x.getAttribute(k) : null);
      const form = e.form || (e.closest && e.closest('form'));
      const act = form ? at(e, 'formaction') || at(form, 'action') : null;
      const field = ['INPUT', 'SELECT', 'TEXTAREA'].includes(e.tagName) && !['submit', 'button', 'image'].includes(e.type);
      const sub = field && form ? form.querySelector('button[type=submit],button:not([type]),input[type=submit]') : null;
      return {
        text: [field ? '' : e.innerText, field ? '' : e.value, at(e, 'aria-label'), e.title, e.alt, sub && (sub.innerText || sub.value)].map(s).filter(Boolean).join(' '),
        type: s(e.type || at(e, 'role')), auto: s(at(e, 'autocomplete')),
        link: (e.tagName === 'A' && !!e.href) || ['tab', 'link'].includes(at(e, 'role')), action: act ? new URL(act, document.baseURI).href : null,
      };
    });
    return { frame: f ? f.url() : '', ...d };
  };
  let els = [];
  try {
    for (const t of ${JSON.stringify(targets)}) {
      const ref = /^(f[0-9]+)?e[0-9]+$/.test(t);
      els.push(await read(await page.locator(ref ? 'aria-ref=' + t : t).elementHandle({ timeout: 2000 })));
    }
    if (${focus}) {
      let f = page.mainFrame(), h = null;
      for (let i = 0; f && i < 6; i++) { h = (await f.evaluateHandle(() => document.activeElement || document.body)).asElement(); f = h ? await h.contentFrame() : null; }
      if (h) els.push(await read(h));
    }
  } catch (e) { els = null; }
  return { url: page.url(), els };
}`;

/** 지금 탭의 실제 주소와, 동작이 가리키는 요소의 실제 글자·종류·프레임·보낼 곳. 못 보면 null */
export async function look(link: Link, url: string, tool: string, input: unknown): Promise<Look | null> {
  const i = (input ?? {}) as Record<string, unknown>;
  return (await ask(link, url, LOOK(targetsOf(tool, i), tool === 'browser_press_key'), 12_000).catch(() => null)) as Look | null;
}

/** 이 세션이 지금 보는 탭. 모르면 null */
export async function here(link: Link, url: string): Promise<WinInfo | null> {
  const r = (await ask(link, url, winCode(null, 'info'), 6_000).catch(() => null)) as WinInfo | null;
  if (r) link.last = { ...r, at: Date.now() };
  return r;
}

/** 쿠키·저장소처럼 로그인 값이 나올 수 있는 읽기, 나중에 도는 것(비동기)은 자동으로 돌리지 않는다 */
const NOT_PLAIN = /cookie|storage|indexeddb|credential|password|fromCharCode|atob|btoa|\beval\b|\bFunction\b|\\x|\\u|\basync\b|\bawait\b|\bPromise\b/i;

/** 부작용 없이 끝까지 돌았으면 그 결과(도구 결과 글), 아니면 null */
export async function readOnlyRun(link: Link, url: string, input: unknown): Promise<string | null> {
  const i = (input ?? {}) as Record<string, unknown>;
  const fn = i.function;
  // 요소를 받는 스크립트·결과를 파일로 저장하는 것은 하지 않는다
  if (typeof fn !== 'string' || fn.length > 20_000 || NOT_PLAIN.test(fn) || Object.entries(i).some(([k, v]) => k !== 'function' && v !== undefined)) return null;
  const expr = `(() => { const f = (${fn}\n); const v = typeof f === 'function' ? f() : f; if (v && (typeof v.then === 'function' || v.nodeType)) throw new Error('not plain'); return { v, u: v === undefined }; })()`;
  const code = `async (page) => { const s = await page.context().newCDPSession(page); try { const r = await s.send('Runtime.evaluate', { expression: ${JSON.stringify(expr)}, throwOnSideEffect: true, returnByValue: true, timeout: 3000 }); return r.exceptionDetails ? null : (r.result.value || null); } finally { await s.detach().catch(() => {}); } }`;
  const r = (await ask(link, url, code, 10_000).catch(() => null)) as { v?: unknown; u?: boolean } | null;
  return r && typeof r === 'object' && typeof r.u === 'boolean' ? `### Result\n${r.u ? 'undefined' : JSON.stringify(r.v ?? null, null, 2)}` : null;
}

/* ---------- 스크립트가 다른 사이트로 나가는가 ---------- */
/** 보내기·이동 함수: 목적지가 같은 사이트의 글자 그대로일 때만 통과 */
const CALLS = /\b(fetch|sendBeacon|open|WebSocket|EventSource|importScripts|import|assign|replace|navigate|pushState|replaceState|Worker|SharedWorker|axios)\b/g;
/** 목적지를 넣는 자리·폼 보내기: 글자로 확인할 수 없어 묻는다 */
const PROPS = /\.\s*(src|srcdoc|href|action|formAction|location|innerHTML|outerHTML)\s*\+?=(?!=)|\blocation\s*=(?!=)|\binsertAdjacentHTML\b|\bdocument\s*\.\s*write|\bsetAttribute\b|\bpostMessage\b|\.\s*submit\s*\(|\brequestSubmit\b/;
/** 이름을 숨기는 표현 */
const HIDDEN = /fromCharCode|\batob\b|\beval\b|\bFunction\b|\\x|\\u|\b(window|globalThis|self|top|parent|document|navigator|location)\s*\[/;

/**
 * 「사이트 허락」을 적용해도 되는 스크립트인가. 다른 사이트 주소가 있거나, 보내기·이동의 목적지를 글자로 확인할 수 없으면 false → 사람에게 묻는다.
 * 글자로 보는 판정이라 일부러 꼬아 숨긴 것까지 모두 잡지는 못한다(그래서 숨기는 표현 자체를 통과시키지 않는다).
 */
export function staysOnSite(code: string, pageUrl: string): boolean {
  const same = (u: string) => { try { return new URL(u, pageUrl).origin === new URL(pageUrl).origin; } catch { return false; } };
  if (HIDDEN.test(code) || PROPS.test(code)) return false;
  for (const m of code.matchAll(/(?:https?:|wss?:)?\/\/[\w[][\w.:\-[\]]*/gi)) {
    // 줄 주석과 가르기: 프로토콜이 없으면 따옴표 바로 뒤일 때만 주소로 본다
    if (m[0].startsWith('//') && !/["'`]/.test(code[m.index - 1] ?? '')) continue;
    if (!same(m[0].replace(/^ws/i, 'http'))) return false;
  }
  for (const m of code.matchAll(CALLS)) {
    const before = code.slice(0, m.index);
    const rest = code.slice(m.index + m[0].length);
    // 글자열의 replace('a','b') · Object.assign 은 이동이 아니다
    if ((m[0] === 'replace' || m[0] === 'assign') && !/(location|navigation)\s*\??\.\s*$/.test(before)) continue;
    // '[open]' · 'data-state="open"' 같은 선택자 글자
    if (m[0] === 'open' && /["'`[=-]$/.test(before)) continue;
    const xhr = m[0] === 'open' ? /^\s*\(\s*(["'`])(?:GET|POST|PUT|PATCH|DELETE|HEAD)\1\s*,\s*(["'`])((?:(?!\2)[^\\$])*)(\2|\$\{)/i.exec(rest) : null;
    const arg = /^\s*\(\s*(["'`])((?:(?!\1)[^\\$])*)(\1|\$\{)/.exec(rest);
    const to = xhr ? xhr[3]! : arg ? arg[2]! : null;
    const end = xhr ? xhr[4]! : arg ? arg[3]! : '';
    if (to === null || !same(to)) return false;
    // `/api/${id}` 는 앞부분이 이미 경로일 때만(`${host}/x` · `//${host}` 는 목적지를 모름)
    if (end === '${' && !/^\/[^/\\]/.test(to)) return false;
    // 'a' + x 처럼 이어 붙인 것도 앞부분이 경로일 때만
    if (end !== '${' && /^\s*\+/.test(rest.slice((xhr ?? arg)![0].length)) && !/^\/[^/\\]/.test(to)) return false;
  }
  return true;
}
