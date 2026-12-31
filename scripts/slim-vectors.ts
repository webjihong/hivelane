/**
 * 검색용 벡터에서 「바뀐 파일」(경로·줄 수뿐) 것만 지우고 DB 를 압축한다. 서버가 꺼져 있을 때만 돈다. 따라 할 순서: docs/ko/SLIM_VECTORS.md
 *   npm run db:slim -- --check            지울 건수·남길 건수·일하는 팀 보기(읽기만 · 서버가 켜져 있어도 됨)
 *   npm run db:slim                       정리(확인 → 백업 → 백업 확인 → 삭제 → 압축 → 확인 → 바꿔 끼우기)
 *   npm run db:slim -- --restore <백업>   백업으로 되돌리기
 *   --db <파일>                           다른 DB 로 연습
 *
 * 원래 DB 에는 지우기·압축을 하지 않는다. 사본에서 만들고 확인까지 끝난 새 파일을 마지막에 이름만 바꿔 끼운다 → 그 전에 실패하면 원래 DB 는 그대로다.
 * 벡터 표는 줄만 지우면 자리가 줄지 않는다(1,024개 묶음 단위로 담겨 있고, 묶음마다 남길 것이 섞여 있다) → 남길 것만 새 표에 다시 담은 뒤 압축한다.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, realpathSync, renameSync, rmSync, statfsSync, statSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { loadConfig } from '../server/config.ts';
import { ENDED, readOp } from '../server/restart/files.ts';

type DB = Database.Database;
const LABEL = 'com.webjihong.hivelane';
const FILE_ROWS = "SELECT rowid FROM fts_map WHERE source_type = 'file'";
const KEEP = `FROM search_vec_rowids WHERE rowid NOT IN (${FILE_ROWS})`;
const GB = (n: number) => `${(n / 1e9).toFixed(2)}GB`;
const num = (n: number) => n.toLocaleString('en-US');
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');

export interface SlimOpts { db: string; backups: string; say?: (s: string) => void; /** 시험용: 이 단계에서 실패시킨다 */ failAt?: (step: string) => void; /** 시험용: 서버 확인 바꾸기 */ guard?: (db: string) => void }
export interface SlimResult { backup: string; removed: number; kept: number; before: number; after: number }
/** 원래 DB 를 바꾸기 전(false)인지 뒤(true)인지 */
export class SlimError extends Error { constructor(m: string, readonly swapped: boolean, readonly backup: string | null) { super(m); } }

const open = (path: string, readonly = false): DB => { const d = new Database(path, { readonly, fileMustExist: true }); try { sqliteVec.load(d); d.pragma('busy_timeout = 3000'); return d; } catch (e) { d.close(); throw e; } };
const one = (d: DB, sql: string): number => (d.prepare(sql).get() as { n: number }).n;
const sizeOf = (p: string): number => (existsSync(p) ? statSync(p).size : 0);
const drop = (p: string): void => { for (const s of ['', '-wal', '-shm', '-journal']) rmSync(p + s, { force: true }); };
const sync = (p: string): void => { const f = openSync(p, 'r'); try { fsyncSync(f); } finally { closeSync(f); } };
/** 복제(APFS 면 순식간이고 자리도 거의 안 쓴다 · 아니면 그냥 복사). 이미 있으면 덮지 않는다 */
const clone = (from: string, to: string): void => { copyFileSync(from, to, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE); sync(to); };
/** 백업 폴더에 복제. 다 만든 뒤에야 제 이름을 붙인다(반쪽짜리가 백업처럼 보이지 않게) */
const cloneNamed = (from: string, to: string): void => { const part = `${to}.partial`; try { clone(from, part); renameSync(part, to); sync(dirname(to)); } catch (e) { rmSync(part, { force: true }); throw e; } };
function space(dir: string, need: number): void {
  const f = statfsSync(dir); const free = f.bavail * f.bsize;
  if (free < need) throw new Error(`빈 공간이 모자랍니다(${dir}: ${GB(free)} < ${GB(need)})`);
}
/** 화면에서 시작한 재시작이 아직 끝나지 않았나(감시자가 서버를 다시 켜거나 DB 를 되돌릴 수 있다) */
const restarting = (home: string): boolean => { const op = readOp(home); return !!op && !ENDED.includes(op.phase); };

/** 이 DB 를 연 프로그램이 있거나 launchd 가 곧 다시 켤 수 있으면 멈춘다. 확인하지 못해도 멈춘다 */
export function assertOff(db: string): void {
  const files = [db, `${db}-wal`, `${db}-shm`].filter(existsSync);
  if (restarting(dirname(db))) throw new Error('화면에서 시작한 재시작이 아직 끝나지 않았습니다. 서버를 다시 켜고 몇 분 뒤에 하세요');
  if (files.length) {
    const r = spawnSync('/usr/sbin/lsof', ['-nPw', '-F', 'pc', '--', ...files], { encoding: 'utf8', timeout: 30_000 });
    if (r.error || (r.status !== 0 && r.stderr.trim())) throw new Error(`DB 를 쓰는 프로그램이 있는지 확인하지 못했습니다: ${r.error?.message ?? r.stderr.trim()}`);
    const who = [...r.stdout.matchAll(/^p(\d+)\nc(.+)$/gm)].filter((m) => Number(m[1]) !== process.pid).map((m) => `${m[2]}(${m[1]})`);
    if (who.length) throw new Error(`서버가 켜져 있습니다. DB 를 쓰는 프로그램: ${who.join(', ')}`);
  }
  const l = spawnSync('/bin/launchctl', ['print', `gui/${userInfo().uid}/${LABEL}`], { encoding: 'utf8', timeout: 15_000 });
  if (l.error) throw new Error(`launchd 상태를 확인하지 못했습니다: ${l.error.message}`);
  if (l.status !== 0 && l.status !== 113) throw new Error(`launchd 상태를 확인하지 못했습니다(${l.status}): ${l.stderr.trim()}`); // 113 = 그런 서비스 없음
  if (l.status === 0) {
    const home = l.stdout.match(/HIVELANE_HOME => (.+)/)?.[1]?.trim();
    const theirs = home && existsSync(join(home, 'hivelane.db')) ? realpathSync(join(home, 'hivelane.db')) : null;
    if (!theirs || !existsSync(db) || theirs === realpathSync(db)) throw new Error('launchd 에 서버가 등록돼 있어 저절로 다시 켜질 수 있습니다. 먼저 launchctl bootout 으로 멈추세요');
  }
}

export interface Plan { remove: number; keep: Record<string, number>; kept: number; total: number }
export function plan(d: DB): Plan {
  const rows = d.prepare("SELECT coalesce(m.source_type, '(기록 없음)') t, count(*) n FROM search_vec_rowids r LEFT JOIN fts_map m ON m.rowid = r.rowid GROUP BY 1").all() as { t: string; n: number }[];
  const keep = Object.fromEntries(rows.filter((r) => r.t !== 'file').map((r) => [r.t, r.n]));
  const kept = Object.values(keep).reduce((a, b) => a + b, 0); const remove = rows.find((r) => r.t === 'file')?.n ?? 0;
  return { remove, keep, kept, total: kept + remove };
}
const planText = (p: Plan) => `지울 벡터 ${num(p.remove)}건(바뀐 파일) · 남길 벡터 ${num(p.kept)}건(${Object.entries(p.keep).map(([k, n]) => `${k} ${num(n)}`).join(' · ')})`;

function integrity(d: DB): void {
  const r = d.pragma('integrity_check(5)') as { integrity_check: string }[];
  if (r.length !== 1 || r[0]!.integrity_check !== 'ok') throw new Error(`무결성 확인 실패: ${r.map((x) => x.integrity_check).join(' / ').slice(0, 400)}`);
}
/** 벡터 표를 뺀 모든 표의 정의와 건수 */
function shape(d: DB): Record<string, string> {
  const out: Record<string, string> = {};
  for (const t of d.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'search_vec%' AND name NOT LIKE 'sqlite_%'").all() as { type: string; name: string; sql: string | null }[]) {
    out[`${t.type} ${t.name}`] = `${t.sql}${t.type === 'table' ? ` = ${one(d, `SELECT count(*) n FROM "${t.name.replace(/"/g, '""')}"`)}` : ''}`;
  }
  return out;
}
/** 남길 벡터의 번호와 값 전체의 지문 */
function print(d: DB, ids: number[]): string {
  const h = createHash('sha256'); const get = d.prepare('SELECT embedding FROM search_vec WHERE rowid = ?');
  for (const id of ids) { const r = get.get(BigInt(id)) as { embedding: Buffer } | undefined; if (!r) throw new Error(`벡터 ${id} 를 읽지 못했습니다`); h.update(`${id}:`).update(r.embedding); }
  return h.digest('hex');
}
const idsOf = (d: DB, from: string): number[] => (d.prepare(`SELECT rowid ${from} ORDER BY rowid`).all() as { rowid: number }[]).map((r) => r.rowid);

interface Held { d: DB; mark: string }
/** 파일이 그대로인지 보는 표시 */
const markOf = (p: string): string => { const s = statSync(p, { bigint: true }); return `${s.ino}:${s.size}:${s.mtimeNs}`; };
const release = (h: Held | null): void => { try { h?.d.close(); } catch { /* 이미 닫힘 */ } };
/** WAL 을 본 파일에 합치고, 끝날 때까지 다른 프로그램이 쓰지 못하게 잡아 둔다 */
function hold(path: string): Held {
  const d = open(path);
  try {
    const c = (d.pragma('wal_checkpoint(TRUNCATE)') as { busy: number }[])[0];
    if (c?.busy) throw new Error('DB 를 다른 프로그램이 쓰고 있습니다');
    d.exec('BEGIN IMMEDIATE');
    if (sizeOf(`${path}-wal`)) throw new Error('그사이 다른 프로그램이 DB 에 썼습니다');
    return { d, mark: markOf(path) };
  } catch (e) { d.close(); throw e; }
}
/** 확인이 끝난 새 파일을 제자리에. 잡아 둔 뒤로 누가 열거나 썼으면 멈춘다 */
function swap(h: Held, from: string, to: string, guard: (db: string) => void): void {
  guard(to);
  h.d.exec('ROLLBACK'); h.d.close();
  guard(to);
  if (sizeOf(`${to}-wal`) || markOf(to) !== h.mark) throw new Error('그사이 다른 프로그램이 DB 에 썼습니다');
  for (const s of ['-wal', '-shm']) rmSync(to + s, { force: true });
  put(from, to);
}
function put(from: string, to: string): void { renameSync(from, to); try { sync(dirname(to)); } catch { /* 이름은 이미 바뀌었다 */ } }

export function slim(o: SlimOpts): SlimResult {
  const say = o.say ?? (() => {}); const guard = o.guard ?? assertOff;
  const db = realpathSync(o.db); const work = `${db}.slim-work`; const next = `${db}.slim-new`;
  let backup: string | null = null; let swapped = false; let held: Held | null = null; let n = 0;
  const t0 = Date.now();
  const step = <T>(name: string, fn: () => T): T => { say(`[${++n}/8] ${name} …`); o.failAt?.(name); const t = Date.now(); const v = fn(); say(`      끝남 · ${((Date.now() - t) / 1000).toFixed(1)}초`); return v; };
  try {
    step('서버가 꺼져 있는지 확인', () => guard(db));
    const before = sizeOf(db) + sizeOf(`${db}-wal`);
    step('빈 공간 확인', () => {
      const need = before * 3 + 1e9; mkdirSync(o.backups, { recursive: true });
      say(`      DB ${GB(before)} · 필요한 빈 공간 ${GB(need)}`);
      space(dirname(db), need); space(o.backups, before + 1e9);
      drop(work); drop(next); // 지난번에 중간에 멈춘 사본
    });
    const p = step('백업', () => {
      held = hold(db);
      const v = plan(held.d); say(`      ${planText(v)}`);
      if (!v.remove) throw new Error('지울 벡터가 없습니다(이미 정리됨)');
      const file = join(o.backups, `pre-slim-${stamp()}.db`); cloneNamed(db, file); backup = file;
      say(`      ${file} · ${GB(sizeOf(file))}`);
      return v;
    });
    const { ids, sig, was } = step('백업이 온전한지 확인', () => {
      const d = open(backup!, true);
      try {
        integrity(d);
        const b = plan(d); if (b.remove !== p.remove || b.kept !== p.kept) throw new Error('백업의 건수가 다릅니다');
        const was = shape(d); const now = shape(held!.d); if (JSON.stringify(was) !== JSON.stringify(now)) throw new Error('백업의 표가 원래와 다릅니다');
        const ids = idsOf(d, KEEP); return { ids, sig: print(d, ids), was };
      } finally { d.close(); for (const s of ['-wal', '-shm']) rmSync(backup! + s, { force: true }); } // 읽으며 생긴 빈 파일
    });
    step(`「바뀐 파일」 벡터 ${num(p.remove)}건 삭제(사본에서)`, () => {
      clone(backup!, work);
      const d = open(work);
      try {
        d.pragma('journal_mode = DELETE'); d.pragma('synchronous = OFF'); // 버려도 되는 사본
        const sql = (d.prepare("SELECT sql FROM sqlite_master WHERE name = 'search_vec'").get() as { sql: string }).sql;
        d.transaction(() => {
          d.exec('CREATE TEMP TABLE slim_keep (rowid INTEGER PRIMARY KEY, embedding BLOB NOT NULL)');
          const get = d.prepare('SELECT embedding FROM search_vec WHERE rowid = ?'); const put = d.prepare('INSERT INTO slim_keep VALUES (?, ?)');
          for (const id of ids) put.run(id, (get.get(BigInt(id)) as { embedding: Buffer }).embedding);
          d.exec('DROP TABLE search_vec'); d.exec(sql);
          const ins = d.prepare('INSERT INTO search_vec(rowid, embedding) VALUES (?, ?)'); const read = d.prepare('SELECT embedding FROM slim_keep WHERE rowid = ?');
          for (const id of ids) ins.run(BigInt(id), (read.get(id) as { embedding: Buffer }).embedding);
        })();
      } finally { d.close(); }
    });
    step('압축', () => {
      const d = open(work, true);
      try { d.prepare('VACUUM INTO ?').run(next); } finally { d.close(); }
      drop(work);
      const w = open(next); try { w.pragma('journal_mode = WAL'); } finally { w.close(); }
      sync(next);
    });
    step('무결성·건수 확인', () => {
      const d = open(next, true);
      try {
        integrity(d);
        const now = shape(d); const bad = [...new Set([...Object.keys(was), ...Object.keys(now)])].filter((k) => was[k] !== now[k]);
        if (bad.length) throw new Error(`정리 뒤 달라진 표: ${bad.join(', ')}`);
        const a = plan(d); say(`      정리 뒤 벡터: 바뀐 파일 ${num(a.remove)}건 · 남은 것 ${num(a.kept)}건`);
        if (a.remove || a.kept !== p.kept) throw new Error('벡터 건수가 맞지 않습니다');
        const left = idsOf(d, 'FROM search_vec_rowids'); if (left.length !== ids.length || print(d, ids) !== sig) throw new Error('남긴 벡터의 값이 원래와 다릅니다');
      } finally { d.close(); }
      for (const s of ['-wal', '-shm']) rmSync(next + s, { force: true });
    });
    step('새 DB 로 바꿔 끼우기', () => { swap(held!, next, db, guard); swapped = true; });
    const after = sizeOf(db);
    say(`완료 · ${((Date.now() - t0) / 1000).toFixed(0)}초 · ${GB(before)} → ${GB(after)}(${GB(before - after)} 줄어듦)`);
    return { backup: backup!, removed: p.remove, kept: p.kept, before, after };
  } catch (e) {
    release(held);
    if (!swapped) { try { drop(work); drop(next); } catch { /* 다음 실행이 치운다 */ } }
    throw new SlimError(e instanceof Error ? e.message : String(e), swapped, backup);
  }
}

/** 백업으로 되돌린다. 지금 DB 는 지우지 않고 backups 에 따로 둔다(없거나 깨져 있어도 되돌릴 수 있다) */
export function restore(o: SlimOpts, from: string): { aside: string | null } {
  const say = o.say ?? (() => {}); const guard = o.guard ?? assertOff;
  const has = existsSync(o.db); const db = has ? realpathSync(o.db) : resolve(o.db); const src = realpathSync(from); const next = `${db}.slim-new`;
  if (src === db) throw new Error('지금 쓰는 DB 는 백업이 아닙니다');
  if (sizeOf(`${src}-wal`)) throw new Error('이 파일에는 아직 합치지 않은 기록(-wal)이 딸려 있어 그대로 쓰면 최근 기록이 빠집니다. pre-slim-… 백업을 고르세요');
  let held: Held | null = null;
  try {
    say('[1/4] 서버가 꺼져 있는지 확인 …'); guard(db);
    say('[2/4] 백업 복제 …'); drop(next); mkdirSync(o.backups, { recursive: true });
    space(dirname(db), sizeOf(src) + 1e9); space(o.backups, sizeOf(db) + 1e9);
    clone(src, next);
    say('[3/4] 복제본이 온전한지 확인 …');
    const d = open(next); try { integrity(d); say(`      ${planText(plan(d))}`); d.pragma('journal_mode = WAL'); } finally { d.close(); }
    for (const s of ['-wal', '-shm']) rmSync(next + s, { force: true });
    say('[4/4] 바꿔 끼우기 …');
    let aside: string | null = has ? join(o.backups, `pre-slim-restore-${stamp()}.db`) : null;
    if (aside) {
      // 깨진 DB 는 여는 것만으로 -wal 이 지워질 수 있다 → 열기 전에 그대로 복제해 둔다
      const raw = aside.replace(/\.db$/, '-broken.db'); cloneNamed(db, raw); if (sizeOf(`${db}-wal`)) cloneNamed(`${db}-wal`, `${raw}-wal`);
      try { held = hold(db); } catch (e) {
        if (!/^SQLITE_(NOTADB|CORRUPT)/.test(String((e as { code?: string }).code))) { drop(raw); throw e; }
        aside = raw; say('      지금 DB 는 깨져서 열 수 없습니다. 그대로 따로 둡니다');
      }
      if (held) { cloneNamed(db, aside); drop(raw); swap(held, next, db, guard); }
    }
    if (!held) { guard(db); for (const s of ['-wal', '-shm']) rmSync(db + s, { force: true }); put(next, db); }
    say(`되돌림 완료${aside ? ` · 되돌리기 직전 DB 는 ${aside}` : ''}`);
    return { aside };
  } catch (e) { release(held); try { drop(next); } catch { /* 다음 실행이 치운다 */ } throw e; }
}

/** 지금 서버를 멈춰도 되는지. 확실할 때만 「멈춰도 됩니다」 */
export async function quiet(port: number, home: string): Promise<string> {
  if (restarting(home)) return '지금은 멈추지 마세요 · 화면에서 시작한 재시작이 아직 끝나지 않았습니다';
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/restart`, { signal: AbortSignal.timeout(10_000) });
    const v = (r.ok ? await r.json() : null) as { busy?: { name?: string; wait?: boolean }[] } | null;
    if (!v || !Array.isArray(v.busy)) return `일하는 팀이 있는지 확인하지 못했습니다(응답 ${r.status}) · 화면에서 직접 확인하세요`;
    const busy = v.busy.filter((b) => b.wait);
    return busy.length ? `지금은 멈추지 마세요 · 일하는 중 ${busy.length}: ${busy.map((b) => (b.name ?? '?').replace(/\s+/g, ' ').slice(0, 30)).join(' / ')}` : '일하는 팀이 없습니다 · 서버를 멈춰도 됩니다';
  } catch (e) { return `서버가 답하지 않아 일하는 팀이 있는지 확인하지 못했습니다(${e instanceof Error ? e.message : String(e)}). 서버를 이미 껐다면 정상입니다`; }
}

const startCmd = 'launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/' + `${LABEL}.plist`;
async function main(argv: string[]): Promise<number> {
  const cfg = loadConfig(); const val = (k: string) => { const i = argv.indexOf(k); return i < 0 ? null : argv[i + 1] ?? ''; };
  const known = ['--check', '--db', '--restore', val('--db'), val('--restore')];
  const odd = argv.filter((a) => !known.includes(a)); if (odd.length || val('--db') === '' || val('--restore') === '') { console.error(`모르는 인자: ${odd.join(' ') || '값이 비었습니다'}`); return 2; }
  const own = val('--db'); const db = own ? resolve(own) : cfg.dbPath; const say = (s: string) => console.log(s);
  if (!existsSync(db) && !val('--restore')) { console.error(`DB 가 없습니다: ${db}`); return 2; }
  const o: SlimOpts = { db, backups: own ? join(dirname(db), 'backups') : join(cfg.home, 'backups'), say };
  const flag = own ? ` --db ${JSON.stringify(db)}` : '';
  if (argv.includes('--check')) {
    const d = open(db, true); try { say(planText(plan(d))); } finally { d.close(); }
    const f = statfsSync(dirname(db)); say(`DB ${GB(sizeOf(db))} · 빈 공간 ${GB(f.bavail * f.bsize)}`);
    if (own) return 0;
    say(await quiet(cfg.port, dirname(db)));
    return 0;
  }
  const back = val('--restore');
  try {
    if (back) { restore(o, resolve(back)); if (!own) say(`서버 켜기: ${startCmd}`); return 0; }
    const r = slim(o);
    say(`백업: ${r.backup}`);
    say(`되돌리기(서버를 끈 채로): npm run db:slim --${flag} --restore ${JSON.stringify(r.backup)}`);
    if (!own) say(`서버 켜기: ${startCmd}`);
    return 0;
  } catch (e) {
    console.error(`\n멈춤: ${e instanceof Error ? e.message : String(e)}`);
    const bk = e instanceof SlimError ? e.backup : null;
    if (e instanceof SlimError && e.swapped) console.error(`DB 를 이미 바꿨습니다. 되돌리기(서버를 끈 채로): npm run db:slim --${flag} --restore ${JSON.stringify(bk)}`);
    else if (back) console.error('되돌리지 못했습니다. 지금 DB 는 바뀌지 않았습니다. 위 이유를 고친 뒤 같은 명령을 다시 하세요.');
    else console.error(`원래 DB 는 바뀌지 않았습니다. 되돌릴 것 없이 서버를 다시 켜면 됩니다.${bk ? ` 만들어 둔 백업: ${bk}(지워도 됩니다)` : ''}`);
    if (!own) console.error(`서버 켜기(꺼져 있으면): ${startCmd}`);
    return 1;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = await main(process.argv.slice(2));
