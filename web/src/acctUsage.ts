/**
 * 상단 토큰 게이지가 보여 줄 계정 고르기 — 「지금 보고 있는 화면 기준 현재 사용 계정」.
 * 팀 화면이면 그 팀(PM) 계정, 그 밖(총괄·지금 볼 것 등)은 고른 조직의 총괄 계정. 자동 전환 중이면 서버가 바뀐 계정 id 를 준다.
 */
import type { AcctUsageSnap } from '../../shared/types.ts';

export type AcctEntry = AcctUsageSnap['accounts'][number];
export interface AcctPick { acc: AcctEntry; scope: 'team' | 'lead' }

/** 값이 이만큼(분) 넘게 오래되면 「n분 전 기준」 */
export const STALE_MIN = 10;

export function pickAccount(u: AcctUsageSnap | undefined, route: { name: string; id?: string }, org: string): AcctPick | null {
  if (!u) return null;
  const byId = (id: string | undefined) => (id ? u.accounts.find((a) => a.id === id) ?? null : null);
  if (route.name === 'team' && route.id) {
    const a = byId(u.team[route.id]);
    if (a) return { acc: a, scope: 'team' };
  }
  const a = byId(u.lead[org]) ?? byId(Object.values(u.lead)[0]);
  return a ? { acc: a, scope: 'lead' } : null;
}

/** 오래된 값이면 몇 분 전인지(아니면 null) */
export function staleMinutes(takenAt: string | null, now: number): number | null {
  if (!takenAt) return null;
  const m = Math.floor((now - Date.parse(takenAt)) / 60_000);
  return Number.isFinite(m) && m >= STALE_MIN ? m : null;
}

/** 계정마다 지금 쓰는 곳: 총괄(조직 이름) · 팀 이름 */
export function usedWhere(u: AcctUsageSnap, orgs: { id: string; name: string }[], teams: { id: string; name: string }[]): Record<string, { leads: string[]; teams: string[] }> {
  const out: Record<string, { leads: string[]; teams: string[] }> = {};
  const at = (id: string) => (out[id] ??= { leads: [], teams: [] });
  for (const o of orgs) { const id = u.lead[o.id]; if (id) at(id).leads.push(o.name); }
  for (const t of teams) { const id = u.team[t.id]; if (id) at(id).teams.push(t.name); }
  return out;
}

/** 짧은 계정 표시(긴 이름은 자름) */
export const shortName = (name: string, max = 12): string => (name.length > max ? `${name.slice(0, max - 1)}…` : name);

/** 사용량을 못 읽는 이유(읽었으면 null) — 화면은 「모름」 대신 이 이유를 보인다 */
export type UsageReason = 'loading' | 'login' | 'apikey' | 'nodata' | 'error';
export function usageReason(a: AcctEntry): UsageReason | null {
  if (a.available) return null;
  if (a.loggedIn === false) return 'login';
  if (a.method && /api|key|console/i.test(a.method)) return 'apikey';
  if (a.error) return 'error';
  if (!a.takenAt) return 'loading';
  return 'nodata';
}
