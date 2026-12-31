/** 벡터 정리 명령: 바뀐 파일 벡터만 지움 · 중간에 실패하면 원래 그대로 · 되돌리기 · 서버가 켜져 있으면 멈춤 */
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { describe, expect, it } from 'vitest';
import { assertOff, plan, quiet, restore, slim, SlimError } from '../scripts/slim-vectors.ts';
import { openDb } from '../server/db/index.ts';
import { Search } from '../server/search/index.ts';
import { Store } from '../server/store.ts';
import { tmp } from './helpers.ts';

const TYPES = ['file', 'chat', 'file', 'message', 'file', 'summary', 'file', 'knowledge'];
/** 가짜 DB: 벡터 1,300개(묶음 둘). 기록이 없는 벡터 하나도 둔다 */
function world() {
  const dir = tmp(); const db = join(dir, 'hivelane.db'); const store = new Store(openDb(db)); sqliteVec.load(store.db);
  store.db.exec('CREATE VIRTUAL TABLE search_vec USING vec0(embedding float[4])');
  store.db.transaction(() => { for (let i = 0; i < 1300; i++) store.index(TYPES[i % 8] as never, `s${i}`, `가짜 글 ${i}`, null); })();
  const ins = store.db.prepare('INSERT INTO search_vec(rowid, embedding) VALUES (?, ?)');
  const ids = (store.db.prepare('SELECT rowid FROM fts_map ORDER BY rowid').all() as { rowid: number }[]).map((r) => r.rowid);
  store.db.transaction(() => { for (const i of ids) ins.run(BigInt(i), new Float32Array([i, 1, i % 7, 0.5])); ins.run(999_999n, new Float32Array([9, 9, 9, 9])); })();
  store.setKv('vec_meta', { dim: 4, provider: 'ollama', model: 'm' }); store.saveSettings({ embedding: { provider: 'ollama', model: 'm', url: 'http://127.0.0.1:1' } });
  store.db.close();
  return { dir, db, backups: join(dir, 'backups') };
}
const off = () => {};
const vecs = (db: string) => { const d = new Database(db, { readonly: true }); sqliteVec.load(d); try { return (d.prepare("SELECT v.rowid id, hex(v.embedding) e FROM search_vec v WHERE v.rowid NOT IN (SELECT rowid FROM fts_map WHERE source_type = 'file') ORDER BY v.rowid").all() as { id: number; e: string }[]); } finally { d.close(); } };
const count = (db: string, sql: string) => { const d = new Database(db, { readonly: true }); sqliteVec.load(d); try { return (d.prepare(sql).get() as { n: number }).n; } finally { d.close(); } };
const hash = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex');

describe('벡터 정리', () => {
  it('바뀐 파일 벡터만 지우고 나머지 값·기록·낱말 색인은 그대로 · 백업으로 되돌아간다 · 서버가 다시 만들지 않는다', async () => {
    const w = world(); const was = vecs(w.db); const rows = count(w.db, 'SELECT count(*) n FROM fts_map'); const out: string[] = [];
    const r = slim({ ...w, guard: off, say: (s) => out.push(s) });
    expect(r).toMatchObject({ removed: 650, kept: 651 }); expect(was).toHaveLength(651);
    expect(vecs(w.db)).toEqual(was); expect(count(w.db, 'SELECT count(*) n FROM search_vec_rowids')).toBe(651);
    expect(count(w.db, 'SELECT count(*) n FROM fts_map')).toBe(rows); expect(count(w.db, `SELECT count(*) n FROM search_fts WHERE search_fts MATCH '"가짜 글 8"'`)).toBeGreaterThan(0);
    // 건수는 지우기 전에 보인다
    expect(out.findIndex((s) => s.includes('지울 벡터 650건'))).toBeLessThan(out.findIndex((s) => s.includes('삭제')));
    expect(readdirSync(w.dir).filter((n) => n.includes('slim'))).toEqual([]); expect(readdirSync(w.backups)).toHaveLength(1);
    // 서버의 채우기·새 기록
    const s = new Store(openDb(w.db)); const search = new Search(s); search.embed = async (xs) => xs.map(() => [1, 2, 3, 4]);
    expect(await search.fillMissing()).toBe(0); s.index('file', 'new', 'src/a.ts', null); await new Promise((x) => setTimeout(x, 50)); expect(await search.fillMissing()).toBe(0);
    expect(plan(s.db)).toMatchObject({ remove: 0, kept: 651 });
    s.saveSettings({ embedding: { provider: 'ollama', model: 'm2', url: 'http://127.0.0.1:1' } });
    expect(await search.reindexAll()).toBe(650); expect(plan(s.db).remove).toBe(0); search.enabled = () => false; s.db.close(); // 다음 시험의 새 기록을 닫힌 DB 가 받지 않게
    expect(() => slim({ ...w, guard: off })).toThrow('이미 정리됨');
    // 되돌리기: 지금 것은 따로 남는다
    const b = restore({ ...w, guard: off }, r.backup);
    expect(plan2(w.db)).toMatchObject({ remove: 650, kept: 651 }); expect(vecs(w.db)).toEqual(was); expect(plan2(b.aside!).remove).toBe(0); expect(existsSync(r.backup)).toBe(true);
  });
  it('어느 단계에서 실패해도 원래 DB 파일은 그대로이고 만들던 사본은 치운다', () => {
    const w = world(); const was = hash(w.db); const steps: string[] = [];
    slim({ ...world(), guard: off, failAt: (s) => { steps.push(s); } }); expect(steps).toHaveLength(8);
    steps.forEach((_, i) => {
      let n = -1; let err: unknown;
      try { slim({ ...w, guard: off, failAt: () => { if (++n === i) throw new Error('일부러'); } }); } catch (e) { err = e; }
      expect(err, `${i}`).toBeInstanceOf(SlimError); expect((err as SlimError).swapped).toBe(false); expect((err as SlimError).message).toBe('일부러');
      expect(hash(w.db), `${i}`).toBe(was); expect(readdirSync(w.dir).filter((x) => x.includes('slim'))).toEqual([]);
    });
  });
  it('바꿔 끼우기 직전에 서버가 켜지면 멈추고, 망가진 백업으로는 되돌리지 않는다', () => {
    const w = world(); const was = hash(w.db); let n = 0;
    expect(() => slim({ ...w, guard: () => { if (++n === 3) throw new Error('서버가 켜져 있습니다'); } })).toThrow('서버가 켜져 있습니다'); expect(hash(w.db)).toBe(was);
    expect(() => restore({ ...w, guard: off }, join(import.meta.dirname, 'helpers.ts'))).toThrow(); expect(hash(w.db)).toBe(was);
  });
  it('지금 DB 가 없거나 깨져도 되돌리고, 깨진 것은 따로 둔다 · -wal 이 딸린 파일은 받지 않는다', () => {
    const w = world(); const was = hash(w.db); const bk = join(w.dir, 'b.db'); copyFileSync(w.db, bk);
    rmSync(w.db); expect(restore({ ...w, guard: off }, bk).aside).toBeNull(); expect(hash(w.db)).toBe(was);
    writeFileSync(w.db, 'x'.repeat(9000)); writeFileSync(`${w.db}-wal`, 'wal'); const r = restore({ ...w, guard: off }, bk);
    expect(hash(w.db)).toBe(was); expect(readFileSync(r.aside!, 'utf8')).toBe('x'.repeat(9000)); expect(readFileSync(`${r.aside}-wal`, 'utf8')).toBe('wal'); expect(existsSync(`${w.db}-wal`)).toBe(false);
    writeFileSync(`${bk}-wal`, 'wal'); expect(() => restore({ ...w, guard: off }, bk)).toThrow('-wal'); expect(hash(w.db)).toBe(was);
  });
  it('합치지 않은 기록(-wal)이 있어도 빠뜨리지 않고, 심볼릭 링크면 진짜 파일을 바꾼다 · 놓은 사이 쓴 것이 있으면 멈춘다', () => {
    const a = world(); const live = new Database(a.db); live.pragma('wal_autocheckpoint = 0'); live.prepare("INSERT INTO settings (key, value) VALUES ('zz', '1')").run();
    const w = { db: join(tmp(), 'hivelane.db'), backups: join(tmp(), 'b') }; copyFileSync(a.db, w.db); copyFileSync(`${a.db}-wal`, `${w.db}-wal`); live.close();
    const link = join(tmp(), 'link.db'); symlinkSync(w.db, link);
    slim({ ...w, db: link, guard: off }); expect(count(w.db, "SELECT count(*) n FROM settings WHERE key = 'zz'")).toBe(1); expect(plan2(w.db).remove).toBe(0);
    let n = 0; const b = world();
    const write = () => { if (++n === 3) { const d = new Database(b.db); d.prepare("INSERT INTO settings (key, value) VALUES ('late', '1')").run(); d.close(); } };
    expect(() => slim({ ...b, guard: write })).toThrow('다른 프로그램이 DB 에 썼습니다'); expect(count(b.db, "SELECT count(*) n FROM settings WHERE key = 'late'")).toBe(1); expect(plan2(b.db).remove).toBe(650);
  });
  it('재시작이 끝나지 않았거나 답을 알 수 없으면 「멈춰도 된다」고 하지 않는다', async () => {
    const w = world(); let code = 200; let body: unknown = { busy: [] };
    const srv = createServer((_q, r) => { r.statusCode = code; r.end(JSON.stringify(body)); }); await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r)); const port = (srv.address() as { port: number }).port;
    try {
      expect(await quiet(port, w.dir)).toContain('멈춰도 됩니다'); body = { busy: [{ name: '가팀', wait: true }] }; expect(await quiet(port, w.dir)).toContain('멈추지 마세요');
      code = 403; body = { error: 'x' }; expect(await quiet(port, w.dir)).toContain('확인하지 못했습니다'); code = 200; body = {}; expect(await quiet(port, w.dir)).toContain('확인하지 못했습니다');
      mkdirSync(join(w.dir, 'restart'), { recursive: true }); writeFileSync(join(w.dir, 'restart', 'op.json'), JSON.stringify({ id: 'x', phase: 'confirmed' }));
      expect(await quiet(port, w.dir)).toContain('재시작'); expect(() => assertOff(w.db)).toThrow('재시작');
    } finally { srv.close(); }
    expect(await quiet(port, w.dir + '-none')).toContain('확인하지 못했습니다');
  });
  it('다른 프로그램이 DB 를 열고 있으면 아무것도 하지 않는다', async () => {
    const w = world(); assertOff(w.db);
    const p = spawn(process.execPath, ['-e', `const D=require('better-sqlite3');const d=new D(${JSON.stringify(w.db)});d.prepare('select 1').get();console.log('ok');setInterval(()=>{},1000)`], { cwd: join(import.meta.dirname, '..') });
    try { await new Promise((r) => p.stdout.once('data', r)); expect(() => slim(w)).toThrow(/서버가 켜져 있습니다.*\d+/); expect(existsSync(w.backups)).toBe(false); } finally { p.kill(); }
  });
});
const plan2 = (db: string) => { const d = new Database(db, { readonly: true }); sqliteVec.load(d); try { return plan(d); } finally { d.close(); } };
