/**
 * 서버 데이터는 늘 방어적으로 읽는다 — 화면만 새로 빌드되고 서버는 재시작 전이면(옛 서버) 새 필드가 없거나 모양이 다르다.
 * 여기 함수는 어떤 값이 와도 던지지 않고, 모르면 빈 값·null 을 돌려준다.
 */
import { API_VERSION } from '../../shared/apiVersion.ts';
import type { PoActivity, StateSnapshot, TurnActivity, TurnStep } from '../../shared/types.ts';

const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** 서버가 알려 준 데이터 모양 버전(없으면 1 = 옛 서버) */
export function serverApi(snap: Pick<StateSnapshot, 'api'> | null | undefined): number { return num(snap?.api) ?? 1; }
/** 화면이 서버보다 새로움 → 서버 재시작 필요 */
export function needsRestart(snap: Pick<StateSnapshot, 'api'> | null | undefined): boolean { return serverApi(snap) < API_VERSION; }
/** 이 기능에 필요한 데이터 모양을 서버가 보내는가 */
export const apiAtLeast = (snap: Pick<StateSnapshot, 'api'> | null | undefined, v: number): boolean => serverApi(snap) >= v;

/** 이 조직이 배운 것의 수와 공통 수. 옛 서버(전체 합만 줌)면 null → 수를 쓰지 않는다 */
export function knowledgeOf(snap: Pick<StateSnapshot, 'knowledge'> | null | undefined, org: string): { n: number; common: number } | null {
  const k = obj(snap?.knowledge);
  const by = obj(k?.byOrg);
  return by ? { n: num(by[org]) ?? 0, common: num(k?.common) ?? 0 } : null;
}

/** 행동 목록: 배열이 아니면 빈 배열, 이상한 항목은 뺀다 */
export function normSteps(v: unknown): TurnStep[] {
  if (!Array.isArray(v)) return [];
  const out: TurnStep[] = [];
  for (const x of v) {
    const o = obj(x);
    const tool = str(o?.tool);
    const at = str(o?.at);
    if (!o || !tool || !at) continue;
    // 옛 서버(4 전)는 제목·원문·오류가 없다 → null(화면은 도구 이름으로)
    out.push({ tool, at, end: str(o.end), ok: typeof o.ok === 'boolean' ? o.ok : null, title: str(o.title), detail: str(o.detail), err: str(o.err) });
  }
  return out;
}

/** 일하는 중인 총괄 상태: since 가 없으면 null(카드는 기본 「생각 중」만) */
export function normActivity(v: unknown): PoActivity | null {
  const o = obj(v);
  const since = str(o?.since);
  if (!o || !since) return null;
  const p = obj(o.progress);
  const doing = str(p?.doing);
  const steps = normSteps(o.steps);
  return {
    since,
    progress: p && doing ? { doing, eta_min: num(p.eta_min), at: str(p.at) ?? since } : null,
    step: str(o.step),
    steps,
    total: num(o.total) ?? steps.length,
  };
}

/** 끝난 턴 요약: 개수·시간이 없으면 null */
export function normTurnActivity(v: unknown): TurnActivity | null {
  const o = obj(v);
  if (!o) return null;
  const steps = normSteps(o.steps);
  const count = num(o.count) ?? steps.length;
  const ms = num(o.ms);
  if (!count || ms == null) return null;
  return { count, ms, steps };
}
