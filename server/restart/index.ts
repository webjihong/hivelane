/**
 * 서버 재시작(맥·휴대폰) — 예약·점검·실행을 맡는 쪽(서버 안).
 *  1) 「쉬는 틈에」 = 일하는 팀·총괄 턴이 없을 때 저절로 · 「지금」 = 끊길 것을 보여 주고 바로
 *  2) 재시작 바로 전에 늘 점검(check.ts)하고, 통과했을 때만 감시자(guardian.mjs)를 launchd 에 올린 뒤 스스로 내려간다
 *  3) 새 서버는 감시자가 「정상」이라고 할 때까지 팀을 깨우지 않고 변경 요청도 받지 않는다(waitConfirmed)
 * 원격에서는 서버가 안 뜨면 손쓸 길이 없으므로, 되돌릴 판·감시자 중 하나라도 준비되지 않으면 시작하지 않는다.
 */
import { randomBytes } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, rmSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RestartBrief, RestartBusy, RestartBy, RestartCheck, RestartOpView, RestartVersion, RestartView } from '../../shared/restart.ts';
import type { AppConfig } from '../config.ts';
import { st } from '../i18n.ts';
import { logger } from '../log.ts';
import type { Store } from '../store.ts';
import { ConflictError } from '../teams/orchestrator.ts';
import { newId, run, sleep } from '../util.ts';
import { VERSION } from '../version.ts';
import { headOf } from '../xorg.ts';
import { preflight, targetOf, webProblem } from './check.ts';
import { ENDED, originOf, readHistory, readOp, restartDir, runtimeRoot, writeOp, type Launch, type Op, type Origin } from './files.ts';
import { restartGate } from './gate.ts';
import { backText, isGood, keepCurrent, keptRoot, markKept, pruneKept, readKept, readService, type Service } from './keep.ts';

const log = logger('restart');

/** 이 서버 프로세스를 가리키는 값(다시 뜨면 바뀐다) */
export const BOOT = randomBytes(8).toString('hex');
export const HOLD_MS = 30 * 60_000;
/** 점검 결과를 믿는 시간 */
const FRESH_MS = 10 * 60_000;
const TICK_MS = 5_000;
/** 이만큼 별일 없이 돌아야 「되돌릴 판」으로 쓴다 */
const GOOD_MS = 60_000;
const HOUR = 3600_000;
export const MAX_PER_HOUR = 5;
/** 같은 코드로 되풀이해 되돌아왔을 때 사람이 다시 누를 수 있는 횟수 */
export const MAX_SAME = 2;

const viewOf = (o: Op): RestartOpView => ({ id: o.id, phase: o.phase, mode: o.mode, by: o.by, at: o.at, finishedAt: o.finishedAt ?? null, from: { sha: o.from.sha, version: o.from.version }, to: o.to, result: o.result ?? null });
const sameVer = (a: RestartVersion, b: RestartVersion): boolean => a.sha === b.sha && a.version === b.version;
const label = (v: { sha?: string | null; version?: string }): string => (v.sha ? v.sha.slice(0, 7) : `v${v.version ?? '?'}`);

/** 되풀이 방지: 막아야 하면 이유. auto = 사람이 누른 것이 아님 */
export function limitWhy(history: Op[], to: RestartVersion, auto: boolean, now = Date.now()): string | null {
  const ran = history.filter((o) => o.phase !== 'aborted');
  if (ran.filter((o) => now - Date.parse(o.at) < HOUR).length >= MAX_PER_HOUR) return st('한 시간에 {n}번까지만 재시작할 수 있습니다. 잠시 뒤 다시 하세요.', { n: MAX_PER_HOUR });
  const failed = ran.filter((o) => sameVer(o.to, to) && (o.phase === 'rolled-back' || o.phase === 'failed')).length;
  if (failed >= (auto ? 1 : MAX_SAME)) return st('이 코드({v})로는 이미 {n}번 되돌아왔습니다. 새 커밋을 받은 뒤 다시 하세요.', { v: label(to), n: failed });
  return null;
}

export interface RestartDeps {
  cfg: AppConfig;
  store: Store;
  /** 지금 끊길 것(팀·총괄·뒤에서 도는 작업…) */
  busy: () => RestartBusy[];
  shutdown: (why: string) => void;
  notify: (title: string, body: string, level: 'good' | 'warn' | 'crit') => void;
  onChange: () => void;
  /** 멈춰 둔 총괄·팀을 다시 움직인다 */
  release: () => void;
  /** 맥 앱: 새 버전 안내 글(변경 요약 대신) */
  notes?: (version: string) => string | null;
  /** 시험용 */
  service?: () => Promise<Service | null>;
}

export class RestartManager {
  private service: Service | null = null;
  private why: string | null = null;
  private readonly origin: Origin | null;
  private readonly root: string | null;
  readonly kind: 'source' | 'app' = process.env.ELECTRON_RUN_AS_NODE ? 'app' : 'source';
  readonly running: RestartVersion;
  private target: RestartVersion;
  private kept: { id: string | null; good: boolean; why: string | null } = { id: null, good: false, why: null };
  private plan: { id: string; at: string; by: RestartBy; auto: boolean; hold: boolean; holdUntil: number | null; quiet: number } | null = null;
  private check: RestartCheck | null = null;
  /** 점검한 코드(커밋·화면 빌드·커밋 안 된 변경) — 재시작 바로 전에 그대로인지 본다 */
  private checkedFor: string | null = null;
  private checking: Promise<RestartCheck> | null = null;
  private going = false;
  private op: Op | null;
  private timers: NodeJS.Timeout[] = [];

  constructor(private readonly d: RestartDeps) {
    restartGate.planned = () => !!this.plan;
    this.origin = originOf(d.cfg.home);
    this.root = this.origin?.root ?? runtimeRoot();
    this.running = { version: VERSION, sha: this.origin ? this.origin.sha : this.kind === 'source' && this.root ? headOf(this.root) : null };
    this.target = this.running;
    this.op = readOp(d.cfg.home);
    if (this.origin) this.kept = { id: this.origin.id, good: true, why: null };
  }

  /** 보관한 판으로 도는 중이면 그 이름(감시자가 되돌리기 성공을 가린다) */
  get keptId(): string | null { return this.origin?.id ?? null; }
  get repoRoot(): string | null { return this.root; }

  /* ---------- 시작 ---------- */

  /** 재시작으로 뜬 서버면 감시자가 정상이라고 할 때까지 기다린다. 감시자가 없으면(맥이 꺼졌다 켜짐 등) 그냥 진행한다 */
  static pending(home: string): boolean { const o = readOp(home); return !!o && !ENDED.includes(o.phase) && o.phase !== 'confirmed'; }
  async waitConfirmed(maxMs = 200_000, lostMs = 25_000): Promise<void> {
    const t0 = Date.now();
    let seen = Date.now();
    for (;;) {
      const o = readOp(this.d.cfg.home);
      if (!o || ENDED.includes(o.phase) || o.phase === 'confirmed') break;
      if (o.guardian && alive(o.guardian.pid)) seen = Date.now();
      if (Date.now() - seen > lostMs || Date.now() - t0 > maxMs) {
        log.warn(`재시작 감시자가 없어 그대로 진행합니다(단계 ${o.phase})`);
        writeOp(this.d.cfg.home, { ...o, phase: 'aborted', finishedAt: new Date().toISOString(), result: { ...o.result, why: 'guardian' } });
        break;
      }
      await sleep(400);
    }
    this.op = readOp(this.d.cfg.home);
  }

  async start(): Promise<void> {
    this.service = await (this.d.service ?? readService)();
    if (!this.service) this.why = st('서버가 상시 실행(launchd)으로 켜져 있지 않아 여기서 재시작할 수 없습니다. 맥에서 npm run service:install 을 실행하세요.');
    else if (!this.root) this.why = st('앱 폴더를 찾지 못해 여기서 재시작할 수 없습니다.');
    await this.refresh();
    const every = (ms: number, fn: () => void | Promise<void>) => { const t = setInterval(() => void Promise.resolve(fn()).catch((e) => log.warn('재시작 관리 오류', e)), ms); t.unref(); this.timers.push(t); };
    every(TICK_MS, () => this.tick());
    every(1_500, () => this.watchOp());
    every(30_000, () => this.refresh());
    this.watchOp();
    if (this.service && this.root) void this.keep();
  }
  stop(): void { for (const t of this.timers) clearInterval(t); }

  /** 지금 도는 판을 복제해 두고, 잠시 별일 없으면 되돌릴 판으로 쓴다 */
  private async keep(): Promise<void> {
    const { home } = this.d.cfg;
    if (this.origin) { pruneKept(home, this.origin.id); return; }
    const root = this.root!;
    try {
      const id = await keepCurrent({ home, kind: this.kind, root, sha: this.running.sha, version: this.running.version, launch: this.service!.launch, head: this.kind === 'source' ? () => headOf(root) : undefined });
      this.kept = { id, good: isGood(home, id), why: null };
      if (this.kept.good) markKept(home, id, this.service!.launch);
      const left = Math.max(0, GOOD_MS - process.uptime() * 1000);
      setTimeout(() => {
        markKept(home, id, this.service!.launch);
        this.kept.good = true;
        // 감시가 끝나기 전이면 예전 판을 지우지 않는다
        if (!this.op || ENDED.includes(this.op.phase)) pruneKept(home, id);
        this.d.onChange();
      }, left).unref();
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      log.warn(`되돌릴 판 보관 실패: ${m}`);
      this.kept = { id: null, good: false, why: st('지금 도는 판을 보관하지 못했습니다: {e}', { e: m }) };
    }
  }

  /** 재시작하면 뜰 것의 버전·커밋 */
  private async refresh(): Promise<void> {
    if (!this.root) return;
    const t = targetOf(this.kind, this.root);
    let version = this.running.version;
    try { version = (JSON.parse(readFileSync(join(t.code, 'package.json'), 'utf8')) as { version: string }).version; } catch { /* 앱을 바꾸는 중 */ }
    const next = { version, sha: this.kind === 'source' ? (await run('git', ['-C', this.root, 'rev-parse', 'HEAD'])).stdout.trim() || null : null };
    if (!sameVer(next, this.target)) { this.target = next; this.d.onChange(); }
  }

  /* ---------- 조회 ---------- */

  brief(): RestartBrief {
    const live = this.op && !ENDED.includes(this.op.phase) ? this.op : null;
    const p = this.plan;
    return {
      supported: !this.why, why: this.why, running: this.running, target: this.target, stale: !sameVer(this.running, this.target), onFallback: !!this.origin,
      plan: p ? { at: p.at, by: p.by, hold: p.hold, holdUntil: p.holdUntil ? new Date(p.holdUntil).toISOString() : null, busy: this.d.busy().filter((b) => b.wait), checking: !!this.checking || this.going } : null,
      op: live ? viewOf(live) : null,
      last: this.op && !live ? viewOf(this.op) : null,
    };
  }
  view(): RestartView { return { ...this.brief(), busy: this.d.busy(), check: this.check, history: readHistory(this.d.cfg.home, 8).map(viewOf) }; }

  /* ---------- 점검 ---------- */

  /** 재시작 뒤 서비스가 띄울 글(원래 판을 가리킨다) */
  private targetLaunch(): Launch { return this.origin ? this.origin.launch : this.service!.launch; }

  private async fingerprint(): Promise<string> {
    await this.refresh();
    const t = targetOf(this.kind, this.root!);
    const dirty = this.kind === 'source' ? (await run('git', ['-C', this.root!, 'diff', 'HEAD', '--stat'])).stdout : '';
    let web = 0;
    try { web = statSync(join(t.web, 'index.html')).mtimeMs; } catch { /* 없음 */ }
    return `${this.target.version}|${this.target.sha}|${web}|${dirty}`;
  }

  /** 점검(이미 하는 중이면 그것을 기다린다) */
  runCheck(): Promise<RestartCheck> { this.need(); return this.doCheck(!!this.plan?.auto); }
  private doCheck(auto: boolean): Promise<RestartCheck> {
    if (this.checking) return this.checking;
    this.checkedFor = null;
    this.check = { state: 'running', at: new Date().toISOString(), step: null, items: [], changes: { commits: [], more: 0, notes: null }, db: [] };
    this.checking = (async () => {
      const fp = await this.fingerprint();
      const { cfg, store } = this.d;
      const s = statfsSync(cfg.home);
      const c = await preflight({
        home: cfg.home, db: store.db, dbPath: cfg.dbPath, service: this.service!, target: targetOf(this.kind, this.root!), launch: this.targetLaunch(),
        from: this.running, to: this.target,
        kept: { ready: this.kept.good && !!this.kept.id && !!readKept(cfg.home, this.kept.id), why: this.kept.why },
        limited: limitWhy(readHistory(cfg.home, 50), this.target, auto), notes: this.kind === 'app' ? this.d.notes?.(this.target.version) ?? null : null,
        free: s.bavail * s.bsize, onStep: (x) => { this.check = { ...x, items: [...x.items] }; this.d.onChange(); },
      });
      this.checkedFor = fp;
      return c;
    })().catch((e) => {
      log.error('점검 실패', e);
      const c: RestartCheck = { state: 'bad', at: new Date().toISOString(), step: null, items: [{ key: 'trial', level: 'bad', title: st('점검'), text: e instanceof Error ? e.message : String(e) }], changes: { commits: [], more: 0, notes: null }, db: [] };
      this.check = c;
      return c;
    }).finally(() => { this.checking = null; this.d.onChange(); });
    return this.checking;
  }

  private need(): void {
    if (this.why) throw new ConflictError(this.why);
    if (this.going || (this.op && !ENDED.includes(this.op.phase))) throw new ConflictError(st('이미 재시작하는 중입니다'));
  }

  /* ---------- 예약 ---------- */

  reserve(by: RestartBy, o: { hold?: boolean; auto?: boolean } = {}): void {
    this.need();
    if (this.plan) throw new ConflictError(st('이미 예약돼 있습니다'));
    this.plan = { id: newId('rp'), at: new Date().toISOString(), by, auto: !!o.auto, hold: false, holdUntil: null, quiet: 0 };
    log.info(`재시작 예약(쉬는 틈) · ${who(by)} · ${label(this.running)} → ${label(this.target)}`);
    if (o.hold) this.setHold(true);
    this.d.onChange();
    void this.tick();
  }

  /** 새 턴 시작을 멈추고 지금 턴이 끝나기를 기다린다(30분 뒤 저절로 풀린다) */
  setHold(on: boolean): void {
    if (!this.plan) throw new ConflictError(st('예약된 재시작이 없습니다'));
    if (this.going) throw new ConflictError(st('이미 재시작하는 중입니다'));
    this.plan.hold = on;
    this.plan.holdUntil = on ? Date.now() + HOLD_MS : null;
    log.info(on ? '새 턴 시작 멈춤' : '새 턴 시작 멈춤 해제');
    this.applyHold(on);
  }
  private applyHold(on: boolean): void {
    const was = restartGate.hold;
    restartGate.hold = on;
    if (was && !on) this.d.release();
    this.d.onChange();
  }

  cancel(by: RestartBy): void {
    if (!this.plan) throw new ConflictError(st('예약된 재시작이 없습니다'));
    if (this.going) throw new ConflictError(st('이미 재시작하는 중이라 취소할 수 없습니다'));
    this.plan = null;
    log.info(`재시작 예약 취소 · ${who(by)}`);
    this.applyHold(false);
  }

  /** 예약이 지켜질 수 없을 때(점검 실패 등) 예약을 풀고 알린다 */
  private drop(title: string, body: string): void {
    this.plan = null;
    this.applyHold(false);
    this.d.notify(title, body, 'warn');
  }

  private async tick(): Promise<void> {
    const p = this.plan;
    if (!p || this.going) return;
    if (p.hold && p.holdUntil && Date.now() > p.holdUntil) {
      p.hold = false; p.holdUntil = null;
      this.applyHold(false);
      this.d.notify(st('서버 재시작이 늦어지고 있습니다'), st('30분 동안 새 턴을 멈추고 기다렸지만 하던 일이 끝나지 않아 다시 움직이게 했습니다. 예약은 그대로입니다.'), 'warn');
    }
    // 미리 점검해 두면 틈이 났을 때 바로 할 수 있다
    if (!this.check || this.checking || this.checkedFor === null) await this.doCheck(p.auto);
    if (this.plan !== p || this.going) return;
    if (this.check?.state === 'bad') {
      const why = this.check.items.filter((i) => i.level === 'bad').map((i) => `${i.title}: ${i.text}`).join('\n');
      const again = p.auto ? this.d.store.getKv<string | null>('restart_auto_told', null) === (this.target.sha ?? this.target.version) : false;
      if (p.auto) this.d.store.setKv('restart_auto_told', this.target.sha ?? this.target.version);
      if (again) { this.plan = null; this.applyHold(false); } else this.drop(st('서버를 재시작하지 않았습니다'), why);
      this.checkedFor = null;
      return;
    }
    // 두 번 이어서 비어 있어야 틈으로 본다(턴과 턴 사이 잠깐을 틈으로 보지 않게)
    p.quiet = this.d.busy().some((b) => b.wait) ? 0 : p.quiet + 1;
    this.d.onChange();
    if (p.quiet >= 2) await this.go(p.auto ? 'auto' : 'idle', p.by);
  }

  /** 지금 재시작(끊길 것을 확인하고 누름) */
  now(by: RestartBy): void {
    this.need();
    this.plan = null;
    void this.go('now', by);
  }

  /* ---------- 실행 ---------- */

  private async go(mode: Op['mode'], by: RestartBy): Promise<void> {
    if (this.going) return;
    this.going = true;
    const undo = (title: string, body: string) => { this.going = false; this.drop(title, body); };
    try {
      // 방금 받은 코드로 점검한 결과여야 한다(점검하는 사이 새 커밋을 받았으면 다시)
      for (let i = 0; i < 3; i++) {
        const fp = await this.fingerprint();
        if (!this.checking && this.check?.state === 'ok' && Date.now() - Date.parse(this.check.at) < FRESH_MS && this.checkedFor === fp) break;
        const c = await this.doCheck(mode === 'auto');
        if (c.state === 'bad' && this.checkedFor === (await this.fingerprint())) break;
      }
      if (this.check!.state === 'ok' && this.checkedFor !== (await this.fingerprint())) { undo(st('서버를 재시작하지 않았습니다'), st('점검하는 사이 코드가 계속 바뀌었습니다. 잠시 뒤 다시 하세요.')); return; }
      if (this.check!.state !== 'ok') { undo(st('서버를 재시작하지 않았습니다'), this.check!.items.filter((i) => i.level === 'bad').map((i) => `${i.title}: ${i.text}`).join('\n')); return; }
      // 점검하는 사이 일이 시작됐으면 다음 틈을 기다린다
      if (mode !== 'now' && this.d.busy().some((b) => b.wait)) { this.going = false; if (this.plan) this.plan.quiet = 0; return; }
      if (mode !== 'now' && !this.plan) { this.going = false; return; }
      const { cfg } = this.d;
      const lim = limitWhy(readHistory(cfg.home, 50), this.target, mode === 'auto');
      if (lim) { undo(st('서버를 재시작하지 않았습니다'), lim); return; }
      restartGate.hold = true; // 이제부터 새 턴을 시작하지 않는다
      const s = this.service!, kept = readKept(cfg.home, this.kept.id!)!;
      const op: Op = {
        id: newId('rs'), phase: 'armed', mode, by, at: new Date().toISOString(),
        from: { ...this.running, boot: BOOT, pid: process.pid }, to: this.target, kept: kept.id,
        label: s.label, domain: s.domain, plist: s.plist, port: cfg.port, remotePort: cfg.remotePort, home: cfg.home, dbPath: cfg.dbPath, errLog: s.errLog,
        launch: { file: s.launch.file, reload: s.launch.reload, target: this.targetLaunch().text, back: backText(cfg.home, kept) },
        texts: { failTitle: st('Hivelane 서버가 꺼져 있습니다'), failBody: st('재시작과 되돌리기가 모두 실패했습니다. 맥에서 서버를 확인하세요.') },
        ...(process.env.HIVELANE_RESTART_LIMITS ? { limits: JSON.parse(process.env.HIVELANE_RESTART_LIMITS) as Record<string, number> } : {}),
      };
      log.warn(`서버 재시작 · ${mode} · ${who(by)} · ${label(this.running)} → ${label(this.target)} · 되돌릴 판 ${kept.id}`);
      if (!(await this.arm(op, kept))) {
        const last = readOp(cfg.home)!;
        this.op = { ...last, phase: 'aborted', finishedAt: new Date().toISOString(), result: { why: 'guardian' } };
        writeOp(cfg.home, this.op);
        this.markTold(op.id);
        undo(st('서버를 재시작하지 않았습니다'), st('지켜보는 프로세스를 띄우지 못했습니다. 되돌릴 방법 없이 재시작하지 않습니다.'));
        return;
      }
      this.op = readOp(cfg.home);
      this.d.onChange();
      await sleep(700); // 화면이 「재시작 중」을 받을 틈
      this.d.shutdown('restart');
    } catch (e) {
      log.error('재시작 실패', e);
      undo(st('서버를 재시작하지 않았습니다'), e instanceof Error ? e.message : String(e));
    }
  }

  /** 감시자를 서버와 별개의 launchd 작업으로 올리고, 넘겨받았는지 확인한다 */
  private async arm(op: Op, kept: Origin): Promise<boolean> {
    const { home } = this.d.cfg;
    const dir = restartDir(home);
    mkdirSync(dir, { recursive: true });
    rmSync(join(dir, 'db-changed.json'), { force: true });
    // 감시자는 보관한 판의 것을 쓴다: 앱을 바꿔 깔았어도 지금 잘 도는 실행 파일로 돈다
    const kt = targetOf(this.kind, keptRoot(home, kept));
    copyFileSync(kt.guardian, join(dir, 'guardian.mjs'));
    const node = this.kind === 'app' ? process.execPath.replace(this.origin ? keptRoot(home, kept) : this.root!, keptRoot(home, kept)) : process.execPath;
    const gl = `${op.label}.restart`;
    const plist = join(dir, 'guardian.plist');
    writeFileSync(plist, guardianPlist(gl, node, dir, this.kind === 'app'));
    await run('/bin/launchctl', ['bootout', `${op.domain}/${gl}`]);
    writeOp(home, op);
    let up = false;
    for (let i = 0; i < 10 && !up; i++) { up = (await run('/bin/launchctl', ['bootstrap', op.domain, plist])).code === 0; if (!up) await sleep(500); }
    for (let i = 0; up && i < 80; i++) { if (readOp(home)?.phase !== 'armed') return true; await sleep(250); }
    await run('/bin/launchctl', ['bootout', `${op.domain}/${gl}`]);
    if (readOp(home)?.phase !== 'armed') { try { writeFileSync(op.launch.file, this.service!.launch.text); } catch { /* 그대로 */ } }
    return false;
  }

  /* ---------- 결과 ---------- */

  private toldFile(): string { return join(restartDir(this.d.cfg.home), 'told'); }
  private markTold(id: string): void { try { writeFileSync(this.toldFile(), id); } catch { /* 다음에 다시 알림 */ } }

  /** 감시자가 적은 단계를 읽어 화면에 반영하고, 끝났으면 결과를 한 번 알린다 */
  private watchOp(): void {
    const o = readOp(this.d.cfg.home);
    if (o?.phase !== this.op?.phase || o?.id !== this.op?.id) { this.op = o; this.d.onChange(); }
    if (!o || !ENDED.includes(o.phase)) return;
    let told = '';
    try { told = readFileSync(this.toldFile(), 'utf8'); } catch { /* 처음 */ }
    if (told === o.id) return;
    this.markTold(o.id);
    const r = resultText(o);
    log.warn(`재시작 결과 ${o.phase} · ${r.body.replace(/\n/g, ' · ')}`);
    this.d.notify(r.title, r.body, r.level);
  }

  /* ---------- 새 버전 자동 재시작 ---------- */

  /** 새 버전이 깔렸으면 쉬는 틈에 재시작하도록 예약한다. 이 길을 쓸 수 없으면 false(부르는 쪽이 예전 방식으로) */
  async autoUpdate(): Promise<boolean> {
    if (this.why || this.kept.why) return false;
    await this.refresh();
    if (this.target.version === this.running.version || this.target.version === '0.0.0') return true;
    if (this.plan || this.going || this.checking || (this.op && !ENDED.includes(this.op.phase))) return true;
    const key = this.target.sha ?? this.target.version;
    if (this.d.store.getKv<string | null>('restart_auto_told', null) === key || limitWhy(readHistory(this.d.cfg.home, 50), this.target, true)) return true;
    if (!this.kept.good) return true; // 보관이 끝난 뒤
    // 저장소에서 도는 서버는 화면도 새로 빌드해야 새 화면이 나온다
    if (this.kind === 'source' && (await webProblem(targetOf(this.kind, this.root!), this.target.sha))) {
      const r = await run('npm', ['run', 'build'], { cwd: this.root!, timeoutMs: 300_000, env: { ...process.env, NODE_ENV: '' } });
      log.info(`화면 빌드 ${r.code === 0 ? '완료' : `실패(${r.code})`}`);
    }
    if (!this.plan && !this.going) this.reserve({ from: 'auto', device: null, login: null }, { auto: true });
    return true;
  }
}

function alive(pid: number): boolean { try { process.kill(pid, 0); return true; } catch { return false; } }
export const who = (by: RestartBy): string => (by.from === 'auto' ? '자동(새 버전)' : `${by.from === 'remote' ? '원격' : '맥'} ${by.device ?? '-'}${by.login ? ` ${by.login}` : ''}`);

/** 되돌린 까닭을 사람이 읽을 말로 */
function whyText(w: string | undefined): string {
  if (w === 'crash') return st('새 서버가 되풀이해 꺼졌습니다');
  if (w === 'timeout') return st('새 서버가 제시간에 응답하지 않았습니다');
  if (w === 'unhealthy') return st('새 서버의 화면이나 원격 포트가 열리지 않았습니다');
  if (w === 'silent') return st('새 서버가 뜬 뒤 응답이 끊겼습니다');
  if (w === 'not-ready') return st('새 서버가 일을 시작하지 못했습니다');
  return st('재시작을 끝까지 지켜보지 못했습니다');
}

export function resultText(o: Pick<Op, 'phase' | 'result' | 'to' | 'from'>): { title: string; body: string; level: 'good' | 'warn' | 'crit' } {
  const r = o.result ?? {};
  if (o.phase === 'done') return { title: st('서버 재시작 완료'), body: st('지금 {v} 로 돌고 있습니다. 하던 팀은 이어서 일합니다.', { v: label(r) }), level: 'good' };
  if (o.phase === 'aborted') return { title: st('서버 재시작 결과를 확인하지 못했습니다'), body: `${whyText(r.why)}. ${st('서버는 지금 돌고 있습니다.')}`, level: 'warn' };
  const db = r.dbFrom ? `\n${st('DB 도 바꾸기 직전 백업으로 되돌렸습니다. 새 서버가 떠 있던 동안의 기록은 없습니다.')}` : r.dbFailed ? `\n${st('DB 백업은 되돌리지 못했습니다.')}` : '';
  const err = r.error ? `\n${r.error}` : '';
  if (o.phase === 'rolled-back') return { title: st('서버를 직전 판으로 되돌렸습니다'), body: `${whyText(r.why)}. ${st('{to} 대신 {back} 로 돌고 있습니다.', { to: label(o.to), back: label(r) })}${db}${err}`, level: 'crit' };
  return { title: st('서버 재시작 실패'), body: `${whyText(r.why)}. ${st('되돌리기도 확인하지 못했습니다. 맥에서 서버를 확인하세요.')}${db}${err}`, level: 'crit' };
}

function guardianPlist(gl: string, node: string, dir: string, asApp: boolean): string {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${esc(gl)}</string>
  <key>ProgramArguments</key><array><string>${esc(node)}</string><string>${esc(join(dir, 'guardian.mjs'))}</string><string>${esc(dir)}</string></array>
  <key>EnvironmentVariables</key><dict>${asApp ? '<key>ELECTRON_RUN_AS_NODE</key><string>1</string>' : ''}<key>PATH</key><string>/usr/bin:/bin:/usr/sbin:/sbin</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>5</integer>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardErrorPath</key><string>${esc(join(dir, 'guardian.err.log'))}</string>
</dict>
</plist>
`;
}
