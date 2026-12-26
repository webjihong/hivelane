/**
 * 조직 「운영 시간」 — 정한 시각에 팀을 켜고 끈다(기본 끔 · 설정 › 조직).
 * 엔진 틱(5초)마다 「지금 시각에 맞는 상태」로 맞춘다. 상태를 DB 에 두고 지금 상태와 비교해 바뀔 때만 사건을 내므로,
 * 맥 잠자기·서버 재시작으로 시작·끝을 놓쳐도 깨어난 뒤 한 번만 처리한다.
 *
 * - 시작: 운영 시간 때문에 멈춘 팀(pause_kind='hours')만 대기열로 → 자원 엔진이 자리에 맞춰 시작. 사람·총괄이 멈춘 팀은 그대로
 * - 끝나기 warnMin 분 전: 일하는 팀에 마감 알림 + 총괄 사건
 * - 끝: graceMin 분 기다린 뒤 멈춤 → 남은 백그라운드 프로세스 확인 → 총괄 사건
 * - 시간 밖: 팀을 깨우는 모든 길(지시·답·점검·복구·대기열)은 Orchestrator 의 문지기(closed)가 막고 DB 에 받아 둔다
 * 우선순위: 운영 시간 > 긴급·「멈추지 않음」 고정·자원 엔진. 벗어나는 길은 팀 예외와 사용자의 수동 켜기뿐이다.
 */
import { realpathSync } from 'node:fs';
import { sep } from 'node:path';
import { DEFAULT_OP_HOURS, effective, type LeftProc, type OpHoursCfg, type OpHoursView, type OpOverride } from '../shared/opHours.ts';
import { bus } from './bus.ts';
import { st } from './i18n.ts';
import { logger } from './log.ts';
import type { Notifier } from './notify/index.ts';
import { leadNotify } from './notify/route.ts';
import { descendants, listOwned, type OwnedProc, type Proc } from './po/resources.ts';
import { DEFAULT_ORG, type Store, type TeamRow } from './store.ts';
import type { HoursGate, Orchestrator } from './teams/orchestrator.ts';
import { truncate } from './util.ts';

const log = logger('hours');
const LIVE = "state IN ('queued','running','paused','waiting_human','idle','down','reviving')";
/** 멈춘 뒤 스스로 끝나는 프로세스를 남은 것으로 세지 않게 기다리는 시간 · 멈춤이 안 끝나도 이만큼 뒤엔 마감 */
export const SETTLE_MS = 15_000;
const STOP_MAX_MS = 90_000;
const KILL_AFTER_MS = 8_000;

interface State {
  open: boolean;
  /** 지금(또는 막 끝난) 구간의 끝 */
  endAt: number | null;
  /** 마감을 알린 끝 시각 · 알린 팀 */
  warnedFor: number | null;
  warned: string[];
  /** 유예가 끝나는 시각 · 멈춤을 시작한 시각 · 마감 처리 끝 */
  stopAt: number | null;
  stoppedAt: number | null;
  done: boolean;
  left: LeftProc[];
}
const FRESH: State = { open: true, endAt: null, warnedFor: null, warned: [], stopAt: null, stoppedAt: null, done: false, left: [] };

const cfgKey = (o: string) => `hours:${o}`;
const ovKey = (o: string) => `hoursov:${o}`;
const stKey = (o: string) => `hoursst:${o}`;
const exKey = (t: string) => `hoursex:${t}`;
const passKey = (t: string) => `hourspass:${t}`;
const procKey = (o: string) => `hoursproc:${o}`;
const orgOf = (t: TeamRow) => t.org_id ?? DEFAULT_ORG;
const clock = (ms: number | null) => (ms === null ? '-' : new Date(ms).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }));

export class OpHours implements HoursGate {
  /** 팀이 띄운 프로세스(팀 세션의 자손으로 직접 본 것) — 세션이 끝나 부모를 잃어도 그 팀 것임을 안다. 팀 → pid → 시작 시각 */
  private seen = new Map<string, Map<number, string>>();
  private seenSaved = 0;
  private now: () => number;

  constructor(private d: { store: Store; orch: Orchestrator; notifier?: Notifier; now?: () => number; owned?: () => Promise<OwnedProc[]>; kill?: (pid: number, sig: 'SIGTERM' | 'SIGKILL') => void; selfPid?: number; killAfterMs?: number }) {
    this.now = d.now ?? Date.now;
    d.orch.hours = this;
    for (const o of d.store.listOrgs(true)) for (const [t, m] of Object.entries(d.store.getKv<Record<string, Record<string, string>>>(procKey(o.id), {}))) this.seen.set(t, new Map(Object.entries(m).map(([p, s]) => [Number(p), s])));
  }

  /* ---------- 설정·조회 ---------- */

  cfg(org: string): OpHoursCfg { return { ...DEFAULT_OP_HOURS, ...this.d.store.getKv<Partial<OpHoursCfg>>(cfgKey(org), {}) }; }
  setCfg(org: string, patch: Partial<OpHoursCfg>): OpHoursCfg {
    const cur = this.cfg(org);
    const next = { ...cur, ...patch };
    // 시각이 바뀌면 예전 시각으로 정한 수동 켜기는 버린다
    if (next.start !== cur.start || next.end !== cur.end || next.days.join() !== cur.days.join()) this.d.store.setKv(ovKey(org), null);
    this.d.store.setKv(cfgKey(org), next);
    bus.changed('org');
    return next;
  }
  private override(org: string): OpOverride | null { return this.d.store.getKv<OpOverride | null>(ovKey(org), null); }
  /** 수동 켜기(이번만 = 다음 시작까지 · 몇 시까지) / 끄기(null). 잘못된 시각이면 이유를 던진다 */
  setOverride(org: string, o: { mode: 'once' } | { mode: 'until'; until: string } | null): void {
    const now = this.now();
    let v: OpOverride | null = null;
    if (o) {
      if (!this.cfg(org).on) throw new Error(st('운영 시간이 꺼져 있습니다'));
      if (o.mode === 'once' && !this.orgClosed(org)) throw new Error(st('이미 켜져 있습니다'));
      const until = o.mode === 'until' ? Date.parse(o.until) : effective(this.cfg(org), null, now).nextStart;
      if (!until || !(until > now)) throw new Error(st('지금보다 뒤의 시각을 고르세요'));
      v = { mode: o.mode, until: new Date(until).toISOString(), at: new Date(now).toISOString() };
    }
    this.d.store.setKv(ovKey(org), v);
    bus.changed('org');
  }
  exempt(teamId: string): boolean { return this.d.store.getKv<boolean>(exKey(teamId), false); }
  setExempt(teamId: string, on: boolean): void {
    this.d.store.setKv(exKey(teamId), on);
    this.d.store.addDecision(teamId, 'user', 'hours', on ? st('운영 시간 예외: 늘 켜 둠') : st('운영 시간 예외 해제'));
    bus.changed('team');
  }
  private passed(teamId: string): boolean { return this.d.store.getKv<boolean>(passKey(teamId), false); }
  grant(teamId: string): void {
    this.d.store.setKv(passKey(teamId), true);
    this.d.store.addDecision(teamId, 'user', 'hours', st('운영 시간 밖이지만 이 팀만 지금 켬(하던 일이 끝나면 다시 시간 밖)'));
  }
  /** 운영 시간을 벗어나 돌아도 되는 팀 */
  private free(teamId: string): boolean { return this.exempt(teamId) || this.passed(teamId); }

  closed(teamId: string): boolean {
    const t = this.d.store.getTeam(teamId);
    return !!t && this.orgClosed(orgOf(t)) && !this.free(teamId);
  }
  orgClosed(org: string): boolean {
    const c = this.cfg(org);
    return c.on && !effective(c, this.override(org), this.now()).open;
  }

  view(org: string): OpHoursView {
    const cfg = this.cfg(org);
    const now = this.now();
    const s = this.d.store.getKv<State | null>(stKey(org), null);
    const ov = this.override(org);
    const e = effective(cfg, ov, now);
    const iso = (v: number | null | undefined) => (v ? new Date(v).toISOString() : null);
    const phase = !cfg.on ? 'off' : e.open ? (e.endAt! - now <= cfg.warnMin * 60_000 ? 'warn' : 'open') : s && !s.open && s.done ? 'closed' : 'closing';
    return {
      cfg, tz: Intl.DateTimeFormat().resolvedOptions().timeZone, phase, endAt: cfg.on ? iso(e.endAt) : null, nextStart: cfg.on ? iso(e.nextStart) : null, nextEnd: cfg.on ? iso(e.nextEnd) : null,
      stopAt: phase === 'closing' && !s?.open ? iso(s?.stopAt) : null, override: cfg.on && ov && Date.parse(ov.until) > now ? ov : null, left: phase === 'closed' ? s?.left ?? [] : [],
    };
  }
  teamView(teamId: string): { closed: boolean; exempt: boolean; now: boolean; deferred: number } | null {
    const t = this.d.store.getTeam(teamId);
    if (!t || !this.cfg(orgOf(t)).on) return null;
    return { closed: this.closed(teamId), exempt: this.exempt(teamId), now: this.passed(teamId), deferred: this.d.orch.deferred(teamId) };
  }

  /** 총괄에게 매 턴 알려 줄 한 줄(시간 밖일 때만) */
  poLine(org: string): string | null {
    if (!this.orgClosed(org)) return null;
    return `[운영 시간 밖] 이 조직은 지금 운영 시간이 아니다(다음 시작 ${clock(effective(this.cfg(org), null, this.now()).nextStart)}). 사용자에게는 평소처럼 답한다. 팀에 보낸 지시·새 팀은 받아 두었다가 시작 때 처리된다. 사용자가 이번 대화에서 「지금 하라」고 했으면 resume_team 으로 그 팀만 지금 켤 수 있다.`;
  }

  /* ---------- 틱 ---------- */

  async tick(now = this.now(), procs: Proc[] = []): Promise<void> {
    for (const o of this.d.store.listOrgs()) {
      try { await this.tickOrg(o.id, now, procs); } catch (e) { log.error(`운영 시간 처리 실패 ${o.id}`, e); }
    }
    if (now - this.seenSaved >= 60_000) this.saveSeen(now);
  }

  private teams(org: string): TeamRow[] { return this.d.store.listTeams(LIVE, org); }
  private save(org: string, s: State | null): void { this.d.store.setKv(stKey(org), s); bus.changed('org'); }

  private async tickOrg(org: string, now: number, procs: Proc[]): Promise<void> {
    const { store, orch } = this.d;
    const cfg = this.cfg(org);
    const s = store.getKv<State | null>(stKey(org), null);
    if (!cfg.on) {
      // 끔: 운영 시간 때문에 멈춘 팀만 풀고(켜져 있던 흔적이 있을 때 · 다른 조직에서 옮겨 온 팀 포함) 그 밖에는 아무것도 하지 않는다
      await this.release(org);
      if (s) { this.save(org, null); store.setKv(ovKey(org), null); for (const t of this.teams(org)) if (this.passed(t.id)) store.setKv(passKey(t.id), false); }
      return;
    }
    this.watchProcs(org, procs);
    const e = effective(cfg, this.override(org), now);
    if (e.open) await this.openTick(org, cfg, s, e.startAt, e.endAt!, now);
    else await this.closedTick(org, cfg, s, now);
  }

  /** 운영 시간 때문에 멈춘 팀을 풀고 받아 둔 지시를 처리한다(여러 번 불러도 같음) */
  private async release(org: string): Promise<{ resumed: TeamRow[]; replayed: number }> {
    const { orch } = this.d;
    const resumed = this.teams(org).filter((t) => t.state === 'paused' && t.pause_kind === 'hours');
    for (const t of resumed) await orch.resume(t.id, 'engine', st('운영 시간 시작'));
    let replayed = 0;
    for (const t of this.teams(org)) replayed += orch.replayDeferred(t.id);
    return { resumed, replayed };
  }

  private async openTick(org: string, cfg: OpHoursCfg, prev: State | null, startAt: number | null, endAt: number, now: number): Promise<void> {
    const { store, orch } = this.d;
    const s: State = prev?.open ? { ...prev } : { ...FRESH, endAt };
    const starting = !!prev && !prev.open;
    if (starting) for (const t of this.teams(org)) if (this.passed(t.id)) store.setKv(passKey(t.id), false);
    // 상태를 먼저 적고 푼다: 도중에 서버가 꺼져도 시작 사건은 한 번만, 못 푼 팀은 다음 틱의 release 가 마저 푼다
    if (starting) {
      this.save(org, s);
      const held = this.teams(org).filter((t) => t.state === 'paused' && !['hours', 'deps', 'login', 'restart'].includes(t.pause_kind ?? ''));
      const { resumed, replayed } = await this.release(org);
      if (prev.done) {
        store.addPoEvent('hours_start', null, { end: clock(endAt), late: startAt ? Math.max(0, Math.round((now - startAt) / 60_000)) : 0, manual: !startAt, resumed: resumed.map((t) => `${t.name} (${t.id})`), held: held.map((t) => `${t.name} (${t.id})${t.paused_reason ? ` — ${truncate(t.paused_reason, 80)}` : ''}`), replayed }, org);
        store.addChat({ org_id: org, role: 'event', tone: 'info', body: st('운영 시간 시작 · {end}까지 · 다시 켠 팀 {n}', { end: clock(endAt), n: resumed.length }) });
        log.info(`운영 시간 시작 ${org} · 재개 ${resumed.length} · 받아 둔 지시 ${replayed}`);
      } else for (const t of this.teams(org)) if (orch.isRunning(t.id)) orch.notice(t.id, `운영 시간이 ${clock(endAt)} 까지 이어진다. 멈추지 말고 하던 일을 계속해라.`, st('운영 시간이 {end}까지 이어짐', { end: clock(endAt) }));
    } else await this.release(org);

    // 마감이 늦춰졌으면 이미 알린 팀에 알린다
    if (s.warnedFor !== null && s.warnedFor !== endAt) {
      if (endAt > s.warnedFor) for (const id of s.warned) if (orch.isRunning(id)) orch.notice(id, `마감이 ${clock(endAt)} 로 늦춰졌다. 하던 일을 계속해도 된다.`, st('마감이 {end}로 늦춰짐', { end: clock(endAt) }));
      s.warnedFor = null; s.warned = [];
    }
    s.endAt = endAt;
    if (cfg.warnMin > 0 && endAt - now <= cfg.warnMin * 60_000) {
      const min = Math.max(1, Math.round((endAt - now) / 60_000));
      const running = this.teams(org).filter((t) => orch.isRunning(t.id) && !this.exempt(t.id));
      for (const t of running.filter((x) => !s.warned.includes(x.id))) {
        orch.notice(t.id, `약 ${min}분 뒤(${clock(endAt)}) 이 조직의 운영 시간이 끝나 팀이 멈춘다. 새 단계를 시작하지 말고, 하던 것을 마무리해 커밋·push(허용된 경우)하고 지금까지 한 일과 남은 일을 보고해라. 네가 띄운 백그라운드 프로세스는 끝내라.`, st('운영 시간 마감 알림 · 약 {n}분 뒤 멈춤', { n: min }));
        s.warned.push(t.id);
      }
      if (s.warnedFor !== endAt) {
        s.warnedFor = endAt;
        store.addPoEvent('hours_soon', null, { end: clock(endAt), minutes: min, grace: cfg.graceMin, running: running.map((t) => `${t.name} (${t.id})`) }, org);
      }
    }
    if (JSON.stringify(s) !== JSON.stringify(prev)) this.save(org, s);
  }

  private async closedTick(org: string, cfg: OpHoursCfg, prev: State | null, now: number): Promise<void> {
    const { store, orch, notifier } = this.d;
    let s = prev;
    if (!s || s.open) {
      // 끝 시각(또는 시간 밖에 막 켬). 마감 알림을 못 받았으면(잠자기·방금 켬) 지금부터 유예를 준다
      const told = !!s && s.warnedFor !== null && s.warnedFor === s.endAt;
      const endAt = s?.endAt ?? now;
      s = { ...FRESH, open: false, endAt, stopAt: Math.max(now, (told ? endAt : now) + cfg.graceMin * 60_000) };
      this.save(org, s);
      for (const t of this.teams(org)) if (orch.isRunning(t.id) && !this.free(t.id)) orch.notice(t.id, `운영 시간이 끝났다. ${clock(s.stopAt)} 에 멈춘다. 지금 하던 것만 커밋·push(허용된 경우)하고 바로 보고해라.`, st('운영 시간 끝 · {t} 에 멈춤', { t: clock(s.stopAt) }));
    }
    // 「지금만 켜기」로 켠 팀은 하던 일이 끝나면 다시 시간 밖으로
    for (const t of this.teams(org)) {
      if (this.passed(t.id) && !orch.isRunning(t.id) && !['running', 'queued', 'reviving'].includes(t.state) && !(t.state === 'paused' && t.pause_kind?.startsWith('engine'))) store.setKv(passKey(t.id), false);
    }
    // 돌지 않는데 엔진이 켤 수 있는 팀(대기열·자원 때문에 멈춘 팀)은 바로 재워 둔다
    for (const t of this.teams(org)) {
      if (this.free(t.id)) { if (t.state === 'paused' && t.pause_kind === 'hours') await orch.resume(t.id, 'engine', st('운영 시간 예외')); orch.replayDeferred(t.id); continue; }
      if (!orch.isRunning(t.id) && (['queued', 'running', 'reviving'].includes(t.state) || (t.state === 'paused' && t.pause_kind?.startsWith('engine')))) orch.holdForHours(t.id);
    }
    const running = this.teams(org).filter((t) => orch.isRunning(t.id) && !this.free(t.id));
    if (s.stoppedAt === null && (now >= (s.stopAt ?? now) || !running.length)) { s = { ...s, stoppedAt: now }; this.save(org, s); }
    if (s.stoppedAt === null) return;
    await Promise.all(running.filter((t) => !orch.isPausePending(t.id)).map((t) => orch.pause(t.id, 'hours', st('운영 시간 끝 · 시작 때 자동으로 이어서 합니다'))));
    if (s.done) return;
    const waited = now - s.stoppedAt;
    if (waited < SETTLE_MS || (running.length && waited < STOP_MAX_MS)) return;

    let left: LeftProc[] = [];
    try { left = await this.leftovers(org); } catch (e) { log.warn('남은 프로세스 확인 실패', e); }
    // 상태를 먼저 적는다 → 도중에 서버가 꺼져도 끝 사건이 되풀이되지 않는다
    s = { ...s, done: true, left };
    this.save(org, s);
    if (cfg.procs === 'clean' && left.some((p) => p.sure)) { s.left = await this.clean(org, left); this.save(org, s); }
    const states = this.teams(org).map((t) => `${t.name} (${t.id}) · ${t.state}${t.state === 'paused' ? (t.pause_kind === 'hours' ? '(운영 시간 · 시작 때 자동 재개)' : t.pause_kind === 'login' ? '(AI 계정 로그인 기다림 · 다시 로그인하면 이어서)' : t.pause_kind === 'deps' ? '(다른 팀 기다림 · 조건이 풀리면 이어서)' : '(직접 멈춤 · 자동 재개 안 함)') : ''}${this.free(t.id) ? ' · 예외' : ''}`);
    const line = (p: LeftProc) => `pid ${p.pid} · ${p.team} · ${truncate(p.command, 140)}${p.sure ? (p.killed ? ' · 정리함' : '') : ' · 이 팀이 띄웠는지 확인 안 됨(끄지 않음)'}`;
    store.addPoEvent('hours_end', null, { ended: clock(s.endAt), next: clock(effective(cfg, null, now).nextStart), teams: states, procs: s.left.map(line), mode: cfg.procs }, org);
    store.addChat({ org_id: org, role: 'event', tone: s.left.length ? 'warn' : 'info', body: st('운영 시간 끝 · 다음 시작 {next}', { next: clock(effective(cfg, null, now).nextStart) }) + (s.left.length ? `\n${st('남은 백그라운드 프로세스 {n}개', { n: s.left.length })}\n${s.left.slice(0, 10).map((p) => `- pid ${p.pid} · ${p.team} · ${truncate(p.command, 120)}${p.killed ? ` · ${st('정리함')}` : ''}`).join('\n')}` : '') });
    const remain = s.left.filter((p) => !p.killed).length;
    if (remain && notifier) leadNotify(store, notifier, org, { title: st('운영 시간이 끝났는데 남은 프로세스가 있습니다'), body: s.left.filter((p) => !p.killed).slice(0, 5).map((p) => `${p.team}: ${truncate(p.command, 80)}`).join('\n'), level: 'warn', url: `/?org=${org}#po`, tag: `hours-${org}` });
    log.info(`운영 시간 끝 ${org} · 남은 프로세스 ${s.left.length}`);
  }

  /* ---------- 남은 백그라운드 프로세스 ---------- */

  /** 팀 세션의 자손을 틱마다 기억한다(pid 재사용을 가리려고 시작 시각과 함께) */
  private watchProcs(org: string, procs: Proc[]): void {
    if (!procs.length) return;
    const start = new Map(procs.map((p) => [p.pid, p.start]));
    const ids = new Set([...this.teams(org).map((t) => t.id), ...[...this.seen.keys()].filter((id) => { const t = this.d.store.getTeam(id); return t && orgOf(t) === org; })]);
    for (const id of ids) {
      const old = [...(this.seen.get(id) ?? [])].filter(([pid, at]) => start.get(pid) === at).map(([pid]) => pid);
      const all = descendants(procs, [...this.d.orch.rootPids(id), ...old]).filter((p) => p.start && p.pid > 1);
      if (all.length) this.seen.set(id, new Map(all.map((p) => [p.pid, p.start!]))); else this.seen.delete(id);
    }
  }
  private saveSeen(now: number): void {
    this.seenSaved = now;
    for (const o of this.d.store.listOrgs()) {
      if (!this.cfg(o.id).on) continue;
      const v = Object.fromEntries([...this.seen].filter(([id]) => { const t = this.d.store.getTeam(id); return t && orgOf(t) === o.id; }).map(([id, m]) => [id, Object.fromEntries(m)]));
      if (JSON.stringify(v) !== JSON.stringify(this.d.store.getKv(procKey(o.id), {}))) this.d.store.setKv(procKey(o.id), v);
    }
  }

  private async leftovers(org: string): Promise<LeftProc[]> {
    const procs = await (this.d.owned ?? listOwned)();
    const { store, orch } = this.d;
    const live = store.listTeams("state != 'archived'");
    const mine = live.filter((t) => orgOf(t) === org && !this.free(t.id));
    const mineIds = new Set(mine.map((t) => t.id));
    const seenOf = (id: string) => this.seen.get(id) ?? new Map<number, string>();
    return classifyLeft(procs, {
      teams: mine.map((t) => ({ id: t.id, name: t.name, roots: orch.rootPids(t.id), seen: seenOf(t.id), worktree: real(t.worktree_path) })),
      others: live.filter((t) => !mineIds.has(t.id)).map((t) => ({ roots: orch.rootPids(t.id), seen: seenOf(t.id) })),
      selfPid: this.d.selfPid ?? process.pid, uid: process.getuid?.() ?? -1,
    });
  }

  /** 확인된 것만 끝낸다. 신호 직전에 다시 판정하고, 8초 뒤에도 같은 프로세스면 강제 종료 */
  private async clean(org: string, before: LeftProc[]): Promise<LeftProc[]> {
    const kill = this.d.kill ?? ((pid: number, sig: 'SIGTERM' | 'SIGKILL') => { process.kill(pid, sig); });
    const again = async () => new Set((await this.leftovers(org).catch(() => [])).filter((p) => p.sure).map((p) => `${p.pid}:${p.team_id}`));
    const sure = await again();
    const out = before.map((p) => {
      if (!p.sure || !sure.has(`${p.pid}:${p.team_id}`)) return p;
      try { kill(p.pid, 'SIGTERM'); this.d.store.addDecision(p.team_id, 'engine', 'hours', st('운영 시간 끝 · 남은 프로세스 정리: pid {pid} {cmd}', { pid: p.pid, cmd: truncate(p.command, 160) })); return { ...p, killed: true }; } catch { return p; }
    });
    const timer = setTimeout(() => void again().then((still) => { for (const p of out) if (p.killed && still.has(`${p.pid}:${p.team_id}`)) { try { kill(p.pid, 'SIGKILL'); } catch { /* 이미 끝남 */ } } }), this.d.killAfterMs ?? KILL_AFTER_MS);
    timer.unref();
    return out;
  }
}

const real = (p: string | null): string | null => { if (!p) return null; try { return realpathSync(p); } catch { return null; } };

export interface LeftInput {
  teams: { id: string; name: string; roots: number[]; seen: Map<number, string>; worktree: string | null }[];
  /** 멈추지 않은 팀·다른 조직 팀 — 이들의 프로세스는 절대 대상이 아니다 */
  others: { roots: number[]; seen: Map<number, string> }[];
  selfPid: number;
  uid: number;
}
/**
 * 마감 뒤 남은 프로세스 가리기(순수 함수).
 * - sure(정리 대상): 그 팀 세션의 자손으로 직접 봤고 시작 시각까지 같은 것(과 그 자손)뿐. 터미널이 붙은 자손이 있으면(사용자가 붙었을 수 있음) 제외
 * - 그 밖에 worktree 에서 도는 것은 알리기만: 사용자가 그 폴더에서 띄운 tmux 서버·nohup 도 부모 없는 프로세스라 누가 띄웠는지 가릴 수 없다
 * - Hivelane 서버와 그 조상·다른 자식, 다른 팀·조직, 다른 사용자 프로세스는 목록에도 넣지 않는다
 */
export function classifyLeft(procs: OwnedProc[], i: LeftInput): LeftProc[] {
  const by = new Map(procs.map((p) => [p.pid, p]));
  const alive = (seen: Map<number, string>) => [...seen].filter(([pid, at]) => by.get(pid)?.start === at).map(([pid]) => pid);
  const tree = (t: { roots: number[]; seen: Map<number, string> }) => new Set(descendants(procs, [...t.roots, ...alive(t.seen)]).map((p) => p.pid));
  const sets = i.teams.map((t) => ({ t, set: tree(t) }));
  const guard = new Set<number>();
  for (const o of i.others) for (const pid of tree(o)) guard.add(pid);
  // Hivelane 서버의 조상과 자식(총괄 세션·터미널·브라우저). 멈춘 팀의 세션 자손은 아래에서 팀 것으로 본다
  for (let p = by.get(i.selfPid), n = 0; p && n < 64; p = by.get(p.ppid), n++) guard.add(p.pid);
  const server = new Set(descendants(procs, [i.selfPid]).map((p) => p.pid));
  const out: LeftProc[] = [];
  for (const p of procs) {
    if (p.pid <= 1 || p.uid !== i.uid || guard.has(p.pid)) continue;
    const owners = sets.filter((x) => x.set.has(p.pid));
    if (owners.length) { const { t } = owners[0]!; out.push({ pid: p.pid, team_id: t.id, team: t.name, command: p.command, sure: owners.length === 1 && !descendants(procs, [p.pid]).some((x) => (x as OwnedProc).tty) }); continue; }
    if (server.has(p.pid) || !p.cwd) continue;
    const t = i.teams.find((x) => x.worktree && (p.cwd === x.worktree || p.cwd!.startsWith(x.worktree + sep)));
    if (t) out.push({ pid: p.pid, team_id: t.id, team: t.name, command: p.command, sure: false });
  }
  return out;
}
