/**
 * 조직 「운영 시간」 시각 계산(순수 함수) — 자정 넘김·요일·수동 켜기를 한 곳에서 다룬다.
 * 요일은 「시작하는 날」 기준: 금요일 18:00~07:00 이면 토요일 07:00 까지가 금요일 몫이다. 시간대는 이 맥(서버) 기준.
 */
export interface OpHoursCfg {
  on: boolean;
  /** HH:MM */
  start: string;
  end: string;
  /** 시작하는 요일(0=일 … 6=토) */
  days: number[];
  /** 끝나기 몇 분 전에 마감을 알리나 */
  warnMin: number;
  /** 끝 시각 뒤 몇 분을 더 기다렸다 멈추나 */
  graceMin: number;
  /** 남은 백그라운드 프로세스: 알리기만 / 정리(그 팀 것으로 확인된 것만) */
  procs: 'notify' | 'clean';
}
/** 시간 밖 수동 켜기: once = 다음 시작까지(이어서 정상 운영) · until = 그 시각까지 */
export interface OpOverride { mode: 'once' | 'until'; until: string; at: string }
export interface LeftProc { pid: number; team_id: string; team: string; command: string; /** 이 팀이 띄운 것으로 확인됨(정리 대상) */ sure: boolean; /** 정리 신호를 보냄 */ killed?: boolean }
export type OpPhase = 'off' | 'open' | 'warn' | 'closing' | 'closed';
export interface OpHoursView {
  cfg: OpHoursCfg;
  tz: string;
  phase: OpPhase;
  /** 지금 운영 구간이 끝나는 시각(열려 있을 때) */
  endAt: string | null;
  /** 다음 시작·그 구간의 끝 */
  nextStart: string | null;
  nextEnd: string | null;
  /** 유예가 끝나 멈추는 시각(closing) */
  stopAt: string | null;
  override: OpOverride | null;
  /** 마지막 마감 때 남아 있던 백그라운드 프로세스 */
  left: LeftProc[];
}

export const DEFAULT_OP_HOURS: OpHoursCfg = { on: false, start: '18:00', end: '07:00', days: [0, 1, 2, 3, 4, 5, 6], warnMin: 30, graceMin: 10, procs: 'notify' };
export const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export interface Win { start: number; end: number }

/** now 앞뒤 8일의 운영 구간(이른 것부터) */
export function windowsAround(cfg: Pick<OpHoursCfg, 'start' | 'end' | 'days'>, now: number): Win[] {
  const [sh, sm] = cfg.start.split(':').map(Number) as [number, number];
  const [eh, em] = cfg.end.split(':').map(Number) as [number, number];
  const over = eh * 60 + em <= sh * 60 + sm ? 1 : 0; // 자정 넘김
  const d = new Date(now);
  const out: Win[] = [];
  for (let i = -8; i <= 8; i++) {
    const s = new Date(d.getFullYear(), d.getMonth(), d.getDate() + i, sh, sm);
    if (!cfg.days.includes(new Date(d.getFullYear(), d.getMonth(), d.getDate() + i).getDay())) continue;
    out.push({ start: s.getTime(), end: new Date(d.getFullYear(), d.getMonth(), d.getDate() + i + over, eh, em).getTime() });
  }
  return out;
}

export interface Effective { open: boolean; /** 지금 구간의 시작(정규 구간일 때) */ startAt: number | null; endAt: number | null; nextStart: number | null; nextEnd: number | null }

/** 지금 열려 있나 · 언제 끝나나 · 다음은 언제인가. 수동 켜기가 다음 구간과 맞닿으면 그 구간 끝까지로 이어진다. */
export function effective(cfg: OpHoursCfg, ov: OpOverride | null, now: number): Effective {
  const wins = windowsAround(cfg, now);
  const cur = wins.find((w) => w.start <= now && now < w.end) ?? null;
  const until = ov ? Date.parse(ov.until) : NaN;
  let end = cur?.end ?? null;
  if (until > now) end = Math.max(end ?? 0, until);
  if (end !== null) for (const w of wins) if (w.start > now && w.start <= end && w.end > end) end = w.end;
  const next = wins.find((w) => w.start > now && w.start >= (end ?? 0)) ?? null;
  return { open: end !== null, startAt: cur?.start ?? null, endAt: end, nextStart: next?.start ?? null, nextEnd: next?.end ?? null };
}
