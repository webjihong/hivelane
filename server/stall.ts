/**
 * 본 스레드 멈춤 감시. 화면·팀·엔진이 모두 한 스레드에서 돌아, 긴 동기 작업 하나가 서버 전체를 세운다.
 * 멈춘 스레드는 스스로 기록할 수 없으므로 **다른 스레드**가 심장 박동을 보고 server.log 에 직접 쓴다
 * — 멈춘 채 강제 종료돼도 「무엇을 하다 멈췄는지」가 남는다.
 *   하던 일: 마지막 요청 · 마지막 조회(SQL 글만, 값은 남기지 않는다) · 이름 붙인 일(duty)
 */
import { Worker } from 'node:worker_threads';
import type { DB } from './db/index.ts';
import { logger } from './log.ts';

const log = logger('stall');
const SLOT = 400; // 글 한 칸(바이트)
const SLOTS = ['http', 'sql', 'duty'] as const;
type Slot = (typeof SLOTS)[number];
/** [박동, 칸마다 (길이, 하는 중인가, 시작 시각), 조회 수] */
const COUNT = 1 + SLOTS.length * 3;
const HEAD = 8 * (COUNT + 1);

let shared: { i: Float64Array; text: Buffer } | null = null;

function put(slot: Slot, what: string): void {
  if (!shared) return;
  const n = SLOTS.indexOf(slot);
  const len = shared.text.write(what, n * SLOT, SLOT, 'utf8');
  shared.i[1 + n * 3] = len;
  shared.i[2 + n * 3] = 1;
  shared.i[3 + n * 3] = Date.now();
}
const off = (slot: Slot): void => { if (shared) shared.i[2 + SLOTS.indexOf(slot) * 3] = 0; };

/** 요청을 받기 시작함(주소만, 물음표 뒤는 빼고) */
export const markHttp = (method: string, path: string): void => put('http', `${method} ${path}`);

/** 오래 걸릴 수 있는 동기 일에 이름을 붙인다 */
export function duty<T>(name: string, fn: () => T): T {
  put('duty', name);
  try { return fn(); } finally { off('duty'); }
}

const WARN_MS = 1000;
const flat = (sql: string): string => sql.replace(/\s+/g, ' ').trim().slice(0, 200);

/** 조회마다 시작·끝을 표시하고, 1초를 넘긴 것은 기록한다 */
export function watchDb(db: DB): void {
  const timed = <A extends unknown[], R>(sql: string, fn: (...a: A) => R) => (...a: A): R => {
    put('sql', sql);
    if (shared) shared.i[COUNT]!++;
    const t = performance.now();
    try { return fn(...a); } finally {
      off('sql');
      const ms = performance.now() - t;
      if (ms >= WARN_MS) log.warn(`느린 조회 ${(ms / 1000).toFixed(1)}초 · ${sql}`);
    }
  };
  const prepare = db.prepare.bind(db);
  db.prepare = ((sql: string) => {
    const s = prepare(sql);
    const label = flat(sql);
    for (const k of ['run', 'get', 'all'] as const) (s as unknown as Record<string, unknown>)[k] = timed(label, (s[k] as (...a: unknown[]) => unknown).bind(s));
    return s;
  }) as DB['prepare'];
  const exec = db.exec.bind(db);
  db.exec = ((sql: string) => timed(flat(sql), exec)(sql)) as DB['exec'];
}

/** 다른 스레드에서 도는 감시(묶은 서버에서도 되게 글로 넘긴다). 시각은 벽시계 — 맥이 잠든 동안은 이 스레드도 멈추므로 세지 않는다 */
const WATCHER = `
const { workerData: w } = require('node:worker_threads');
const { appendFileSync } = require('node:fs');
const i = new Float64Array(w.buf, 0, w.head / 8), text = Buffer.from(w.buf, w.head);
const nap = new Int32Array(new SharedArrayBuffer(4));
const say = (m) => { const l = new Date().toISOString() + ' WARN  [stall] ' + m; try { if (w.file) appendFileSync(w.file, l + '\\n'); } catch {} };
const NAME = { http: '마지막 요청', sql: '조회', duty: '일' };
const doing = () => w.slots.map((s, n) => {
  const len = i[1 + n * 3]; if (!len) return null;
  const on = i[2 + n * 3] === 1, at = i[3 + n * 3];
  if (s === 'duty' && !on) return null;
  const t = text.subarray(n * w.slot, n * w.slot + len).toString('utf8');
  return NAME[s] + (s === 'http' ? ' ' : on ? '(하는 중) ' : '(끝남) ') + t + ' · ' + Math.max(0, Math.round((Date.now() - at) / 1000)) + '초 전 시작';
}).filter(Boolean).concat('멈춘 동안 조회 ' + (i[w.count] - ran) + '건').join(' | ');
let ran = 0;
let beat = i[0], since = Date.now(), last = Date.now(), next = w.first, during = '';
for (;;) {
  Atomics.wait(nap, 0, 0, w.every);
  const now = Date.now();
  if (now - last > w.every + 3000) { since = now; next = w.first; ran = i[w.count]; } // 이 스레드도 못 돌았다(잠자기·맥 전체가 멈춤)
  last = now;
  if (i[0] === -1) break;
  if (i[0] !== beat) {
    if (next > w.first) say('본 스레드가 다시 움직임 · 약 ' + ((now - since) / 1000).toFixed(1) + '초 멈췄음 · ' + during);
    beat = i[0]; since = now; next = w.first; ran = i[w.count]; continue;
  }
  if (now - since >= next) { during = doing(); say('본 스레드가 ' + Math.round((now - since) / 1000) + '초째 멈춤 · ' + during); next = next * 3; }
}
`;

/** 감시를 켠다. 돌려준 함수로 끈다. file: 기록할 곳(server.log) */
export function startStallWatch(file: string | null, o: { firstMs?: number; everyMs?: number } = {}): () => void {
  const buf = new SharedArrayBuffer(HEAD + SLOT * SLOTS.length);
  const mine = { i: new Float64Array(buf, 0, HEAD / 8), text: Buffer.from(buf, HEAD) };
  shared = mine;
  const every = o.everyMs ?? 250;
  const beat = setInterval(() => { mine.i[0]!++; }, every);
  beat.unref();
  const w = new Worker(WATCHER, { eval: true, workerData: { buf, head: HEAD, count: COUNT, slot: SLOT, slots: SLOTS, file, every, first: o.firstMs ?? 2000 } });
  w.on('error', (e) => log.warn('멈춤 감시가 꺼짐', e));
  w.unref();
  return () => { clearInterval(beat); mine.i[0] = -1; if (shared === mine) shared = null; };
}
