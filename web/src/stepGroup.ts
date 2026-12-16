/** 행동 목록 묶기·시간 — 순수(테스트용). 같은 도구가 연달아 성공한 것은 한 줄로(「파일 읽기 ×4」), 진행 중·실패는 따로. */
import type { TurnStep } from '../../shared/types.ts';

export const stepState = (s: TurnStep): 'run' | 'ok' | 'fail' => (s.end == null ? 'run' : s.ok ? 'ok' : 'fail');
/** 걸린 ms(진행 중이면 지금까지) */
export const stepMs = (s: TurnStep, now: number): number => Math.max(0, ((s.end ? Date.parse(s.end) : now) - Date.parse(s.at)) || 0);
/** 10초 아래는 0.1초 단위 숫자 글(「0.3」) · 그 위는 null(분·초로) */
export const tenths = (ms: number): string | null => (ms < 10_000 ? (Math.round(Math.max(0, ms) / 100) / 10).toFixed(1) : null);

export function groupSteps(steps: TurnStep[]): TurnStep[][] {
  const out: TurnStep[][] = [];
  for (const s of steps) {
    const last = out[out.length - 1];
    const prev = last?.[last.length - 1];
    if (last && prev && prev.tool === s.tool && stepState(prev) === 'ok' && stepState(s) === 'ok') last.push(s);
    else out.push([s]);
  }
  return out;
}
