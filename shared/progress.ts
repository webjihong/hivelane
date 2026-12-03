/**
 * 진행률(0~100) 계산 — 서버·화면 공통(순수 함수).
 * 1) 계획 단계(set_plan)를 단계별 AI 예상 분으로 가중한 완료 비율
 * 2) 진행 중 단계 안은 「일한 시간(사람 기다림·멈춤 제외)」/그 단계 예상으로 보간하되 단계의 90% 에서 멈춤
 * 3) PM 의 report_progress 보정값은 하한으로만 쓴다
 * 4) 표시 값은 줄지 않는다(단조 증가) · 끝나기 전엔 99 를 넘지 않는다 · 완료면 100
 * 사람 기다림·멈춤 동안은 일한 시간이 늘지 않으니 보간도 저절로 멈춘다.
 */
export interface ProgStep { text: string; done: boolean; est_min: number | null; /** 이 단계가 「지금 단계」가 됐을 때의 일한 시간(ms) */ act_start: number | null }
/** run 일하는 중 · wait 사람 기다림(질문·승인) · paused 멈춤·장애 · queued 대기열 · done 끝 */
export type ProgPhase = 'run' | 'wait' | 'paused' | 'queued' | 'done';
export interface ProgInput { steps: ProgStep[]; activeMs: number; shown: number; reported: number | null; phase: ProgPhase }
export interface ProgOut { pct: number; current: number | null; remainingMin: number | null; estTotalMin: number | null }

export const STEP_CAP = 0.9;
export const MAX_BEFORE_DONE = 99;
/** 예상이 하나도 없을 때 단계 보간에 쓰는 명목 분 */
export const NOMINAL_STEP_MIN = 5;
/** 이 이상(AI 예상 또는 실제로 일한 분)이면 진행률을 보여 준다 */
export const SHOW_MIN = 10;

const pos = (n: number | null | undefined): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;

export function computeProgress(i: ProgInput): ProgOut {
  const steps = i.steps;
  const known = steps.map((s) => s.est_min).filter(pos);
  const estTotalMin = known.length ? steps.reduce((a, s) => a + (pos(s.est_min) ? s.est_min : known.reduce((x, y) => x + y, 0) / known.length), 0) : null;
  if (i.phase === 'done') return { pct: 100, current: null, remainingMin: 0, estTotalMin };
  const floor = Math.max(i.shown || 0, i.reported ?? 0);
  if (!steps.length) return { pct: Math.min(MAX_BEFORE_DONE, Math.round(floor)), current: null, remainingMin: null, estTotalMin: null };
  const avg = known.length ? known.reduce((a, b) => a + b, 0) / known.length : NOMINAL_STEP_MIN;
  const w = steps.map((s) => (pos(s.est_min) ? s.est_min : avg));
  const total = w.reduce((a, b) => a + b, 0);
  const doneW = steps.reduce((a, s, k) => a + (s.done ? w[k]! : 0), 0);
  const cur = steps.findIndex((s) => !s.done);
  let inStep = 0;
  let elapsedMin = 0;
  if (cur >= 0) {
    const start = steps[cur]!.act_start ?? i.activeMs;
    elapsedMin = Math.max(0, (i.activeMs - start) / 60_000);
    inStep = Math.min(STEP_CAP, elapsedMin / w[cur]!);
  }
  const raw = ((doneW + inStep * (cur >= 0 ? w[cur]! : 0)) / total) * 100;
  const pct = Math.min(MAX_BEFORE_DONE, Math.max(floor, Math.round(raw)));
  let remainingMin: number | null = null;
  if (known.length) {
    const left = steps.reduce((a, s, k) => a + (s.done ? 0 : w[k]!), 0) - (cur >= 0 ? Math.min(elapsedMin, w[cur]! * STEP_CAP) : 0);
    remainingMin = Math.max(cur >= 0 ? 1 : 0, Math.round(left));
  }
  return { pct, current: cur >= 0 ? cur : null, remainingMin, estTotalMin: estTotalMin == null ? null : Math.round(estTotalMin) };
}

/** 진행률을 보여 줄 만한 일인가: AI 예상 10분 이상이거나, 예상이 없어도 실제로 10분 넘게 일했으면 */
export function progressWorthy(estTotalMin: number | null, activeMs: number): boolean {
  return (estTotalMin ?? 0) >= SHOW_MIN || activeMs >= SHOW_MIN * 60_000;
}

/** 「(AI ~5분)」「~12분」「약 3분」 같은 표기에서 분을 읽는다(set_plan 에 est_min 을 안 줬을 때) */
export function parseEstMin(text: string): number | null {
  const m = text.match(/(?:AI\s*)?[~약≈]\s*(\d+(?:\.\d+)?)\s*(?:분|min)/i) ?? text.match(/\(\s*(?:AI\s*)?(\d+(?:\.\d+)?)\s*(?:분|min)\s*\)/i);
  return m ? Number(m[1]) : null;
}
