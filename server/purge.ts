/**
 * 채팅 메시지 「완전 삭제」 — 나중에 총괄·팀에게 물어봐도 모르게, DB·검색 어디에도 남지 않게.
 *   1) 대화 표: po_chat(총괄 대화) · messages(팀 채널) 행 삭제
 *   2) 검색: 전문 검색(FTS)·벡터·색인 지도 삭제(unindex) → FTS optimize · secure_delete · WAL 체크포인트(지운 바이트가 파일에 남지 않게)
 *   3) 파생 기록: 사건(po_events)·결정(po_decisions)·요약(work_summaries)·다른 메시지의 인용/복사본에서 원문을 「(삭제된 메시지)」로
 *   4) 첨부: 그 메시지에만 쓰인 이미지 파일 삭제
 *   5) AI 세션 기억: 그 대화를 담은 총괄·팀(PM·독립 세션 팀원)의 세션을 비우고(session_id) 세션 파일(jsonl)을 지운다.
 *      다음 턴은 삭제분이 빠진 기록으로 새 세션을 시작한다. 지금 일하는 중이면 그 턴이 끝난 뒤(엔진 주기) 적용.
 *      (jsonl 가운데만 잘라 내면 대화 사슬 parentUuid 가 끊겨 재개가 깨질 수 있어 세션을 통째로 비운다)
 *   6) 감사: 「누가·언제·몇 건」만(내용 없음)
 * 남을 수밖에 없는 곳(화면에 안내): 기존 백업 파일, 이미 보낸 슬랙·푸시 알림, 다른 조직에 이미 전달된 회신, git 커밋에 들어간 내용.
 */
import { UPLOAD_URL_RE } from './uploads.ts';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { bus } from './bus.ts';
import type { AppConfig } from './config.ts';
import { logger } from './log.ts';
import type { Store } from './store.ts';
import { todosOf } from './todos.ts';
import { duty } from './stall.ts';
import { nowIso } from './util.ts';

const log = logger('purge');
export const DELETED = '(삭제된 메시지)';

export interface PurgeItem { src: 'po' | 'team'; id: number }
export interface PurgeResult { deleted: number; files: number; sessions: { agent_id: string; applied: boolean }[]; scrubbed: number; remains: string[] }

interface Row { id: number; body: string; org_id: string | null; team_id: string | null; created_at: string }

/** 「이 메시지부터 아래 전부」 → 같은 대화(조직 총괄 대화 / 팀 채널)에서 그 id 이상 */
export function expandFrom(store: Store, from: PurgeItem): PurgeItem[] {
  if (from.src === 'po') {
    const r = store.db.prepare('SELECT org_id FROM po_chat WHERE id = ?').get(from.id) as { org_id: string | null } | undefined;
    if (!r) return [];
    return (store.db.prepare('SELECT id FROM po_chat WHERE id >= ? AND coalesce(org_id, \'\') = coalesce(?, \'\')').all(from.id, r.org_id) as { id: number }[]).map((x) => ({ src: 'po', id: x.id }));
  }
  const r = store.db.prepare('SELECT team_id FROM messages WHERE id = ?').get(from.id) as { team_id: string | null } | undefined;
  if (!r) return [];
  return (store.db.prepare('SELECT id FROM messages WHERE id >= ? AND team_id = ?').all(from.id, r.team_id) as { id: number }[]).map((x) => ({ src: 'team', id: x.id }));
}

const UPLOAD_RE = UPLOAD_URL_RE;

/** 원문 조각(지울 대상): 본문 전체 + 길면 첫 줄·앞 120자(요약·사건에 잘려 들어간 경우) */
function needles(body: string): string[] {
  const t = body.trim();
  const out = new Set<string>();
  if (t.length >= 8) out.add(t);
  const first = t.split('\n').find((l) => l.trim().length >= 12)?.trim();
  if (first) out.add(first.slice(0, 200));
  if (t.length > 120) out.add(t.slice(0, 120));
  return [...out].filter((s) => s.length >= 8);
}

/** 세션 파일(jsonl)을 찾을 Claude 설정 폴더들 */
export function claudeDirs(cfg: AppConfig): string[] {
  const dirs = [join(homedir(), '.claude')];
  const acc = join(cfg.home, 'accounts');
  try { for (const a of readdirSync(acc)) dirs.push(join(acc, a, 'claude')); } catch { /* 계정 폴더 없음 */ }
  return dirs.filter((d) => existsSync(d));
}

/** 세션 파일 지우기: <설정>/projects/<작업 폴더>/<session_id>.jsonl (+ 같은 이름 폴더) */
export function deleteSessionFiles(dirs: string[], sessionId: string): number {
  if (!/^[\w-]{8,}$/.test(sessionId)) return 0;
  let n = 0;
  for (const d of dirs) {
    const proj = join(d, 'projects');
    let subs: string[] = [];
    try { subs = readdirSync(proj); } catch { continue; }
    for (const s of subs) {
      for (const p of [join(proj, s, `${sessionId}.jsonl`), join(proj, s, sessionId)]) {
        if (existsSync(p)) { rmSync(p, { recursive: true, force: true }); n++; }
      }
    }
  }
  return n;
}

const ROTATE = 'purge:rotate';

/**
 * 에이전트 세션 비우기 — 일하는 중이 아니면 바로, 아니면 대기 목록에 넣고 엔진 주기에서(턴이 끝난 뒤).
 * busy(agentId) 는 그 에이전트(또는 그 팀·총괄)가 지금 턴을 도는지.
 */
export function rotateSession(store: Store, dirs: string[], agentId: string, busy: (agentId: string) => boolean): boolean {
  if (busy(agentId)) {
    const list = store.getKv<string[]>(ROTATE, []);
    if (!list.includes(agentId)) store.setKv(ROTATE, [...list, agentId]);
    return false;
  }
  const a = store.getAgent(agentId);
  if (a?.session_id) deleteSessionFiles(dirs, a.session_id);
  // 예전 세션 id 기록(계정 바꿈 등)도 지운다
  for (const sid of store.getKv<string[]>(`sessions:${agentId}`, [])) deleteSessionFiles(dirs, sid);
  store.updateAgent(agentId, { session_id: null });
  return true;
}
/** 대기 중인 세션 비우기(엔진 주기) */
export function flushRotations(store: Store, dirs: string[], busy: (agentId: string) => boolean): number {
  const list = store.getKv<string[]>(ROTATE, []);
  if (!list.length) return 0;
  const left = list.filter((id) => !rotateSession(store, dirs, id, busy));
  store.setKv(ROTATE, left);
  return list.length - left.length;
}

/** 완전 삭제 */
export function purgeMessages(store: Store, cfg: AppConfig, items: PurgeItem[], o: PurgeOpts): PurgeResult { return duty('대화 완전 삭제', () => purge(store, cfg, items, o)); }
interface PurgeOpts { by: string; dirs?: string[]; busy?: (agentId: string) => boolean }
function purge(store: Store, cfg: AppConfig, items: PurgeItem[], o: PurgeOpts): PurgeResult {
  const dirs = o.dirs ?? claudeDirs(cfg);
  const busy = o.busy ?? (() => false);
  const po = [...new Set(items.filter((i) => i.src === 'po').map((i) => i.id))];
  const tm = [...new Set(items.filter((i) => i.src === 'team').map((i) => i.id))];
  const poRows = po.length ? (store.db.prepare(`SELECT id, body, org_id, team_id, created_at FROM po_chat WHERE id IN (${po.map(() => '?').join(',')})`).all(...po) as Row[]) : [];
  const tmRows = tm.length ? (store.db.prepare(`SELECT id, body, org_id, team_id, created_at FROM messages WHERE id IN (${tm.map(() => '?').join(',')})`).all(...tm) as Row[]) : [];
  const all = [...poRows.map((r) => ({ ...r, src: 'po' as const })), ...tmRows.map((r) => ({ ...r, src: 'team' as const }))];
  const res: PurgeResult = { deleted: 0, files: 0, sessions: [], scrubbed: 0, remains: ['기존 백업 파일', '이미 보낸 슬랙·푸시 알림', '다른 조직에 이미 전달된 회신', 'git 커밋에 들어간 내용'] };
  if (!all.length) return res;
  const uploads = new Set<string>();
  const finds = all.flatMap((r) => needles(r.body));
  store.db.pragma('secure_delete = ON');
  try {
    store.db.transaction(() => {
      for (const r of all) {
        for (const m of r.body.matchAll(UPLOAD_RE)) uploads.add(m[1]!);
        if (r.src === 'po') { store.unindex('chat', String(r.id)); store.db.prepare('DELETE FROM po_chat WHERE id = ?').run(r.id); }
        else { store.unindex('message', String(r.id)); store.db.prepare('DELETE FROM messages WHERE id = ?').run(r.id); }
        res.deleted++;
      }
      // 인용: 지운 메시지를 인용한 다른 메시지 → 인용 내용만 「(삭제된 메시지)」로
      const refs = all.map((r) => `#${r.src === 'po' ? 'c' : 'm'}${r.id}`);
      const quoteFix = (body: string): string => body.replace(/^(> (?:인용|Quote)\((#[cm]\d+) · [^)]*\))\n((?:>.*(?:\n|$))*)/, (whole, head: string, ref: string) => (refs.includes(ref) ? `${head}\n> ${DELETED}\n` : whole));
      const scrub = (s: string): string => { let out = quoteFix(s); for (const n of finds) if (out.includes(n)) out = out.split(n).join(DELETED); return out; };
      const fix = (table: string, col: string, idCol = 'id') => {
        const like = finds.map(() => `${col} LIKE ?`).join(' OR ');
        const q = `SELECT ${idCol} id, ${col} v FROM ${table} WHERE ${like}${table === 'po_chat' || table === 'messages' ? ` OR ${col} LIKE '> 인용(#%' OR ${col} LIKE '> Quote(#%'` : ''}`;
        for (const x of store.db.prepare(q).all(...finds.map((n) => `%${n}%`)) as { id: number; v: string }[]) {
          const v2 = scrub(x.v);
          if (v2 !== x.v) {
            store.db.prepare(`UPDATE ${table} SET ${col} = ? WHERE ${idCol} = ?`).run(v2, x.id);
            res.scrubbed++;
            // 검색 색인도 새 글로
            const src = table === 'po_chat' ? 'chat' : table === 'messages' ? 'message' : table === 'work_summaries' ? 'summary' : null;
            if (src) {
              const tid = (store.db.prepare(`SELECT team_id FROM ${table} WHERE id = ?`).get(x.id) as { team_id: string | null } | undefined)?.team_id ?? null;
              store.unindex(src, String(x.id));
              store.index(src, String(x.id), v2, tid ? store.getTeam(tid) : null);
            }
          }
        }
      };
      if (finds.length) {
        fix('po_events', 'payload');
        fix('po_decisions', 'reason');
        fix('work_summaries', 'body');
        fix('messages', 'body');
        fix('po_chat', 'body');
        fix('agent_events', 'body');
        fix('checklist', 'text');
        for (const c of ['title', 'how', 'why', 'brief', 'result', 'area']) fix('todos', c);
        fix('todo_log', 'note');
        fix('todo_links', 'note');
      }
      // 할 일: 출처가 모두 지워진 항목은 제목·이유·결과도 비운다(글자를 바꿔 쓴 요약이라 치환으로는 못 지운다)
      res.scrubbed += todosOf(store).purge(poRows, tmRows);
      // 첨부: 다른 곳에서 안 쓰면 파일도 지운다
      for (const u of uploads) {
        const used = (store.db.prepare("SELECT (SELECT count(*) FROM po_chat WHERE body LIKE ?) + (SELECT count(*) FROM messages WHERE body LIKE ?) n").get(`%${u}%`, `%${u}%`) as { n: number }).n;
        if (!used) { const p = join(cfg.uploadsDir, u); if (existsSync(p)) { rmSync(p, { force: true }); rmSync(`${p}.txt`, { force: true }); res.files++; } }
      }
      // 감사: 누가·언제·몇 건(내용 없음)
      const audit = store.getKv<{ at: string; by: string; count: number; po: number; team: number }[]>('purge:log', []);
      audit.unshift({ at: nowIso(), by: o.by, count: res.deleted, po: poRows.length, team: tmRows.length });
      store.setKv('purge:log', audit.slice(0, 200));
    })();
    try { store.db.exec("INSERT INTO search_fts(search_fts) VALUES('optimize')"); } catch { /* 색인 없음 */ }
    try { store.db.pragma('wal_checkpoint(TRUNCATE)'); } catch { /* WAL 아님 */ }
  } finally {
    store.db.pragma('secure_delete = OFF');
  }
  // AI 세션 기억: 지운 대화가 들어 있는 총괄·팀 세션을 비운다
  const agents = new Set<string>();
  for (const r of poRows) { const a = store.poAgent(r.org_id ?? 'o-default'); if (a) agents.add(a.id); }
  for (const r of tmRows) if (r.team_id) for (const a of store.teamAgents(r.team_id)) if (a.role_key === 'pm' || a.run_mode === 'session') agents.add(a.id);
  for (const id of agents) res.sessions.push({ agent_id: id, applied: rotateSession(store, dirs, id, busy) });
  log.info(`완전 삭제 ${res.deleted}건 · 파생 ${res.scrubbed} · 파일 ${res.files} · 세션 ${res.sessions.length}`);
  bus.changed('chat');
  bus.changed('team');
  return res;
}
