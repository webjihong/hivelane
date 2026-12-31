/**
 * 감시(watch) — 오래 걸리는 CI·배포·터미널 명령을 총괄 대신 엔진이 지켜보고, 끝나면 결과 요약을 총괄 사건으로 보낸다.
 * 총괄은 등록하고 바로 턴을 끝낸다 → 수십 분 걸리는 배포·CI 중에도 사용자 지시를 바로 받는다.
 * 종류:
 * - gh_run: GitHub Actions 실행(gh run view) — 끝나면 결론·실패한 잡/단계·실패 로그 끝부분
 * - gh_pr: PR 검사(gh pr checks) — 대기 중인 검사가 없으면 끝
 * - ecs: ECS 서비스 안정(aws ecs describe-services) — 배포 하나·running=desired·rollout COMPLETED(또는 FAILED)
 * - terminal: terminal_run detach 로 실행한 명령 — 끝 표시(종료 코드)가 나오면
 * 목록은 kv 에 저장(재시작 뒤 gh·ecs 감시는 이어서, terminal 은 「알 수 없음」으로 끝냄).
 */
import { execFile } from 'node:child_process';
import type { WatchView } from '../shared/types.ts';
import { bus } from './bus.ts';
import type { Store } from './store.ts';
import { newId, nowIso, truncate } from './util.ts';
import { redactSecrets } from '../shared/stepTitle.ts';

export type WatchKind = WatchView['kind'];
export interface WatchSpec { kind: WatchKind; label: string; repo?: string; run_id?: string; pr?: string; cluster?: string; service?: string; region?: string; profile?: string; timeout_min?: number; /** 이 감시에 걸린 할 일 */ todo_ids?: number[]; env?: 'dev' | 'prod' }
type Exec = (cmd: string, args: string[]) => Promise<{ code: number; out: string; err: string }>;
interface Rec extends WatchView { spec: WatchSpec }

const KEY = 'watches';
const defaultExec: Exec = (cmd, args) => new Promise((r) => execFile(cmd, args, { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 }, (e, out, err) => r({ code: e ? ((e as { code?: number }).code ?? 1) : 0, out: String(out), err: String(err) })));

export class Watcher {
  /** 끝났을 때(할 일의 개발·운영 표시) */
  onDone: ((id: string, status: string) => void) | null = null;
  private timers = new Map<string, NodeJS.Timeout>();
  constructor(private d: { store: Store; exec?: Exec; intervalMs?: number; now?: () => number }) {
    // 재시작: gh·ecs 는 이어서 지켜보고, 터미널 감시는 결과를 알 수 없으니 끝냄
    for (const w of this.all().filter((x) => x.status === 'running')) {
      if (w.kind === 'terminal') this.finish(w.id, 'unknown', '서버가 다시 시작돼 이 터미널 명령의 끝을 알 수 없다. terminal_read 로 화면을 확인해라.');
      else this.schedule(w.id, 5_000);
    }
  }
  private all(): Rec[] { return this.d.store.getKv<Rec[]>(KEY, []); }
  private save(xs: Rec[]): void { this.d.store.setKv(KEY, xs.slice(-200)); bus.changed('po'); }
  private patch(id: string, p: Partial<Rec>): Rec | null { const xs = this.all(); const w = xs.find((x) => x.id === id); if (!w) return null; Object.assign(w, p); this.save(xs); return w; }
  private now(): number { return (this.d.now ?? Date.now)(); }

  /** 화면·총괄용(이 조직 · 도는 것 + 최근 끝난 것 몇 개) */
  list(orgId: string): WatchView[] {
    const xs = this.all().filter((x) => x.org_id === orgId);
    const run = xs.filter((x) => x.status === 'running');
    const done = xs.filter((x) => x.status !== 'running').slice(-5);
    return [...run, ...done].map(({ spec: _s, ...v }) => v);
  }

  /** 등록(검증) → 바로 첫 확인 예약 */
  add(orgId: string, spec: WatchSpec): WatchView {
    if (spec.kind === 'gh_run' && (!spec.repo || !spec.run_id)) throw new Error('gh_run 은 repo 와 run_id 가 필요하다');
    if (spec.kind === 'gh_pr' && (!spec.repo || !spec.pr)) throw new Error('gh_pr 은 repo 와 pr 이 필요하다');
    if (spec.kind === 'ecs' && (!spec.cluster || !spec.service)) throw new Error('ecs 는 cluster 와 service 가 필요하다');
    const w: Rec = { id: newId('w'), org_id: orgId, kind: spec.kind, label: truncate(spec.label || spec.kind, 120), status: 'running', started_at: new Date(this.now()).toISOString(), finished_at: null, summary: null, spec };
    this.save([...this.all(), w]);
    if (spec.kind !== 'terminal') this.schedule(w.id, 1_000);
    const { spec: _s, ...v } = w;
    return v;
  }
  /** terminal_run detach: 결과 약속을 붙인다 */
  attach(id: string, done: Promise<{ status: string; code?: number | null; text: string }>): void {
    void done.then((r) => this.finish(id, r.status === 'done' ? (r.code === 0 ? 'success' : 'failure') : r.status === 'input' ? 'input' : r.status === 'timeout' ? 'timeout' : 'failure', `${r.status === 'done' ? `exit ${r.code}` : r.status}\n${r.text}`), (e: unknown) => this.finish(id, 'failure', e instanceof Error ? e.message : String(e)));
  }
  cancel(orgId: string, id: string): boolean {
    const w = this.all().find((x) => x.id === id && x.org_id === orgId && x.status === 'running');
    if (!w) return false;
    clearTimeout(this.timers.get(id)); this.timers.delete(id);
    this.patch(id, { status: 'cancelled', finished_at: nowIso(), summary: '사용자가 감시를 취소함' });
    try { this.onDone?.(id, 'cancelled'); } catch { /* 표시는 덤 */ }
    return true;
  }
  stop(): void { for (const t of this.timers.values()) clearTimeout(t); this.timers.clear(); }

  private schedule(id: string, ms: number): void {
    clearTimeout(this.timers.get(id));
    const t = setTimeout(() => { void this.check(id); }, ms);
    t.unref?.();
    this.timers.set(id, t);
  }

  /** 한 번 확인 — 끝났으면 사건, 아니면 다시 예약 */
  async check(id: string): Promise<void> {
    const w = this.all().find((x) => x.id === id);
    if (!w || w.status !== 'running') return;
    const limit = (w.spec.timeout_min ?? 120) * 60_000;
    try {
      const r = await probe(w.spec, this.d.exec ?? defaultExec);
      if (r) { this.finish(id, r.status, r.summary); return; }
    } catch (e) { this.patch(id, { summary: `확인 실패(다시 시도): ${e instanceof Error ? e.message : String(e)}` }); }
    if (this.now() - Date.parse(w.started_at) > limit) { this.finish(id, 'timeout', `${w.spec.timeout_min ?? 120}분 동안 끝나지 않아 감시를 멈췄다(작업은 계속 돌 수 있음).`); return; }
    this.schedule(id, this.d.intervalMs ?? 30_000);
  }

  private finish(id: string, status: WatchView['status'], summary: string): void {
    clearTimeout(this.timers.get(id)); this.timers.delete(id);
    const w = this.patch(id, { status, finished_at: nowIso(), summary: truncate(redactSecrets(summary), 4000) });
    if (!w) return;
    try { this.onDone?.(id, status); } catch { /* 표시는 덤 */ }
    this.d.store.addPoEvent('watch', null, { id: w.id, kind: w.kind, label: w.label, status, summary: w.summary }, w.org_id);
  }
}

/** 지금 상태 확인 — 끝났으면 { status, summary }, 아직이면 null */
export async function probe(s: WatchSpec, exec: Exec): Promise<{ status: WatchView['status']; summary: string } | null> {
  if (s.kind === 'gh_run') {
    const r = await exec('gh', ['run', 'view', s.run_id!, '-R', s.repo!, '--json', 'status,conclusion,name,url,headBranch,jobs']);
    if (r.code !== 0) throw new Error(truncate(r.err || r.out, 300));
    const j = JSON.parse(r.out) as { status: string; conclusion: string; name: string; url: string; headBranch: string; jobs?: { name: string; conclusion: string; steps?: { name: string; conclusion: string }[] }[] };
    if (j.status !== 'completed') return null;
    const bad = (j.jobs ?? []).filter((x) => x.conclusion && !['success', 'skipped', 'neutral'].includes(x.conclusion));
    const lines = [`${j.name} (${j.headBranch}) → ${j.conclusion}`, j.url];
    for (const b of bad.slice(0, 5)) lines.push(`실패 잡: ${b.name} (${b.conclusion})${(b.steps ?? []).filter((st) => st.conclusion === 'failure').map((st) => ` · 단계 「${st.name}」`).join('')}`);
    if (bad.length) {
      const log = await exec('gh', ['run', 'view', s.run_id!, '-R', s.repo!, '--log-failed']);
      if (log.code === 0 && log.out.trim()) lines.push(`실패 로그 끝부분:\n${log.out.trim().split('\n').slice(-40).join('\n')}`);
    }
    return { status: j.conclusion === 'success' ? 'success' : 'failure', summary: lines.join('\n') };
  }
  if (s.kind === 'gh_pr') {
    const r = await exec('gh', ['pr', 'checks', s.pr!, '-R', s.repo!, '--json', 'name,state,bucket,link']);
    if (r.code !== 0 && !r.out.trim().startsWith('[')) throw new Error(truncate(r.err || r.out, 300));
    const xs = JSON.parse(r.out || '[]') as { name: string; state: string; bucket: string; link: string }[];
    if (!xs.length || xs.some((x) => x.bucket === 'pending')) return null;
    const fail = xs.filter((x) => x.bucket === 'fail' || x.bucket === 'cancel');
    return { status: fail.length ? 'failure' : 'success', summary: [`PR #${s.pr} 검사 ${xs.length}개 · 실패 ${fail.length}`, ...fail.slice(0, 10).map((x) => `실패: ${x.name} ${x.link}`)].join('\n') };
  }
  if (s.kind === 'ecs') {
    const args = ['ecs', 'describe-services', '--cluster', s.cluster!, '--services', s.service!, '--output', 'json', ...(s.region ? ['--region', s.region] : []), ...(s.profile ? ['--profile', s.profile] : [])];
    const r = await exec('aws', args);
    if (r.code !== 0) throw new Error(truncate(r.err || r.out, 300));
    const svc = (JSON.parse(r.out) as { services?: { deployments?: { rolloutState?: string; runningCount: number; desiredCount: number; taskDefinition: string; rolloutStateReason?: string }[]; runningCount: number; desiredCount: number }[] }).services?.[0];
    if (!svc) throw new Error('서비스를 찾지 못했다');
    const deps = svc.deployments ?? [];
    const failed = deps.find((d) => d.rolloutState === 'FAILED');
    if (failed) return { status: 'failure', summary: `${s.service} 배포 실패: ${failed.rolloutStateReason ?? ''}` };
    if (deps.length === 1 && svc.runningCount === svc.desiredCount && (!deps[0]!.rolloutState || deps[0]!.rolloutState === 'COMPLETED')) return { status: 'success', summary: `${s.service} 안정 · running ${svc.runningCount}/${svc.desiredCount} · ${deps[0]!.taskDefinition.split('/').pop()}` };
    return null;
  }
  return null;
}
