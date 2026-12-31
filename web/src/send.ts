/**
 * 대답이 없는 서버에 보내기: 시간 제한 · 취소 · 다시 시도. 같은 글을 다시 보낼 때는 같은 열쇠를 써서 서버가 한 번만 처리한다.
 * 화면(React)과 무관한 부분만 둔다 — 시험에서 그대로 부른다.
 */
export type FailWhy = 'timeout' | 'cancel' | 'offline' | 'refused';
export class ApiError extends Error {
  /** 화면이 따로 알리므로 토스트로 또 띄우지 않는다 */
  quiet = false;
  constructor(msg: string, readonly why: FailWhy, readonly status = 0, readonly code = '') { super(msg); }
}

export interface SendOpts { /** 같은 요청을 다시 보낼 때 같은 값 */ key?: string; /** 이 시간 안에 대답이 없으면 그만둔다 */ ms?: number; signal?: AbortSignal; /** 실패를 부르는 쪽이 직접 보인다 */ onFail?: (e: ApiError) => void }
export const SEND_MS = 20_000;
export const READ_MS = 30_000;
/** 올리기 제한: 30초 + 느린 전화망(초당 100KB)으로 올릴 때 걸리는 시간 */
export const uploadMs = (bytes: number): number => 30_000 + Math.round((bytes * 1.34) / 100);

export const newKey = (): string => { try { return crypto.randomUUID(); } catch { return `k${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 14)}`; } };

/** 처리하지 않았으니 다시 보내라는 답(맥이 바쁨·막 다시 시작함). 열쇠가 있는 요청만 저절로 다시 보낸다 */
const AGAIN = new Set(['check_busy', 'booting']);
const pause = (ms: number, s: AbortSignal): Promise<void> => new Promise((ok, no) => {
  if (s.aborted) { no(s.reason); return; }
  const off = () => { clearTimeout(h); no(s.reason); };
  const h = setTimeout(() => { s.removeEventListener('abort', off); ok(); }, ms);
  s.addEventListener('abort', off, { once: true });
});

/** fetch 에 시간 제한·취소·다시 보내기를 입힌다. 대답은 본문까지 다 받아야 끝난 것으로 본다 */
export async function request(path: string, init: RequestInit, o: SendOpts, text: { timeout: string; cancel: string; offline: string }, f: typeof fetch = fetch, waitMs = 1500): Promise<{ status: number; ok: boolean; body: unknown }> {
  const stop = new AbortController();
  let why: FailWhy | null = null;
  const end = (w: FailWhy) => { why ??= w; stop.abort(); };
  const timer = o.ms ? setTimeout(() => end('timeout'), o.ms) : null;
  const cancel = () => end('cancel');
  if (o.signal?.aborted) cancel(); else o.signal?.addEventListener('abort', cancel, { once: true });
  const headers = { ...(init.headers as Record<string, string>), ...(o.key ? { 'x-hivelane-key': o.key } : {}) };
  try {
    for (;;) {
      const r = await f(path, { ...init, headers, signal: stop.signal });
      const body: unknown = await r.json().catch((e: unknown) => { if (stop.signal.aborted) throw e; return null; });
      const code = body && typeof body === 'object' ? String((body as { code?: unknown }).code ?? '') : '';
      if (o.key && r.status === 503 && AGAIN.has(code)) { await pause(waitMs, stop.signal); continue; }
      return { status: r.status, ok: r.ok, body };
    }
  } catch {
    const w: FailWhy = why ?? 'offline';
    throw new ApiError(text[w as 'timeout' | 'cancel' | 'offline'], w);
  } finally {
    if (timer) clearTimeout(timer);
    o.signal?.removeEventListener('abort', cancel);
  }
}

/* ---------- 서버가 대답하는가 ---------- */
/** 보통 바로 끝나는 요청만 본다(오래 걸리는 것이 정상인 요청·파일 올리기는 빼고) */
const QUICK = /^\/api\/(state|chat|presence|seen|health|teams\/[^/?]+(\/(message|answer))?)(\?|$)/;
export const SLOW_MS = 6000;
/** 대답을 기다리는 요청들. 하나라도 대답이 오면 서버는 살아 있는 것 */
export class Waiting {
  private open = new Map<number, number>();
  private n = 0;
  start(path: string, now = Date.now()): number { const id = ++this.n; if (QUICK.test(path)) this.open.set(id, now); return id; }
  /** answer: 대답을 받음 · timeout: 기다리다 그만둠(여전히 대답 없음) · none: 취소·끊김(알 수 없음) */
  end(id: number, how: 'answer' | 'timeout' | 'none', now = Date.now()): void {
    const at = this.open.get(id);
    this.open.delete(id);
    if (how === 'answer') { this.last = now; this.gaveUp = Infinity; } else if (how === 'timeout' && at !== undefined) this.gaveUp = Math.min(this.gaveUp, at);
  }
  private last = 0;
  private gaveUp = Infinity;
  /** 서버가 대답하지 않은 지 몇 ms (대답하고 있으면 0) */
  silent(now = Date.now()): number {
    const from = Math.max(this.last, Math.min(this.gaveUp, ...this.open.values()));
    return now - from >= SLOW_MS ? now - from : 0;
  }
}

/* ---------- 입력창마다 보내던 열쇠 ---------- */
type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem' | 'removeItem'>;
const store = (): Storage | null => { try { return globalThis.localStorage ?? null; } catch { return null; } };
const SENT = (k: string) => `hl-sendkey:${k}`;
const KEY_MS = 10 * 60_000;
const memo = new Map<string, string>();
/** 이 입력창에서 이 글을 보낼 열쇠: 방금 못 보낸 같은 글이면 같은 열쇠(새로 고침해도), 글이 다르면 새 열쇠 */
export function sendKey(k: string | undefined, body: string, now = Date.now(), s: Storage | null = store()): string {
  const id = SENT(k ?? '-');
  const sig = `${body.length}:${[...body].reduce((h, c) => (Math.imul(h, 31) + c.codePointAt(0)!) | 0, 7)}`;
  try {
    const p = JSON.parse((k ? s?.getItem(id) : null) ?? memo.get(id) ?? 'null') as { key: string; sig: string; at: number } | null;
    if (p && p.sig === sig && now - p.at < KEY_MS) return p.key;
  } catch { /* 새로 만든다 */ }
  const v = JSON.stringify({ key: newKey(), sig, at: now });
  memo.set(id, v);
  if (k) try { s?.setItem(id, v); } catch { /* 저장 공간 없음 */ }
  return (JSON.parse(v) as { key: string }).key;
}
/** 보냈거나 글을 비웠다: 다음 글은 같은 글이어도 새 메시지 */
export function clearSendKey(k: string | undefined, s: Storage | null = store()): void {
  const id = SENT(k ?? '-');
  memo.delete(id);
  if (k) try { s?.removeItem(id); } catch { /* 없음 */ }
}
