/** 대답 없는 서버에 보내기: 시간 제한·취소·다시 보내기 · 같은 글은 한 번만 · 서버 무응답 표시 · 바쁜 맥의 접속 확인 */
import { describe, expect, it } from 'vitest';
import { createApp } from '../server/http/app.ts';
import { BUSY } from '../server/http/human.ts';
import { NullNotifier } from '../server/notify/index.ts';
import { ApiError, clearSendKey, request, sendKey, SLOW_MS, uploadMs, Waiting } from '../web/src/send.ts';
import { testEnv } from './helpers.ts';

const T = { timeout: '무응답', cancel: '취소', offline: '끊김' };
const res = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
/** 취소될 때까지 대답하지 않는 서버 */
const dead = ((_p: string, i: RequestInit) => new Promise((_r, no) => i.signal!.addEventListener('abort', () => no(new DOMException('x', 'AbortError'))))) as unknown as typeof fetch;
const why = (p: Promise<unknown>) => p.then(() => 'ok', (e: ApiError) => e.why);

describe('보내기', () => {
  it('대답이 없으면 정한 시간에 끝나고, 누르면 바로 취소되고, 못 붙으면 끊김', async () => {
    expect(await why(request('/x', {}, { ms: 30 }, T, dead))).toBe('timeout');
    const c = new AbortController(); setTimeout(() => c.abort(), 10);
    expect(await why(request('/x', {}, { ms: 5000, signal: c.signal }, T, dead))).toBe('cancel');
    expect(await why(request('/x', {}, {}, T, (async () => { throw new TypeError('Failed to fetch'); }) as typeof fetch))).toBe('offline');
    // 머리글만 오고 본문이 안 와도 끝난다
    const half = (async (_p: string, i: RequestInit) => ({ status: 200, ok: true, json: () => new Promise((_r, no) => i.signal!.addEventListener('abort', () => no(new Error('x')))) })) as unknown as typeof fetch;
    expect(await why(request('/x', {}, { ms: 30 }, T, half))).toBe('timeout');
  });
  it('「바쁨·막 시작함」은 같은 열쇠로 저절로 다시 보내되, 열쇠가 없거나 다른 거절이면 그대로 돌려준다', async () => {
    const keys: string[] = []; let n = 0;
    const f = ((_p: string, i: RequestInit) => { keys.push((i.headers as Record<string, string>)['x-hivelane-key'] ?? '-'); return Promise.resolve(++n < 3 ? res(503, { code: n === 1 ? 'check_busy' : 'booting' }) : res(200, { ok: true })); }) as typeof fetch;
    expect(await request('/x', {}, { key: 'k-12345678' }, T, f, 1)).toMatchObject({ ok: true });
    expect(keys).toEqual(['k-12345678', 'k-12345678', 'k-12345678']);
    n = 0; expect((await request('/x', {}, {}, T, f, 1)).status).toBe(503);
    expect((await request('/x', {}, { key: 'k-12345678' }, T, (async () => res(403, { code: 'not_human' })) as typeof fetch, 1)).status).toBe(403);
    expect(await why(request('/x', {}, { key: 'k-12345678', ms: 40 }, T, (async () => res(503, { code: 'check_busy' })) as typeof fetch, 10))).toBe('timeout');
    expect(uploadMs(20e6)).toBeGreaterThan(uploadMs(1000));
  });
  it('열쇠: 같은 글은 새로 고쳐도 같은 열쇠, 글이 다르거나 보냈거나 오래되면 새 열쇠 · 입력창마다 따로', () => {
    const m = new Map<string, string>();
    const s = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
    const a = sendKey('po:a', '계속', 0, s);
    expect(sendKey('po:a', '계속', 1000, s)).toBe(a);
    expect(sendKey('po:b', '계속', 1000, s)).not.toBe(a);
    expect(sendKey('po:a', '계속', 11 * 60_000, s)).not.toBe(a);
    const b = sendKey('po:a', '계속해', 0, s);
    clearSendKey('po:a', s);
    expect(sendKey('po:a', '계속해', 0, s)).not.toBe(b);
  });
  it('무응답 표시: 기다림이 길어지면 켜지고, 그만둬도 남고, 대답이 하나라도 오면 꺼진다 · 원래 오래 걸리는 요청은 안 센다', () => {
    const w = new Waiting();
    const slow = w.start('/api/storage', 0); const up = w.start('/api/uploads', 0);
    expect(w.silent(60_000)).toBe(0);
    const a = w.start('/api/chat', 0);
    expect(w.silent(SLOW_MS - 1)).toBe(0);
    expect(w.silent(8000)).toBe(8000);
    w.end(a, 'timeout', 20_000);
    expect(w.silent(25_000)).toBe(25_000);
    const b = w.start('/api/state', 25_000); w.end(b, 'answer', 25_100);
    expect(w.silent(26_000)).toBe(0);
    w.end(slow, 'answer', 27_000); w.end(up, 'none', 27_000);
    const c = w.start('/api/chat', 30_000); w.end(c, 'none', 31_000);
    expect(w.silent(60_000)).toBe(0);
  });
});

function world(human: () => Promise<string | null> = async () => null) {
  const { cfg, store } = testEnv();
  const said: string[] = [];
  let fail = false;
  const mk = () => createApp({ cfg, store, orch: { message: (_id: string, t: string) => { said.push(`team:${t}`); return 'delivered'; } } as never, engine: {} as never, po: { say: (t: string) => { if (fail) throw new Error('실패'); said.push(t); } } as never, search: {} as never, notifier: new NullNotifier(), human: human as never });
  let app = mk();
  const post = (path: string, body: object, key?: string) => app.request(path, { method: 'POST', body: JSON.stringify(body), headers: { host: `127.0.0.1:${cfg.port}`, 'content-type': 'application/json', 'x-hivelane': '1', ...(key ? { 'x-hivelane-key': key } : {}) } }, { incoming: { socket: { localPort: cfg.port }, headers: {} } });
  return { store, said, post, restart: () => { app = mk(); }, fail: (v: boolean) => { fail = v; } };
}

describe('서버: 같은 열쇠는 한 번만', () => {
  it('거의 동시에 두 번·나중에 또·서버가 다시 떠도 한 번 · 열쇠가 다르거나 없으면 그대로', async () => {
    const w = world(); const k = 'key-00000001';
    const [a, b] = await Promise.all([w.post('/api/chat', { text: '배포해' }, k), w.post('/api/chat', { text: '배포해' }, k)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    w.restart();
    expect(await (await w.post('/api/chat', { text: '배포해' }, k)).json()).toEqual({ ok: true });
    expect(w.said).toEqual(['배포해']);
    await w.post('/api/chat', { text: '배포해' }, 'key-00000002'); await w.post('/api/chat', { text: '배포해' });
    expect(w.said).toHaveLength(3);
    const t = w.store.insertTeam({ name: 't' }).id;
    for (let i = 0; i < 2; i++) expect(await (await w.post(`/api/teams/${t}/message`, { text: '이어서' }, k)).json()).toEqual({ result: 'delivered' });
    expect(w.said.filter((x) => x.startsWith('team:'))).toEqual(['team:이어서']);
  });
  it('실패한 것은 기억하지 않아 같은 열쇠로 다시 된다 · 첨부도 한 번만 저장', async () => {
    const w = world(); const k = 'key-00000003';
    w.fail(true); expect((await w.post('/api/chat', { text: 'x' }, k)).status).toBe(500);
    w.fail(false); expect((await w.post('/api/chat', { text: 'x' }, k)).status).toBe(200);
    expect(w.said).toEqual(['x']);
    const up = async () => (await (await w.post('/api/uploads', { type: 'text/plain', name: 'a.txt', data: 'YQ==' }, k)).json()) as { id: string };
    expect((await up()).id).toBe((await up()).id);
  });
  it('접속 확인을 못 끝낸 요청은 처리하지 않고 503(다시 보내라) · 사람이 아니면 여전히 403', async () => {
    let why: string | null = BUSY;
    const w = world(async () => why);
    const r = await w.post('/api/chat', { text: 'x' }, 'key-00000004');
    expect(r.status).toBe(503);
    expect(await r.json()).toMatchObject({ code: 'check_busy' });
    why = '화면이 아닌 프로그램에서 온 요청';
    expect((await w.post('/api/chat', { text: 'x' }, 'key-00000004')).status).toBe(403);
    expect(w.said).toEqual([]);
    why = null; expect((await w.post('/api/chat', { text: 'x' }, 'key-00000004')).status).toBe(200);
    expect(w.said).toEqual(['x']);
  });
});
