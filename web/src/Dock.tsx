/**
 * 입력창 위 「생각 중」 — 기존 Hivelane 디자인 요소만 쓴다(새 모양·알약·강한 테두리 없음).
 * A(기본): 컨테이너 없이 가운데 작은 회색 글자 「생각 중 · 1분 56초」 + 기존 점 애니메이션,
 *          아래 한 줄 = 지금 상태(▶ 도구 진행 중 · 💭 다음 단계 생각 중 · ⏳ 허락/차례/백그라운드 기다림).
 *          총괄이 report_progress 로 알린 글이 있으면 📍 그 글을 위에, 상태는 아래 더 작은 줄로.
 *          같은 줄 오른쪽 링크 「행동 6 · 감시 2 ▴」 = 아래 카드 접기/펴기(기본 펼침 · 고른 것은 기억).
 *          카드 하나에 왼쪽 「행동」 타임라인, 오른쪽 「감시」·「대기」 — 없는 쪽은 숨기고 있는 쪽이 전체 폭, 좁은 화면은 위아래.
 * B: 대화 마지막 자리에 총괄 말풍선과 같은 모양의 「입력 중」 말풍선 — 메신저식.
 * 고르기: localStorage hl.dock.style = 'a' | 'b'.
 */
import { useState } from 'react';
import type { AgentPhase, McpApprovalView, PoQueueView, TurnStep, WatchView } from '../../shared/types.ts';
import { normActivity } from './compat.ts';
import { t } from './i18n.ts';
import { QueueBar, WatchList } from './QueueBar.tsx';
import { act, api, clock, useBox } from './store.ts';
import { dur, stepName, Timeline } from './TurnActivity.tsx';
import { statusOf, type Status } from './phase.ts';
import { BgTasks, bgList } from './Background.tsx';

export type DockStyle = 'a' | 'b';
export const dockStyle = (): DockStyle => { try { return localStorage.getItem('hl.dock.style') === 'b' ? 'b' : 'a'; } catch { return 'a'; } };

/** 행동·감시 카드 펼침(기본 펼침 · 사용자가 접으면 기억) */
const OPEN_KEY = 'hl.dock.open';
const readOpen = (): boolean => { try { return localStorage.getItem(OPEN_KEY) !== '0'; } catch { return true; } };
const saveOpen = (v: boolean) => { try { localStorage.setItem(OPEN_KEY, v ? '1' : '0'); } catch { /* 저장 못 해도 동작 */ } };

const first = (s: string) => { const l = s.split('\n').map((x) => x.trim()).find(Boolean) ?? ''; return l.length > 80 ? `${l.slice(0, 79)}…` : l; };
const Dots = () => <span className="typing" aria-hidden="true"><span /><span /><span /></span>;

/** 허락 카드로 이동(대화 안 카드 단추) */
function toCard(id: string) {
  const el = document.querySelector(`[data-mcp="${CSS.escape(id)}"]`) ?? document.querySelector('.mc-batch');
  el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  if (el instanceof HTMLElement) el.focus({ preventScroll: true });
}

/** 상태 한 줄 글(아이콘 포함) */
export function StatusLine({ s, now }: { s: Status; now: number }) {
  const ago = s.since != null ? dur(now - s.since) : null;
  let body: React.ReactNode;
  switch (s.kind) {
    case 'approval':
      body = <>{t('허락 기다림: {what}', { what: s.title })} — <button type="button" className="ta-link" onClick={() => toCard(s.approvalId!)}>{t('눌러서 카드로')}</button></>;
      break;
    case 'heavy': body = <>{t('차례 기다림(무거운 명령)')}{s.n ? ` · ${t('{n}번째', { n: s.n })}` : ''}{ago ? ` · ${ago}` : ''}</>; break;
    case 'finishing': body = <>{t('답을 받았고 마무리 기다리는 중')}{ago ? ` · ${ago}` : ''}{s.slow && <span className="dk-slow"> · {t('곧 받은 답으로 마무리합니다')}</span>}</>; break;
    case 'background': body = <>{s.n ? t('백그라운드 작업 {n}개 끝나기 기다림', { n: s.n }) : t('백그라운드 작업 끝나기 기다림')}{ago ? ` · ${ago}` : ''}</>; break;
    case 'tool': body = <>{s.title || t('도구 실행')} · {t('진행 중 {time}', { time: ago ?? '…' })}</>; break;
    default: body = <>{s.after && ago ? t('다음 단계 생각 중 · 마지막 행동 끝난 지 {time}', { time: ago }) : t('다음 단계 생각 중')}{s.slow && <span className="dk-slow"> · {t('응답이 오래 걸립니다')}</span>}</>;
  }
  return <span className={`dk-st dk-st-${s.kind}`}><span aria-hidden="true">{s.icon}</span> {body}</span>;
}

export function PoDock({ busy, activity, queue, watches, approvals, background }: { busy: boolean; activity: unknown; queue?: PoQueueView; watches?: WatchView[]; background?: unknown; approvals?: McpApprovalView[] }) {
  const now = useBox(clock);
  const [open, setOpenS] = useState(readOpen);
  const setOpen = (v: boolean) => { setOpenS(v); saveOpen(v); };
  const style = dockStyle();
  const a = busy ? normActivity(activity) : null;
  const queued = queue?.items.filter((i) => i.state === 'queued') ?? [];
  const resume = queue?.resume ?? null;
  const runW = (watches ?? []).filter((w) => w.status === 'running');
  const bg = bgList(background);
  if (!busy && !queued.length && !resume && !runW.length && !bg.length) return null;
  const p = a?.progress ?? null;
  const left = p?.eta_min != null && Number.isFinite(Date.parse(p.at)) ? p.eta_min - (now - Date.parse(p.at)) / 60_000 : null;
  const since = a && Number.isFinite(Date.parse(a.since)) ? dur(now - Date.parse(a.since)) : null;
  const status = busy ? statusOf({ phase: (a as { phase?: AgentPhase | null } | null)?.phase ?? null, steps: a?.steps ?? [], approvals: approvals ?? [], turnSince: a?.since ?? null, now, stepName: (s: TurnStep) => stepName(s) }) : null;

  const head = busy
    ? <>{t('생각 중')}<Dots />{since && <span className="dk-time">· {since}</span>}</>
    : resume ? <><i className="dk-dot pause" aria-hidden="true" />{t('일시 멈춤')}</> : bg.length ? <><span aria-hidden="true">✅</span> {t('답변 완료 · 뒤에서 도는 작업 {n}개', { n: bg.length })}</> : <><i className="dk-dot watch" aria-hidden="true" />{t('감시 {n}개', { n: runW.length })}</>;
  // 위 줄: 총괄이 알린 글(있으면) · 아래 줄: 지금 상태
  const subs = busy
    ? [
      p && <div key="p" className="dk-sub">📍 {p.doing}{left != null && <> · {left > 0.5 ? t('약 {n}분 남음', { n: Math.max(1, Math.round(left)) }) : t('예상보다 늦어짐')}</>}</div>,
      status && <div key="s" className={`dk-sub${p ? ' dk-sub2' : ''}`}><StatusLine s={status} now={now} /></div>,
    ]
    : resume ? [<div key="r" className="dk-sub"><span className="dk-pause">{t('이어서 할 일: {what}', { what: first(resume.doing || resume.text) })} · <button type="button" className="ta-link" onClick={() => void act(() => api('/api/po/queue-resume/skip', 'POST', {}), t('멈췄던 일은 이어서 하지 않습니다'))}>{t('이어서 하지 않기')}</button></span></div>] : [];
  const steps = a?.steps.length ?? 0;
  const parts = [steps > 0 && t('행동 {n}', { n: a!.total }), queued.length > 0 && t('대기 {n}', { n: queued.length }), runW.length > 0 && t('감시 {n}', { n: runW.length }), bg.length > 0 && t('뒤에서 {n}', { n: bg.length })].filter(Boolean) as string[];
  const linkRow = parts.length > 0 && (
    <span className="dk-links">
      <button type="button" className={`ta-link dk-link${open ? ' on' : ''}`} aria-expanded={open} title={open ? t('눌러서 접기') : t('눌러서 펼치기')} onClick={() => setOpen(!open)}>
        {runW.length > 0 && <i className="dk-dot watch" aria-hidden="true" />}{parts.join(' · ')}<span className="dk-caret" aria-hidden="true">{open ? '▴' : '▾'}</span>
      </button>
    </span>
  );
  // 카드 하나: 왼쪽 행동 · 오른쪽 감시·대기(없는 쪽은 그리지 않음 → 있는 쪽이 전체 폭)
  const side = (queued.length > 0 || runW.length > 0 || bg.length > 0) && (
    <div className="dk-col dk-side">
      {bg.length > 0 && <section><div className="dk-ct">{t('뒤에서 도는 작업')}</div><BgTasks tasks={bg} now={now} stopUrl={(id) => `/api/po/background/${encodeURIComponent(id)}/stop`} /></section>}
      {runW.length > 0 && <section><div className="dk-ct">{t('감시')}</div><WatchList ws={watches} /></section>}
      {queued.length > 0 && <section><div className="dk-ct">{t('대기')}</div><QueueBar q={queue} busy={busy} bare /></section>}
    </div>
  );
  const card = open && parts.length > 0 && (
    <div className={`panel dk-card dk-split${steps > 0 && side ? ' two' : ''}`}>
      {steps > 0 && a && <div className="dk-col"><div className="dk-ct">{t('행동')}</div><Timeline steps={a.steps} now={now} total={a.total} /></div>}
      {side}
    </div>
  );

  if (style === 'b') {
    return (
      <div className="dock dock-b" role="status" aria-live="polite">
        <div className="c po dk-bubble">
          <div className="dk-bh">{head}{linkRow}</div>
          {subs}
        </div>
        {card}
      </div>
    );
  }
  return (
    <div className="dock dock-a" role="status" aria-live="polite">
      <div className="dk-row">
        <span />
        <span className={`dk-head${resume && !busy ? ' pause' : ''}`}>{head}</span>
        {linkRow || <span />}
      </div>
      {subs}
      {card}
    </div>
  );
}

/** 팀 화면: PM 이 일하는 중이면 같은 모양(상태 한 줄 — PM 의 지금 상태 · 이 팀 허락 카드) */
export function TeamDock({ note, phase, approvals }: { note: string | null | undefined; phase?: AgentPhase | null; approvals?: McpApprovalView[] }) {
  const now = useBox(clock);
  // 옛 서버(phase 없음)는 예전처럼 PM 의 지금 단계 글
  const status = phase || approvals?.length ? statusOf({ phase: phase ?? null, approvals: approvals ?? [], now }) : null;
  const sub = status ? <div className="dk-sub"><StatusLine s={status.kind === 'tool' && !status.title && note ? { ...status, title: note } : status} now={now} /></div> : note ? <div className="dk-sub">📍 {note}</div> : null;
  if (dockStyle() === 'b') {
    return <div className="dock dock-b" role="status" aria-live="polite"><div className="c po dk-bubble"><div className="dk-bh">{t('PM 일하는 중')}<Dots /></div>{sub}</div></div>;
  }
  return (
    <div className="dock dock-a" role="status" aria-live="polite">
      <div className="dk-row"><span /><span className="dk-head">{t('PM 일하는 중')}<Dots /></span><span /></div>
      {sub}
    </div>
  );
}

/** 팀 화면: 뒤에서 도는 작업(일하는 중이면 끝나기를 기다리고, 보고를 마쳤으면 그대로 돈다) */
export function TeamBackground({ id, tasks }: { id: string; tasks: unknown }) {
  const now = useBox(clock);
  const n = bgList(tasks).length;
  if (!n) return null;
  return <div className="dock dock-a"><div className="panel dk-card"><div className="dk-ct">{t('뒤에서 도는 작업')} {n}</div><BgTasks tasks={tasks} now={now} stopUrl={(x) => `/api/teams/${encodeURIComponent(id)}/background/${encodeURIComponent(x)}/stop`} /></div></div>;
}
