import { todosOf } from '../todos.ts';
import { st } from '../i18n.ts';
import { cpus } from 'node:os';
import { bus, type ResourceSnapshot } from '../bus.ts';
import { logger } from '../log.ts';
import { duty } from '../stall.ts';
import type { Store, TeamRow } from '../store.ts';
import type { Orchestrator } from '../teams/orchestrator.ts';
import { nowIso, runShell, truncate } from '../util.ts';
import { decide, slotsFor, ZoneTracker, type PolicyTeam } from './policy.ts';
import { CpuMeter, descendants, listProcs, load1, memPercent, signalTree, sumUsage, type Proc } from './resources.ts';
import type { HeavySlots } from './slots.ts';
import type { Notifier } from '../notify/index.ts';
import { flushFallbacks, leadNotify } from '../notify/route.ts';
import { expireSupers } from '../teams/superPerm.ts';
import { wipCount } from '../projects/git.ts';
import type { OpHours } from '../opHours.ts';
import type { TeamWaits } from '../teams/waits.ts';
import type { Zone } from '../../shared/types.ts';

const log = logger('engine');
/** 작업 중 변경을 재는 간격 */
export const WIP_EVERY_MS = 60_000;

export interface Sampler { cpu(): number; mem(): Promise<number>; procs(): Promise<Proc[]> }
export const realSampler = (): Sampler => { const m = new CpuMeter(); return { cpu: () => m.sample(), mem: memPercent, procs: listProcs }; };

/** 총괄 엔진: LLM 없이 규칙으로 리소스를 지킨다. */
export class Engine {
  private zones = new ZoneTracker();
  private lastPauseAt = 0;
  private lastHoldNote = 0;
  private lastResumeAt = 0;
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private stalled = new Set<string>();
  private checking = new Set<string>();
  private lastSamplePersist = 0;
  private lastPrune = 0;
  private lastWip = 0;
  private wipBusy = false;
  /** 팀별 CPU·메모리(마지막 틱) — 전체 보기의 조직별 합계 */
  teamUsage: Record<string, { cpu: number; rss: number }> = {};
  last: ResourceSnapshot = { cpu: 0, mem: 0, zone: 'green', heavyRunning: 0, heavyWaiting: 0, takenAt: nowIso() };

  constructor(private deps: { store: Store; orch: Orchestrator; slots: HeavySlots; sampler: Sampler; intervalMs?: number; notifier?: Notifier; hours?: OpHours; waits?: TeamWaits }) {
    deps.slots.onChange = () => { const s = deps.slots.stats; this.last = { ...this.last, heavyRunning: s.running, heavyWaiting: s.waiting }; bus.emitEvent({ type: 'resource', sample: this.last }); };
  }

  /** 틱이 끝날 때마다(할 일 자동 보내기) */
  afterTick: ((zone: string, now: number) => void) | null = null;

  start(): void {
    if (this.timer) return;
    const every = this.deps.intervalMs ?? 5000;
    this.timer = setInterval(() => void this.tick(), every);
    void this.tick();
  }
  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = null; }

  async tick(now = Date.now()): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try { await this.tickInner(now); duty('엔진: 할 일 자동 보내기', () => this.afterTick?.(this.last.zone, now)); } catch (e) { log.error('엔진 틱 실패', e); } finally { this.ticking = false; }
  }

  private async tickInner(now: number): Promise<void> {
    const { store, orch, slots, sampler } = this.deps;
    const s = store.getSettings().engine;
    const cpu = sampler.cpu();
    const [mem, procs] = await Promise.all([sampler.mem(), sampler.procs()]);
    const z = this.zones.update(cpu, mem, s, now);
    slots.setCapacity(slotsFor(z.zone, s));

    // 조직 운영 시간을 먼저 맞춘다(시간 밖 조직의 팀을 아래에서 시작·재개하지 않게)
    await this.deps.hours?.tick(now, procs);
    // 선행 조건이 풀린 팀을 대기열로(아래 정책이 자리에 맞춰 시작)
    this.deps.waits?.tick(now);
    // 끝나거나 없어진 팀에 남은 할 일을 되돌린다
    todosOf(store).sweep();
    todosOf(store).marks();
    orch.flushReplies();
    // 다시 로그인된 계정을 기다리던 팀을 푼다
    orch.releaseLogins(z.zone);
    const teams = store.listTeams("state IN ('queued','running','paused','waiting_human','idle','down','reviving')");
    const perTeam: Record<string, { cpu: number; rss: number }> = {};
    const orgs = new Map(store.listOrgs(true).map((o) => [o.id, o]));
    const policyTeams: PolicyTeam[] = duty('엔진: 팀별 부하 계산', () => teams.map((t) => {
      const o = orgs.get(t.org_id ?? '');
      const u = sumUsage(descendants(procs, orch.rootPids(t.id)));
      perTeam[t.id] = { cpu: Math.round(u.cpu), rss: Math.round(u.rss) };
      return {
        id: t.id, state: t.state, standing: t.lifetime === 'standing', priority: t.priority, pinned: !!t.pinned || orch.inGrace(t.id, now), pauseKind: t.pause_kind,
        pausePending: orch.isPausePending(t.id) && orch.isRunning(t.id), cpu: u.cpu, rss: u.rss, createdAt: Date.parse(t.created_at),
        org: t.org_id ?? undefined, weight: o?.weight ?? 100, urgentFirst: o?.urgent_first ?? true, guarantee: o?.guarantee ?? true,
      };
    }));

    const actions = decide({ s, zone: z.zone, redFor: z.redFor, greenFor: z.greenFor, mem, cpu, now, lastPauseAt: this.lastPauseAt, lastResumeAt: this.lastResumeAt, teams: policyTeams,
      // 도는 팀의 프로세스를 잴 수 있을 때만 외부 부하를 판단한다
      cores: (() => { const run = teams.filter((t) => t.state === 'running' && t.lifetime === 'task'); return !run.length || run.some((t) => orch.rootPids(t.id).length) ? cpus().length : undefined; })() });
    for (const a of actions) {
      if (a.type === 'hold') {
        if (now - this.lastHoldNote >= 600_000) {
          this.lastHoldNote = now;
          log.info('CPU 높음 · 팀 유지(턴 끊지 않음)', a.reason);
          for (const t of teams.filter((x) => x.state === 'running' && x.lifetime === 'task')) store.addDecision(t.id, 'engine', 'hold', a.reason);
        }
        continue;
      }
      const team = store.getTeam(a.teamId);
      if (!team) continue;
      if (a.type === 'start') { log.info(`시작 ${team.name}`, a.reason); store.addDecision(team.id, 'engine', 'start', a.reason); void orch.start(team.id); }
      else if (a.type === 'pause') { this.lastPauseAt = now; await orch.pause(team.id, 'engine-soft', a.reason); }
      else if (a.type === 'resume') {
        this.lastResumeAt = now;
        if (orch.isHardPaused(team.id)) { signalTree(descendants(procs, orch.rootPids(team.id)), 'SIGCONT'); orch.markHardPaused(team.id, false, st('강한 멈춤 해제')); }
        await orch.resume(team.id, 'engine', a.reason);
      } else if (a.type === 'hardPause' && !orch.isHardPaused(team.id)) {
        const n = signalTree(descendants(procs, orch.rootPids(team.id)), 'SIGSTOP');
        orch.markHardPaused(team.id, true, st('{reason} · 프로세스 {n}개 정지', { reason: a.reason, n }));
      }
    }
    // 강한 멈춤 상태인데 멈춤 요청이 풀린 팀(사용자 재개 등)은 깨운다
    for (const t of teams) if (orch.isHardPaused(t.id) && !orch.isPausePending(t.id)) { signalTree(descendants(procs, orch.rootPids(t.id)), 'SIGCONT'); orch.markHardPaused(t.id, false, st('재개')); }

    // 멈추면 어디였는지 기록에 남게 이름을 붙인다(stall.ts)
    duty('엔진: 멈춘 팀·점검', () => {
      this.refreshWip(teams, now);
      this.watchStalls(teams, s.stallMin, now);
      this.heartbeat(teams, s.beatSec, now);
      this.retryDown(teams, now);
      this.runChecks(teams, now);
    });
    duty('엔진: 안 본 답 다시 알림', () => this.remindUnread(now));
    duty('엔진: 밀린 알림·승인 시간', () => { flushFallbacks(this.deps.store, this.deps.notifier, now); this.deps.orch.permitTimeouts(now); });
    // 슈퍼 권한 만료·임박: 조용히 꺼져 팀이 멈추지 않게 사람에게도 알린다(총괄 사건은 superPerm 이 남김)
    for (const x of expireSupers(this.deps.store, now)) {
      if (!this.deps.notifier) continue;
      const permits = !!this.deps.store.getOrg(x.orgId)?.po_permits;
      if (x.kind === 'tampered') { leadNotify(this.deps.store, this.deps.notifier, x.orgId, { title: st('슈퍼 권한을 껐습니다'), body: st('화면을 거치지 않고 저장값이 바뀌어 있어 껐습니다. 필요하면 다시 켜세요.'), level: 'crit', url: `/?org=${x.orgId}#super-${x.orgId}`, tag: `super-${x.orgId}` }); continue; }
      leadNotify(this.deps.store, this.deps.notifier, x.orgId, x.kind === 'expired'
        ? { title: st('슈퍼 권한이 만료되어 꺼졌습니다'), body: permits ? st('팀 권한 요청은 이제 총괄이 판단하고, 돈·위험한 일은 사람에게 갑니다. 계속하려면 이 알림을 눌러 다시 켜세요.') : st('「총괄이 권한 요청 판단」도 함께 꺼져, 팀 권한 요청이 사람에게 갑니다. 계속하려면 이 알림을 눌러 다시 켜세요.'), level: 'warn', url: `/?org=${x.orgId}#super-${x.orgId}`, tag: `super-${x.orgId}` }
        : { title: st('슈퍼 권한이 곧 만료됩니다'), body: st('{time} 에 꺼집니다. 이 알림을 누르면 기한을 늘릴 수 있습니다.', { time: new Date(x.until).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' }) }), level: 'info', url: `/?org=${x.orgId}#super-${x.orgId}`, tag: `super-${x.orgId}` });
    }

    const ss = slots.stats;
    this.last = { cpu: Math.round(cpu), mem: Math.round(mem), zone: z.zone, heavyRunning: ss.running, heavyWaiting: ss.waiting, takenAt: nowIso() };
    this.teamUsage = perTeam;
    bus.emitEvent({ type: 'resource', sample: this.last });
    if (now - this.lastSamplePersist >= 60_000) {
      this.lastSamplePersist = now;
      store.addSample({ cpu, mem, load: load1(), zone: z.zone, perTeam });
      store.pruneSamples();
    }
    if (now - this.lastPrune >= 3_600_000) {
      this.lastPrune = now;
      // 틱을 기다리게 하지 않는다(기록이 많으면 오래 걸린다)
      void store.prune().then((r) => { if (r.events + r.runs + r.poEvents) log.info('오래된 기록 정리', r); }).catch((e) => log.warn('오래된 기록 정리 실패', e));
    }
    if (actions.length) bus.changed('engine');
  }

  get zone(): Zone { return this.last.zone; }

  /**
   * 작업 중 변경(커밋 안 한 변경 수)을 1분마다 잰다 — 「바뀐 파일」은 턴이 끝날 때만 모여서, 긴 턴(팀원에게 넘긴 동안) 내내 0으로 보였다.
   * 일하는·멈춘·사람 기다리는 팀만 · 한 번에 하나씩(가벼운 git status) · 끝난 팀은 지운다.
   */
  private refreshWip(teams: TeamRow[], now: number): void {
    if (this.wipBusy || now - this.lastWip < WIP_EVERY_MS) return;
    this.lastWip = now;
    this.wipBusy = true;
    const live = teams.filter((t) => t.worktree_path && ['running', 'paused', 'waiting_human'].includes(t.state));
    void (async () => {
      for (const t of live) {
        const n = await wipCount(t.worktree_path!).catch(() => null);
        this.deps.store.setWip(t.id, n);
      }
      this.deps.store.keepWip(new Set(live.map((t) => t.id)));
    })().finally(() => { this.wipBusy = false; });
  }

  /** 팀이 running 이 된 시각(이 엔진이 처음 본 때) — 사람 답·종료 확인 대기·멈춤 시간은 정체로 세지 않는다 */
  private runningSince = new Map<string, number>();
  private watchStalls(teams: ReturnType<Store['listTeams']>, stallMin: number, now: number): void {
    for (const t of teams) {
      if (t.state !== 'running' || t.lifetime === 'standing') { this.stalled.delete(t.id); this.runningSince.delete(t.id); continue; }
      if (!this.runningSince.has(t.id)) this.runningSince.set(t.id, now);
      const m = stallMinutes({ lastActivity: t.last_activity_at ?? t.started_at ?? t.created_at, runningSince: this.runningSince.get(t.id)!, now });
      if (m > stallMin) {
        if (!this.stalled.has(t.id)) {
          this.stalled.add(t.id);
          this.deps.store.addPoEvent('stall', t.id, { minutes: m });
          this.deps.store.addDecision(t.id, 'engine', 'stall', st('{min}분 동안 진행 없음', { min: m }));
        }
      } else this.stalled.delete(t.id);
    }
  }

  /** 장애(down)로 멈춘 직속 팀 자동 복구 시도 간격: 2·5·15분, 이후 30분마다 계속. 직속 팀은 사람이 끝낼 때까지 유지된다. */
  private downRetry = new Map<string, { attempts: number; next: number }>();
  static readonly DOWN_BACKOFF_MS = [120_000, 300_000, 900_000, 1_800_000];

  private retryDown(teams: ReturnType<Store['listTeams']>, now: number): void {
    const { orch } = this.deps;
    const down = new Set<string>();
    for (const t of teams) {
      if (t.lifetime !== 'standing' || t.state !== 'down' || orch.hours?.closed(t.id)) continue;
      down.add(t.id);
      const r = this.downRetry.get(t.id) ?? { attempts: 0, next: now + Engine.DOWN_BACKOFF_MS[0]! };
      if (!this.downRetry.has(t.id)) { this.downRetry.set(t.id, r); continue; }
      if (now < r.next || this.deps.orch.isRunning(t.id)) continue;
      r.attempts++;
      r.next = now + Engine.DOWN_BACKOFF_MS[Math.min(r.attempts, Engine.DOWN_BACKOFF_MS.length - 1)]!;
      this.deps.store.addDecision(t.id, 'engine', 'revive', st('장애 상태 자동 복구 시도 {n}회째', { n: r.attempts }));
      this.deps.orch.wake(t.id, '장애로 멈췄다가 자동으로 다시 시작되었다. 하던 일이 있으면 이어서 진행하고, 없으면 짧게 대기 상태라고 답해라.');
    }
    for (const id of [...this.downRetry.keys()]) if (!down.has(id)) this.downRetry.delete(id);
  }

  /** 안 본 답변이 남아 있으면 remindUnreadMin 마다 다시 알린다(처음 알림 뒤 그 간격이 지나야 첫 재알림). */
  private remindUnread(now: number): void {
    const min = this.deps.store.getSettings().remindUnreadMin;
    if (!min) return;
    const last = this.deps.store.getKv<number>('remind:last', 0);
    if (now - last < min * 60_000) return;
    const due = this.deps.store.unreadDigest().items.filter((i) => now - Date.parse(i.oldest) >= min * 60_000);
    if (!due.length) return;
    this.deps.store.setKv('remind:last', now);
    const total = due.reduce((a, i) => a + i.count, 0);
    const first = due[0]!;
    void this.deps.notifier?.send({
      title: st('읽지 않은 답변 {n}건', { n: total }),
      body: due.slice(0, 5).map((i) => st('· {name} {n}건', { name: i.name, n: i.count })).join('\n') + (due.length > 5 ? `\n· ${st('외 {n}곳', { n: due.length - 5 })}` : ''),
      level: 'warn', tag: 'unread-remind', url: first.kind === 'po' ? (first.id ? `/?org=${first.id}#po` : '/#po') : `/#team-${first.id}`,
    });
  }

  private heartbeat(teams: ReturnType<Store['listTeams']>, beatSec: number, now: number): void {
    for (const t of teams) {
      if (t.lifetime !== 'standing' || t.state === 'down') continue;
      const last = t.last_heartbeat_at ? Date.parse(t.last_heartbeat_at) : 0;
      // 대기 중 직속 팀은 서버가 살아 있으면 살아 있다. 실행 중이면 최근 활동이 있어야 한다.
      const alive = t.state !== 'running' || this.deps.orch.isRunning(t.id);
      if (alive && now - last >= beatSec * 1000) this.deps.store.db.prepare('UPDATE teams SET last_heartbeat_at = ? WHERE id = ?').run(nowIso(), t.id);
      if (!alive) {
        this.deps.store.addDecision(t.id, 'engine', 'heartbeat', st('실행 중인데 루프가 없음 → 다시 깨움'));
        this.deps.orch.wake(t.id, '연결이 끊겼다가 다시 이어졌다. 하던 일이 있으면 이어서 진행해라.');
      }
    }
  }

  private runChecks(teams: ReturnType<Store['listTeams']>, now: number): void {
    for (const t of teams) {
      if (t.lifetime !== 'standing' || !t.check_command || !t.check_interval_sec || this.checking.has(t.id)) continue;
      if (this.deps.orch.hours?.closed(t.id)) continue; // 운영 시간 밖 점검은 시작 때 바로 한 번
      const last = t.last_check_at ? Date.parse(t.last_check_at) : 0;
      if (now - last < t.check_interval_sec * 1000) continue;
      this.checking.add(t.id);
      const cwd = t.worktree_path ?? this.deps.store.getProject(t.project_id)?.path ?? undefined;
      void runShell(t.check_command, { cwd, timeoutMs: 60_000 }).then((r) => {
        const ok = r.code === 0;
        this.deps.store.updateTeam(t.id, { last_check_at: nowIso(), last_check_ok: ok ? 1 : 0 });
        const out = truncate((r.stdout + '\n' + r.stderr).trim(), 3000);
        if (!ok) {
          this.deps.store.addMessage({ team_id: t.id, from_label: 'PO 엔진', kind: 'engine', body: `${st('점검 이상(종료 코드 {code})', { code: String(r.code) })}\n${out}` });
          this.deps.store.addDecision(t.id, 'engine', 'check', st('점검 실패(코드 {code}) → 팀 깨움', { code: String(r.code) }));
          // 같은 이상으로 계속 깨우지 않도록 직전 결과가 실패면 알림만
          if (t.last_check_ok !== 0) this.deps.orch.wake(t.id, `[점검 이상] 명령: ${t.check_command}\n종료 코드: ${r.code}\n출력:\n${out}\n\n원인을 확인하고 보고해라. 고쳐야 하면 무엇을 할지 ask_human 으로 물어라.`);
        } else if (t.last_check_ok === 0) {
          this.deps.store.addMessage({ team_id: t.id, from_label: 'PO 엔진', kind: 'engine', body: st('점검 정상으로 돌아옴') });
        }
      }).finally(() => this.checking.delete(t.id));
    }
  }
}

/**
 * 정체 시간(분): 마지막 활동(도구 호출·답·커밋 등)과 「running 이 된 시각」 중 늦은 것부터.
 * 예전엔 마지막 활동만 봐서, 사람 답·종료 확인을 몇 시간 기다리다 막 다시 시작한 팀도 바로 「267분 정체」로 잡혔다.
 */
export function stallMinutes(i: { lastActivity: string; runningSince: number; now: number }): number {
  const last = Math.max(Date.parse(i.lastActivity) || 0, i.runningSince);
  return Math.round((i.now - last) / 60_000);
}
