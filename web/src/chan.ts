import type { StateSnapshot, TeamView, WaitCond } from '../../shared/types.ts';
import { t } from './i18n.ts';

/** 채널 상태 점: 일하는 중 · 내 결정 · 멈춤 · 대기열 · 대기 */
export type Dot = 'run' | 'ask' | 'pause' | 'queue' | 'idle';
/** 사람의 답을 기다리는 질문이 걸려 있나(직속 팀은 상태가 「대기」여도 질문이 걸릴 수 있다) */
export const asks = (t: TeamView) => !!t.question && ['waiting_human', 'idle', 'down', 'paused'].includes(t.state) && !leadQuiet(t);
/** 총괄이 맡긴 일의 결과(종료 확인 대기·실패)는 총괄이 전하므로 팀 쪽에서 조르지 않는다(사람만 답할 질문은 그대로) */
export const leadQuiet = (t: TeamView) => !!t.lead_quiet && (t.state === 'failed' || (t.question as { kind?: string } | null)?.kind === 'close');
/** 서버가 만든 승인/거절 선택지(서버 언어에 따라 한국어 또는 영어) */
const hasOpt = (o: string[] | undefined, ko: string, en: string) => !!o && (o.includes(ko) || o.includes(en));
export const hasApprove = (o: string[] | undefined) => hasOpt(o, '승인', 'Approve');
export const isApproval = (o: string[] | undefined) => hasApprove(o) && hasOpt(o, '거절', 'Reject');

export function dotOf(t: TeamView): Dot {
  if (leadQuiet(t)) return 'idle';
  if (asks(t)) return 'ask';
  if (t.state === 'running' || t.state === 'reviving') return 'run';
  if (t.state === 'waiting_human' || t.state === 'failed' || t.state === 'down') return 'ask';
  if (t.state === 'paused') return 'pause';
  if (t.state === 'queued') return 'queue';
  return 'idle';
}
export const DOT_LABEL: Record<Dot, string> = { run: t('일하는 중'), ask: t('내 결정·확인 필요'), pause: t('일시정지'), queue: t('대기열'), idle: t('대기') };
const STAGE = [t('기획'), t('구현'), t('검사'), t('보고')];

/** 다른 팀을 기다리며 쉬는 중(사람 기다림 아님) */
export const onWait = (tm: TeamView) => tm.state === 'paused' && tm.pause_kind === 'deps';
/** AI 계정 로그인이 풀려 기다리는 중(다시 로그인하면 저절로 이어서 함) */
export const onLogin = (tm: TeamView) => tm.state === 'paused' && tm.pause_kind === 'login';
/** 「A · 완료」 「B · PR #12 병합」 */
export const waitOne = (w: { name: string; cond: WaitCond; pr?: number | null }): string => `${w.name} · ${w.cond === 'done' ? t('완료') : w.pr ? t('PR #{n} 병합', { n: w.pr }) : t('PR 병합')}`;
export const waitText = (tm: TeamView): string => (Array.isArray(tm.waiting_on) ? tm.waiting_on : []).map(waitOne).join(', ');

/** 채널 이름 오른쪽에 붙는 짧은 상태 글 */
export function sideNote(tm: TeamView, _now: number): { text: string; cls: string } | null {
  if (asks(tm) || tm.state === 'waiting_human') return { text: hasApprove(tm.question?.options) ? t('승인') : t('결정'), cls: 'b-ask' };
  if (tm.state === 'failed') return { text: t('실패'), cls: 'b-ask' };
  if (tm.state === 'down' || tm.state === 'reviving') return { text: tm.state === 'down' ? t('장애') : t('복구 중'), cls: 'b-ask' };
  if (tm.state === 'running') return { text: tm.lifetime === 'standing' ? t('일하는 중') : `${STAGE[Math.min(tm.stage, 3)]} ${Math.min(tm.stage, 3) + 1}/4`, cls: 't-run' };
  if (onWait(tm)) return { text: t('다른 팀 기다림'), cls: 't-pause' };
  if (onLogin(tm)) return { text: t('로그인 기다림'), cls: 't-pause' };
  if (tm.state === 'paused') return { text: tm.pause_kind === 'hours' ? t('운영 시간 밖') : tm.pause_kind?.startsWith('engine') ? t('멈춤 · 자동 재개 대기') : t('멈춤'), cls: 't-pause' };
  if (tm.state === 'queued') return { text: t('대기열'), cls: 't-muted' };
  return null;
}

export const isStandingCh = (t: TeamView) => t.lifetime === 'standing' && t.state !== 'archived';
export const isActiveTask = (t: TeamView) => t.lifetime === 'task' && !['done', 'archived'].includes(t.state);
export const isDoneTask = (t: TeamView) => t.lifetime === 'task' && t.state === 'done';

/** 「할 일」 수: 내 답이 필요한 것 + 안 읽은 것 */
export function nowCount(snap: StateSnapshot): { need: number; news: number } {
  const live = snap.teams.filter((t) => t.state !== 'archived');
  const need = live.filter((t) => !leadQuiet(t) && (asks(t) || t.state === 'waiting_human' || t.state === 'failed' || t.state === 'down')).length + snap.proposals.filter((p) => p.status === 'pending').length + Object.values(snap.todosByOrg ?? {}).reduce((a, c) => a + (c?.ask ?? 0), 0);
  const news = live.reduce((a, t) => a + (t.unread > 0 && !asks(t) && t.state !== 'waiting_human' ? 1 : 0), 0) + (snap.poUnread > 0 ? 1 : 0);
  return { need, news };
}
