/**
 * AI 세션이 뒤에서 돌리는 작업(run_in_background) — 화면에 보이고 하나씩 끌 수 있게.
 * 실행기(runner)가 세션마다 등록하고, 작업이 모두 끝나거나 세션이 끝나면 지운다. 실행기를 import 하지 않는다(순환 방지).
 * 서버가 갑자기 죽으면 Claude Code 가 작업이 끝날 때까지 남아 돈다(실측) → pid·시작 시각을 DB 에 적어 두고 다음 시작 때 정리·안내한다.
 */
import { redactSecrets } from '../../shared/stepTitle.ts';
import type { BgTaskView } from '../../shared/types.ts';
import { bus } from '../bus.ts';
import { logger } from '../log.ts';
import { descendants, listProcs, type Proc } from '../po/resources.ts';
import type { Store } from '../store.ts';
import { sleep, truncate } from '../util.ts';

const log = logger('background');
/** 이만큼 돌면 한 번 알린다(끄지는 않는다) */
export const BG_LONG_MS = 30 * 60_000;

export interface BgTask { id: string; description: string; command: string | null; since: string }
export interface BgSession { agentId: string; teamId: string | null; pid: () => number | null; tasks: () => BgTask[]; stop: (id: string) => Promise<boolean> }

const SESSIONS = new Map<string, BgSession>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();
/** 오래 도는 작업을 알리는 쪽(index 가 채운다) */
export const bgHooks: { long: ((s: BgSession, t: BgTaskView) => void) | null; longMs: number } = { long: null, longMs: BG_LONG_MS };

const view = (t: BgTask): BgTaskView => ({ id: t.id, description: truncate(redactSecrets(t.description), 160), command: t.command ? truncate(redactSecrets(t.command), 500) : null, since: t.since });
export const bgTasks = (agentId: string | null | undefined): BgTaskView[] => (agentId ? SESSIONS.get(agentId)?.tasks().map(view) ?? [] : []);
export const bgPid = (agentId: string | null | undefined): number | null => (agentId ? SESSIONS.get(agentId)?.pid() ?? null : null);
/** 그 세션이 띄운 그 작업만 끈다(자식 프로세스까지). 없으면 false */
export async function stopBgTask(agentId: string | null | undefined, id: string): Promise<boolean> {
  const s = agentId ? SESSIONS.get(agentId) : undefined;
  return s && s.tasks().some((t) => t.id === id) ? s.stop(id) : false;
}

/** 서버 종료: 뒤에서 도는 작업을 모두 끈다(못 끈 것은 다음 시작 때 sweepBackground 가 정리) */
export async function stopAllBg(): Promise<number> {
  const all = [...SESSIONS.values()].flatMap((s) => s.tasks().map((t) => () => s.stop(t.id)));
  await Promise.all(all.map((f) => f().catch(() => false)));
  return all.length;
}
/** 지금 뒤에서 도는 작업 전부(재시작하면 꺼지는 것 보여 주기) */
export const bgAll = (): { teamId: string | null; task: BgTask }[] => [...SESSIONS.values()].flatMap((s) => s.tasks().map((task) => ({ teamId: s.teamId, task })));
export const bgCount = (): number => [...SESSIONS.values()].reduce((n, s) => n + s.tasks().length, 0);

const kvKey = (agentId: string) => `bg:${agentId}`;
interface Saved { team: string | null; pid: number | null; start: string | null; tasks: BgTaskView[] }

/** 작업 목록이 바뀔 때마다 부른다(null = 세션 끝) */
export function syncBg(store: Store, agentId: string, s: BgSession | null): void {
  const tasks = s?.tasks() ?? [];
  if (s && tasks.length) SESSIONS.set(agentId, s); else SESSIONS.delete(agentId);
  const live = new Set(tasks.map((t) => `${agentId}:${t.id}`));
  for (const [k, tm] of timers) if (k.startsWith(`${agentId}:`) && !live.has(k)) { clearTimeout(tm); timers.delete(k); }
  for (const t of tasks) {
    const k = `${agentId}:${t.id}`;
    if (timers.has(k)) continue;
    const tm = setTimeout(() => { const cur = SESSIONS.get(agentId); const x = cur?.tasks().find((y) => y.id === t.id); if (cur && x) try { bgHooks.long?.(cur, view(x)); } catch (e) { log.warn('오래 도는 작업 알림 실패', e); } }, bgHooks.longMs);
    tm.unref?.();
    timers.set(k, tm);
  }
  if (tasks.length) {
    const prev = store.getKv<Saved | null>(kvKey(agentId), null);
    const pid = s!.pid();
    store.setKv(kvKey(agentId), { team: s!.teamId, pid, start: prev?.pid === pid ? prev?.start ?? null : null, tasks: tasks.map(view) } satisfies Saved);
    if (pid && !(prev?.pid === pid && prev.start)) void listProcs().then((ps) => { const p = ps.find((x) => x.pid === pid); const cur = store.getKv<Saved | null>(kvKey(agentId), null); if (p?.start && cur?.pid === pid) store.setKv(kvKey(agentId), { ...cur, start: p.start }); }).catch(() => undefined);
  } else if (store.getKv(kvKey(agentId), null)) store.setKv(kvKey(agentId), null);
  bus.changed(s?.teamId ? 'team' : 'po');
  if (!s) bus.changed('team');
}

const same = (a: Proc, b: Proc) => a.pid === b.pid && a.start === b.start;
/** 아직 그 프로세스일 때만 끈다(pid 재사용 대비 시작 시각까지 확인) */
export async function killProcs(ps: Proc[]): Promise<void> {
  if (!ps.length) return;
  for (const p of ps) try { process.kill(p.pid, 'SIGTERM'); } catch { /* 이미 끝남 */ }
  // 대부분 곧 끝난다 — 남은 것만 최대 1.5초 기다렸다 강제로 끈다
  const alive = () => ps.some((p) => { try { process.kill(p.pid, 0); return true; } catch { return false; } });
  for (let i = 0; i < 30 && alive(); i++) await sleep(50);
  if (!alive()) return;
  const now = await listProcs();
  for (const p of ps) if (now.some((x) => same(x, p))) try { process.kill(p.pid, 'SIGKILL'); } catch { /* 이미 끝남 */ }
}

/**
 * 세션(root)의 작업을 stop 으로 끄고, 그 작업의 셸이 사라졌는데 남은 자식 프로세스까지 정리한다.
 * 다른 작업·다른 세션은 건드리지 않는다: 끄기 전에 이 세션의 자손이었고 부모 셸이 이번에 사라진 것만. others 가 바뀌면(그 사이 다른 작업이 스스로 끝남) 자식 정리는 건너뛴다.
 */
export async function stopWithChildren(root: number | null, stop: () => Promise<void>, gone: () => boolean, othersKept: () => boolean): Promise<void> {
  const before = root ? descendants(await listProcs(), [root]) : [];
  await stop();
  for (let i = 0; i < 20 && !gone(); i++) await sleep(100);
  if (!root || !before.length) return;
  const after = await listProcs();
  if (!othersKept() || !after.length) return;
  const shells = before.filter((p) => p.ppid === root && !after.some((x) => same(x, p)));
  const left = descendants(before, shells.map((p) => p.pid)).filter((p) => p.start && after.some((x) => same(x, p)));
  if (left.length) { log.info(`끈 작업의 남은 자식 프로세스 정리: ${left.map((p) => p.pid).join(', ')}`); await killProcs(left); }
}

/** 서버 시작 때: 지난 서버가 남긴 기록 → 아직 살아 있는 그 세션 프로세스를 정리하고, 꺼진 작업을 돌려준다(안내용) */
export async function sweepBackground(store: Store): Promise<{ agentId: string; teamId: string | null; tasks: BgTaskView[] }[]> {
  const rows = store.db.prepare("SELECT key FROM settings WHERE key LIKE 'bg:%' AND value != 'null'").all() as { key: string }[];
  const out: { agentId: string; teamId: string | null; tasks: BgTaskView[] }[] = [];
  const procs = rows.length ? await listProcs() : [];
  for (const { key } of rows) {
    const agentId = key.slice(3);
    if (SESSIONS.has(agentId)) continue;
    const s = store.getKv<Saved | null>(key, null);
    if (!s) continue;
    store.setKv(key, null);
    if (s.pid && s.start && procs.some((p) => p.pid === s.pid && p.start === s.start)) await killProcs(descendants(procs, [s.pid]));
    if (s.tasks.length) out.push({ agentId, teamId: s.team, tasks: s.tasks });
  }
  return out;
}
