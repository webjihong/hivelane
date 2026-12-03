/**
 * 알림 라우팅 — 「지시한 쪽이 알린다」.
 * - 총괄이 맡긴 일의 완료·답: 총괄 알림만(팀 알림은 보내지 않고 「대신 알림」으로 대기). 총괄이 정해진 시간 안에 전하지 않으면 팀 알림을 대신 보낸다.
 * - 사용자가 팀 채널에서 직접 시킨 일: 팀 알림만.
 * - 사람만 답할 것(명령 승인·임시 권한·예산): 팀 알림만(그 카드로 바로).
 * - 실패·멈춤·자원 문제: 총괄 알림만.
 */
import { st } from '../i18n.ts';
import type { Store } from '../store.ts';
import type { Notice, Notifier } from './index.ts';

const KEY = 'notify:fallback';
export interface FallbackEntry { team_id: string; at: number; notice: Notice }

/** 이번 일을 총괄이 맡겼는가(마지막으로 지시한 쪽). 업무 팀은 제안에서 시작했으면 총괄 */
export function leadOwned(lifetime: string, askerFrom: string): boolean {
  return askerFrom === 'PO' || (lifetime !== 'standing' && askerFrom !== '사용자');
}

/** 총괄 이름으로 보내는 알림(실패·멈춤·장애 등). 조직이 여럿이면 조직 이름을 붙인다 */
export function leadNotify(store: Store, notifier: Notifier, orgId: string | null | undefined, n: Notice): void {
  const org = store.getOrg(orgId ?? 'o-default');
  const multi = store.listOrgs().length > 1;
  const title = `${multi ? `[${org?.name ?? ''}] ` : ''}${st('총괄 · {title}', { title: n.title })}`;
  void notifier.send({ ...n, title, scope: n.scope ?? 'po' });
}

/** 총괄이 맡긴 일의 팀 알림을 보내지 않고 대기시킨다(총괄이 전하면 지워진다) */
export function queueFallback(store: Store, teamId: string, notice: Notice, now = Date.now()): void {
  const list = store.getKv<FallbackEntry[]>(KEY, []).filter((e) => e.team_id !== teamId);
  list.push({ team_id: teamId, at: now, notice });
  store.setKv(KEY, list);
}

/** 총괄이 이 팀들의 결과를 사용자에게 알렸다 → 대신 알림 취소 */
export function clearFallback(store: Store, teamIds: (string | null | undefined)[]): void {
  const ids = new Set(teamIds.filter(Boolean));
  if (!ids.size) return;
  const list = store.getKv<FallbackEntry[]>(KEY, []);
  const next = list.filter((e) => !ids.has(e.team_id));
  if (next.length !== list.length) store.setKv(KEY, next);
}

export function pendingFallbacks(store: Store): FallbackEntry[] { return store.getKv<FallbackEntry[]>(KEY, []); }

/** 정해진 시간(분)이 지나도록 총괄이 전하지 않은 팀 알림을 대신 보낸다 */
export function flushFallbacks(store: Store, notifier: Notifier | undefined, now = Date.now()): number {
  const list = store.getKv<FallbackEntry[]>(KEY, []);
  if (!list.length) return 0;
  const min = store.getSettings().leadNotifyFallbackMin ?? 5;
  const due = list.filter((e) => now - e.at >= min * 60_000);
  if (!due.length) return 0;
  // 대신 알림이 나간 팀은 화면에도 예전처럼 표시(안 읽음·지금 볼 것)
  for (const e of due) { void notifier?.send(e.notice); store.setKv(`unread:force:${e.team_id}`, true); }
  store.setKv(KEY, list.filter((e) => !due.includes(e)));
  return due.length;
}
