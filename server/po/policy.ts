import { st } from '../i18n.ts';
import type { EngineSettings, Priority, Zone } from '../../shared/types.ts';

/** 구간 판정: 원시 구간이 sustainSec 동안 이어져야 올라간다. 내려갈 때는 바로. */
export class ZoneTracker {
  private yellowSince: number | null = null;
  private redSince: number | null = null;
  private greenSince: number | null = null;

  raw(cpu: number, mem: number, s: EngineSettings): Zone {
    if (cpu > s.cpuR || mem > s.memR) return 'red';
    if (cpu >= s.cpuY || mem >= s.memY) return 'yellow';
    return 'green';
  }

  update(cpu: number, mem: number, s: EngineSettings, now: number): { zone: Zone; raw: Zone; redFor: number; greenFor: number } {
    const raw = this.raw(cpu, mem, s);
    if (raw === 'red') { this.redSince ??= now; this.yellowSince ??= now; this.greenSince = null; }
    else if (raw === 'yellow') { this.redSince = null; this.yellowSince ??= now; this.greenSince = null; }
    else { this.redSince = null; this.yellowSince = null; this.greenSince ??= now; }
    const sustain = s.sustainSec * 1000;
    const zone: Zone = this.redSince !== null && now - this.redSince >= sustain ? 'red'
      : this.yellowSince !== null && now - this.yellowSince >= sustain ? 'yellow' : 'green';
    return { zone, raw, redFor: this.redSince === null ? 0 : now - this.redSince, greenFor: this.greenSince === null ? 0 : now - this.greenSince };
  }
}

export interface PolicyTeam {
  id: string;
  state: string;            // running | paused | queued ...
  standing: boolean;
  priority: Priority;
  pinned: boolean;
  pauseKind: string | null; // engine-soft | engine-hard | user | null
  pausePending: boolean;    // 부드러운 멈춤 요청 뒤 아직 도는 중
  cpu: number;              // 팀 프로세스 CPU 합(%)
  rss: number;              // MB
  createdAt: number;
  /** 조직(없으면 하나로 본다) · 조직 설정: 가중치(100 = 보통) · 긴급은 조직 무관 먼저 · 최소 1팀 보장 */
  org?: string;
  weight?: number;
  urgentFirst?: boolean;
  guarantee?: boolean;
}

export type Action =
  | { type: 'start'; teamId: string; reason: string }
  | { type: 'pause'; teamId: string; reason: string }
  | { type: 'hardPause'; teamId: string; reason: string }
  | { type: 'resume'; teamId: string; reason: string }
  | { type: 'hold'; reason: string };

export interface PolicyInput {
  s: EngineSettings;
  zone: Zone;
  redFor: number;
  greenFor: number;
  mem: number;
  cpu: number;
  now: number;
  lastPauseAt: number;
  lastResumeAt: number;
  teams: PolicyTeam[];
  /** CPU 코어 수(팀 %CPU 는 코어 하나=100%). 없으면 외부 부하 판단을 안 한다 */
  cores?: number;
}

/** 외부 부하 기준: 빨강이 CPU 때문만이고 Hivelane 팀이 쓰는 몫이 이 비율보다 작으면 멈춰도 소용없다. */
export const OWN_SHARE_MIN = 0.25;


const BASE: Record<Priority, number> = { urgent: 30, normal: 20, low: 10 };

/** 높을수록 먼저 돌고 나중에 멈춘다: 긴급(조직이 「긴급 먼저」면 조직 무관 맨 앞) → 우선순위 × 조직 가중치 */
export function score(t: PolicyTeam): number {
  if (t.priority === 'urgent' && t.urgentFirst !== false) return 1e6;
  return BASE[t.priority] * (t.weight ?? 100) / 100;
}

/** 시작·재개 순서: 점수 높은 것 → 오래된 것 */
const before = (a: PolicyTeam, b: PolicyTeam) => score(b) - score(a) || a.createdAt - b.createdAt;

/**
 * 시작·재개할 순서. 「최소 1팀 보장」 조직 중 지금 도는 팀이 없는 조직의 첫 팀을 먼저 세운다(조직마다 하나씩, 그 조직끼리는 점수 순).
 */
export function startOrder(cand: PolicyTeam[], running: PolicyTeam[]): PolicyTeam[] {
  const sorted = [...cand].sort(before);
  const runningOrgs = new Set(running.map((t) => t.org ?? ''));
  const first: PolicyTeam[] = [];
  const seen = new Set<string>();
  for (const t of sorted) {
    const o = t.org ?? '';
    if (t.guarantee === false || runningOrgs.has(o) || seen.has(o)) continue;
    seen.add(o);
    first.push(t);
  }
  // 조직이 하나뿐이면 보장이 의미 없으니 그냥 점수 순
  if (new Set(cand.map((t) => t.org ?? '')).size + runningOrgs.size <= 1) return sorted;
  return [...first, ...sorted.filter((t) => !first.includes(t))];
}

export function slotsFor(zone: Zone, s: EngineSettings): number {
  return zone === 'green' ? s.slotsGreen : zone === 'yellow' ? s.slotsYellow : 0;
}

/** 엔진이 이번 틱에 할 일을 정한다. 부수효과 없음. */
export function decide(i: PolicyInput): Action[] {
  const { s, zone, now } = i;
  const actions: Action[] = [];
  const po = i.teams.filter((t) => !t.standing);
  const running = po.filter((t) => t.state === 'running');
  const enginePaused = po.filter((t) => t.state === 'paused' && (t.pauseKind === 'engine-soft' || t.pauseKind === 'engine-hard'));

  if (zone === 'red') {
    const memHard = i.mem >= s.memHard;
    // 메모리는 정상인데 CPU 만 높고, 그 CPU 를 Hivelane 팀이 거의 안 쓰면(다른 터미널·앱의 부하) 멈춰도 내려가지 않는다 → 새 팀만 막고 유지
    if (i.cores && i.mem <= s.memR && (running.length || enginePaused.length)) {
      const own = running.reduce((a, t) => a + t.cpu, 0) / i.cores;
      if (own < i.cpu * OWN_SHARE_MIN) {
        const out: Action[] = [];
        if (running.length) out.push({ type: 'hold', reason: st('CPU {cpu}% 중 Hivelane 팀 몫 {own}% · 외부 부하라 멈추지 않음(새 팀만 대기)', { cpu: Math.round(i.cpu), own: Math.round(own) }) });
        // 외부 부하 때문에 멈춰 둔 팀도 하나씩 되돌린다(멈춰 봐야 CPU 가 안 내려간다)
        if (enginePaused.length && now - i.lastResumeAt >= s.resumeSec * 1000 && running.length < s.cap) {
          const t = [...enginePaused].sort(before)[0]!;
          out.push({ type: 'resume', teamId: t.id, reason: st('외부 부하(Hivelane 팀 몫 {own}%) · 멈춰도 CPU 가 안 내려가 재개', { own: Math.round(own) }) });
        }
        return out;
      }
    }
    // CPU 만 높고 메모리는 괜찮으면 진행 중인 턴을 끊지 않는다(끊으면 재개 때 테스트를 다시 돌려 다시 99% → 반복).
    // 빨강에서는 무거운 명령 자리가 0(slotsFor)이라 새 jest·vitest·빌드만 줄을 서고, 도는 것이 끝나면 CPU 가 내려간다.
    if (i.mem < s.memR) {
      const out: Action[] = [];
      if (running.length) out.push({ type: 'hold', reason: st('CPU {cpu}% · 진행 중인 턴은 끊지 않고 새 무거운 명령·새 팀만 대기', { cpu: Math.round(i.cpu) }) });
      return out;
    }
    // 1) 강한 멈춤: 빨강이 hardPauseSec 이상 이어졌는데 멈춤 요청 뒤에도 아직 도는 팀
    if (i.redFor >= s.hardPauseSec * 1000) {
      for (const t of running.filter((t) => t.pausePending)) actions.push({ type: 'hardPause', teamId: t.id, reason: st('빨강 {sec}초 지속 · 부드러운 멈춤이 안 끝남', { sec: Math.round(i.redFor / 1000) }) });
    }
    // 2) 부드러운 멈춤: pauseEverySec 마다 하나
    if (now - i.lastPauseAt >= s.pauseEverySec * 1000) {
      const cand = running
        .filter((t) => !t.pausePending && (!t.pinned || memHard))
        .sort((a, b) => score(a) - score(b) || b.cpu + b.rss / 100 - (a.cpu + a.rss / 100) || b.createdAt - a.createdAt)[0];
      if (cand) actions.push({ type: 'pause', teamId: cand.id, reason: st('CPU {cpu}% · 메모리 {mem}% · 우선순위 {priority}', { cpu: Math.round(i.cpu), mem: Math.round(i.mem), priority: cand.priority }) + (cand.pinned ? ` · ${st('메모리 한계로 고정 무시')}` : '') });
    }
    return actions;
  }

  if (zone === 'green') {
    // 멈춘 팀이 있으면 새 팀보다 먼저 재개(초록 resumeSec 유지, resumeSec 마다 하나)
    if (enginePaused.length) {
      if (i.greenFor >= s.resumeSec * 1000 && now - i.lastResumeAt >= s.resumeSec * 1000 && running.length < s.cap) {
        const t = startOrder(enginePaused, running)[0]!;
        actions.push({ type: 'resume', teamId: t.id, reason: st('초록 {sec}초 유지', { sec: Math.round(i.greenFor / 1000) }) });
      }
      return actions;
    }
    let slots = s.cap - running.length;
    const queued = startOrder(po.filter((t) => t.state === 'queued'), running);
    for (const t of queued) {
      if (slots <= 0) break;
      actions.push({ type: 'start', teamId: t.id, reason: st('초록 구간 · 자리 있음') });
      slots--;
    }
  }
  return actions;
}
