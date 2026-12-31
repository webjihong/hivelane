/**
 * 큰 읽기를 본 스레드 밖에서: 같은 DB 파일을 읽기 전용으로 연 작업 스레드(WAL 이라 쓰기를 막지 않는다).
 * 본 스레드에서 몇 초씩 걸리는 것(벡터 검색·색인 세기·표 크기 재기·백업본 줄이기)만 여기로 보낸다.
 */
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import * as sqliteVec from 'sqlite-vec';
import type { DB } from './index.ts';

const WORKER = `
const { parentPort, workerData: w } = require('node:worker_threads');
const Database = require(w.driver);
let db = null;
const open = () => { if (!db) { db = new Database(w.path, { readonly: true, fileMustExist: true }); db.pragma('busy_timeout = 5000'); if (w.vec) try { db.loadExtension(w.vec); } catch {} } return db; };
const strip = (path) => {
  const d = new Database(path);
  try {
    const row = d.prepare("SELECT sql FROM sqlite_master WHERE name = 'search_vec'").get();
    if (!row || !row.sql) return 'none';
    d.loadExtension(w.vec);
    d.exec('DROP TABLE search_vec'); d.exec(row.sql); d.exec('VACUUM');
    return 'skipped';
  } catch (e) { return ('failed:' + (e && e.message || e)).slice(0, 200); } finally { d.close(); }
};
parentPort.on('message', (m) => {
  try { parentPort.postMessage({ id: m.id, ok: m.strip ? strip(m.strip) : open().prepare(m.sql).all(...m.args) }); }
  catch (e) { parentPort.postMessage({ id: m.id, err: String(e && e.message || e) }); }
});
`;

export class Offload {
  private w: Worker | null = null;
  private seq = 0;
  private waiting = new Map<number, { ok: (v: unknown) => void; err: (e: Error) => void }>();

  /** path 가 없으면(메모리 DB) 넘겨받은 연결로 그 자리에서 읽는다 */
  constructor(private path: string | null, private inline: DB | null = null) {}

  all<T>(sql: string, ...args: unknown[]): Promise<T[]> {
    if (!this.path) return new Promise((r) => { r(this.inline!.prepare(sql).all(...args) as T[]); });
    return this.send({ sql, args }) as Promise<T[]>;
  }
  /** 백업본에서 벡터 색인만 비운다(표 정의는 남김). 결과: skipped · none · failed:… */
  strip(path: string): Promise<string> { return this.send({ strip: path }) as Promise<string>; }

  close(): void { const w = this.w; this.w = null; void w?.terminate(); this.fail(new Error('closed')); }

  private send(m: object): Promise<unknown> {
    const w = this.worker();
    const id = ++this.seq;
    return new Promise((ok, err) => { this.waiting.set(id, { ok, err }); w.ref(); w.postMessage({ id, ...m }); });
  }
  private worker(): Worker {
    if (this.w) return this.w;
    let vec: string | null = null;
    try { vec = sqliteVec.getLoadablePath(); } catch { /* 벡터 없이 */ }
    const w = new Worker(WORKER, { eval: true, workerData: { path: this.path, vec, driver: createRequire(import.meta.url).resolve('better-sqlite3') } });
    this.w = w;
    w.on('message', (m: { id: number; ok?: unknown; err?: string }) => {
      const p = this.waiting.get(m.id);
      this.waiting.delete(m.id);
      if (!this.waiting.size) w.unref();
      if (m.err !== undefined) p?.err(new Error(m.err)); else p?.ok(m.ok);
    });
    // 스레드가 죽으면 기다리던 것은 실패로 돌리고 다음 요청 때 새로 띄운다
    const gone = (e: Error) => { if (this.w === w) { this.w = null; this.fail(e); } };
    w.on('error', gone);
    w.on('exit', () => gone(new Error('읽기 스레드가 꺼짐')));
    w.unref();
    return w;
  }
  private fail(e: Error): void { for (const p of this.waiting.values()) p.err(e); this.waiting.clear(); }
}

const pools = new WeakMap<DB, { quick: Offload; slow: Offload }>();
/** quick: 검색처럼 사람·총괄이 기다리는 것 · slow: 표 크기 재기·정리·백업처럼 오래 걸려도 되는 것(검색이 뒤에 줄 서지 않게 따로) */
export function offload(db: DB, lane: 'quick' | 'slow' = 'quick'): Offload {
  let p = pools.get(db);
  if (!p) { const path = db.memory ? null : db.name; pools.set(db, p = { quick: new Offload(path, db), slow: new Offload(path, db) }); }
  return p[lane];
}
