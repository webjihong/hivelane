/**
 * 원격 재시작이 쓰는 파일들: ~/.hivelane/restart(진행 상태·감시자) · ~/.hivelane/fallback(되돌릴 직전 판)
 * 감시자(guardian.mjs)와 말을 맞추는 곳이라 모양을 바꾸면 양쪽을 같이 고친다.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import type { RestartBy, RestartResult } from '../../shared/restart.ts';
import type { DB } from '../db/index.ts';
import { MIGRATIONS } from '../db/schema.ts';

/** 지금 도는 코드의 뿌리: 저장소(server/restart/*.ts) 또는 앱 안(dist 아래 server/index.mjs) — 둘 다 두 단계 위 */
export const CODE_ROOT = join(import.meta.dirname, '..', '..');

export type Phase = 'armed' | 'switching' | 'confirmed' | 'rolling-back' | 'done' | 'rolled-back' | 'failed' | 'aborted';
export const ENDED: Phase[] = ['done', 'rolled-back', 'failed', 'aborted'];

/** 서비스가 띄우는 것: 소스 설치는 껍데기 스크립트, 맥 앱은 plist 자체(바꾸면 다시 등록해야 한다) */
export interface Launch { file: string; reload: boolean; text: string }

export interface Op {
  id: string; phase: Phase; mode: 'idle' | 'now' | 'auto'; by: RestartBy; at: string;
  from: { sha: string | null; version: string; boot: string; pid: number };
  to: { sha: string | null; version: string };
  /** 되돌릴 판(fallback 폴더 이름) */
  kept: string;
  label: string; domain: string; plist: string; port: number; remotePort: number; home: string; dbPath: string; errLog: string | null;
  launch: { file: string; reload: boolean; target: string; back: string };
  texts: { failTitle: string; failBody: string };
  limits?: Record<string, number>;
  guardian?: { pid: number; at: string };
  switchedAt?: string; confirmedAt?: string; finishedAt?: string; result?: RestartResult;
}

/** 보관한 판에 적어 두는 것: 원래 어디서 온 무엇인지 */
export interface Origin { id: string; kind: 'source' | 'app'; root: string; sha: string | null; version: string; at: string; launch: Launch }

export const restartDir = (home: string): string => join(home, 'restart');
export const fallbackDir = (home: string): string => join(home, 'fallback');
export const opPath = (home: string): string => join(restartDir(home), 'op.json');

export function readJson<T>(p: string): T | null { try { return JSON.parse(readFileSync(p, 'utf8')) as T; } catch { return null; } }
export function writeAtomic(p: string, text: string): void {
  mkdirSync(dirname(p), { recursive: true });
  const t = `${p}.tmp`;
  writeFileSync(t, text);
  renameSync(t, p);
}
export const readOp = (home: string): Op | null => readJson<Op>(opPath(home));
export const writeOp = (home: string, op: Op): void => writeAtomic(opPath(home), JSON.stringify(op, null, 2));

/** 지난 재시작(최근 것부터) — DB 를 되돌려도 남게 파일로 둔다 */
export function readHistory(home: string, max = 20): Op[] {
  try {
    const lines = readFileSync(join(restartDir(home), 'history.jsonl'), 'utf8').split('\n').filter(Boolean).slice(-max).reverse();
    return lines.flatMap((l) => { try { return [JSON.parse(l) as Op]; } catch { return []; } });
  } catch { return []; }
}

/** 지금 도는 것의 뿌리 폴더: 소스면 저장소, 앱이면 .app */
export function runtimeRoot(execPath = process.execPath, codeRoot = CODE_ROOT, asApp = !!process.env.ELECTRON_RUN_AS_NODE): string | null {
  if (!asApp) return codeRoot;
  const app = codeRoot.match(/^(.*?\.app)\//)?.[1];
  return app && execPath.startsWith(`${app}/`) ? app : null;
}
/** 보관한 판에서 도는 중이면 원래 판 정보 */
export function originOf(home: string, root = runtimeRoot()): Origin | null {
  if (!root || dirname(dirname(root)) !== fallbackDir(home)) return null;
  return readJson<Origin>(join(dirname(root), 'origin.json'));
}

const shq = (s: string): string => s.replace(/'/g, `'\\''`);
const xml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
/** 띄우는 글 속의 폴더를 다른 폴더로(껍데기 스크립트는 따옴표 규칙, plist 는 XML 규칙) */
export function retarget(l: Launch, from: string, to: string): string {
  const enc = l.reload ? xml : shq;
  const src = enc(from), dst = enc(to);
  // 이름이 앞부분만 같은 다른 폴더(…/hivelane-old)는 건드리지 않는다
  return l.text.split(src).reduce((out, part, i) => (i === 0 ? part : out + (/^[/'<]/.test(part) ? dst : src) + part), '');
}

/** 소스 설치의 껍데기 스크립트 글 — 설치(scripts/service.ts)와 같은 글을 써야 되돌릴 때 바꿔 끼울 수 있다 */
export function launcherText(root: string, node: string): string {
  const q = (x: string) => `'${shq(x)}'`;
  const tsx = join(root, 'node_modules', 'tsx', 'dist', 'esm', 'index.mjs');
  return `#!/bin/sh\n# Hivelane 서버(launchd 가 띄움) — 로그인 항목에 Hivelane 으로 보이게 하는 껍데기\ncd ${q(root)} && exec ${q(node)} --import ${q(tsx)} ${q(join(root, 'server', 'index.ts'))}\n`;
}

/* ---------- DB ---------- */

function copyFile(from: string, to: string): void {
  // SQLite 파일을 이 프로세스에서 따로 열었다 닫으면 잠금이 풀린다 → 따로 띄운 cp 로(같은 디스크면 복제라 순식간)
  let r = spawnSync('/bin/cp', ['-c', from, to], { encoding: 'utf8' });
  if (r.status !== 0) r = spawnSync('/bin/cp', [from, to], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`cp: ${(r.stderr ?? '').trim() || r.error?.message}`);
}

/** 쓰기를 잠깐 막고 DB 를 통째로 복제해 파일 하나로 만든다(어느 순간의 DB 그대로) */
export function cloneDb(db: DB, path: string, dest: string): void {
  mkdirSync(dirname(dest), { recursive: true });
  for (const s of ['', '-wal', '-shm']) rmSync(`${dest}${s}`, { force: true });
  try { db.pragma('wal_checkpoint(PASSIVE)'); } catch { /* 다른 읽기가 있어도 아래 복제는 맞다 */ }
  db.exec('BEGIN IMMEDIATE');
  try {
    copyFile(path, dest);
    if (existsSync(`${path}-wal`)) copyFile(`${path}-wal`, `${dest}-wal`);
  } finally { db.exec('ROLLBACK'); }
  const c = new Database(dest);
  try { c.pragma('wal_checkpoint(TRUNCATE)'); c.pragma('journal_mode = DELETE'); c.prepare('SELECT count(*) FROM sqlite_master').get(); } finally { c.close(); }
}

const tableOf = (db: DB): Map<number, string> => {
  try { return new Map((db.prepare('SELECT id, name FROM _migrations').all() as { id: number; name: string }[]).map((r) => [r.id, r.name])); } catch { return new Map(); }
};
/** 이 DB 에 적용된 구조 변경(번호 → 이름) */
export function appliedMigrations(path: string): Map<number, string> {
  const db = new Database(path, { readonly: true });
  try { return tableOf(db); } finally { db.close(); }
}

export interface DbChanged { op: string | null; backup: string; at: string; added: string[] }
const PRE = 'pre-restart-';

/**
 * 서버 시작 때(DB 를 열기 전): 새 코드가 DB 구조를 바꾸려 하면 먼저 복제해 둔다.
 * 재시작이 실패해 되돌릴 때 감시자가 이 백업으로 DB 도 되돌린다. 백업을 못 만들면 던진다 → 구조를 바꾸지 않고 꺼져 되돌리기로 간다.
 */
export function backupBeforeMigrate(cfg: { home: string; dbPath: string }, op: Op | null, wanted: { id: number; name: string }[] = MIGRATIONS): DbChanged | null {
  if (!existsSync(cfg.dbPath)) return null;
  const db = new Database(cfg.dbPath);
  let r: DbChanged;
  try {
    db.pragma('busy_timeout = 5000');
    const done = tableOf(db);
    const added = wanted.filter((m) => !done.has(m.id)).map((m) => m.name);
    if (!done.size || !added.length) return null;
    const at = new Date().toISOString();
    const backup = join(cfg.home, 'backups', `${PRE}${at.replace(/[:.]/g, '-')}.db`);
    cloneDb(db, cfg.dbPath, backup);
    r = { op: op?.id ?? null, backup, at, added };
  } finally { db.close(); }
  writeAtomic(join(restartDir(cfg.home), 'db-changed.json'), JSON.stringify(r, null, 2));
  // 최근 3개만 둔다
  const dir = join(cfg.home, 'backups');
  const mine = readdirSync(dir).filter((x) => x.startsWith(PRE) && x.endsWith('.db')).sort().reverse();
  for (const n of mine.slice(3)) rmSync(join(dir, n), { force: true });
  return r;
}
