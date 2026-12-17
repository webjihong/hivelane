/**
 * 입력창 위 고정 영역 — 가운데 알약 하나로 지금 상태를 보여 준다(총괄·팀 공통 디자인).
 * 「생각 중 ··· 5초」(점 애니메이션) · 그 아래 작은 회색 한 줄 「📍 지금 하는 일 · 약 n분 남음」
 * 알약 안 작은 링크: 행동 n ▾ · 대기 n ▾ · 👁 감시 n ▾ — 누르면 아래에 왼쪽 정렬 카드로 펼침.
 * 상태 색: 생각 중(기본) · ⏸ 일시 멈춤(이어서 할 일) · 👁 감시 중(총괄은 쉬는 중).
 */
import { useState } from 'react';
import type { PoQueueView, WatchView } from '../../shared/types.ts';
import { toolLabel } from '../../shared/toolNames.ts';
import { normActivity } from './compat.ts';
import { t } from './i18n.ts';
import { QueueBar, WatchList } from './QueueBar.tsx';
import { act, api, clock, useBox } from './store.ts';
import { dur, stepName, Timeline } from './TurnActivity.tsx';

const first = (s: string) => { const l = s.split('\n').map((x) => x.trim()).find(Boolean) ?? ''; return l.length > 80 ? `${l.slice(0, 79)}…` : l; };

export function PoDock({ busy, activity, queue, watches }: { busy: boolean; activity: unknown; queue?: PoQueueView; watches?: WatchView[] }) {
  const now = useBox(clock);
  const [open, setOpen] = useState<'steps' | 'queue' | 'watch' | null>(null);
  const a = busy ? normActivity(activity) : null;
  const queued = queue?.items.filter((i) => i.state === 'queued') ?? [];
  const resume = queue?.resume ?? null;
  const runW = (watches ?? []).filter((w) => w.status === 'running');
  if (!busy && !queued.length && !resume && !runW.length) return null;
  const tone = busy ? 'run' : resume ? 'pause' : 'watch';
  const toggle = (k: NonNullable<typeof open>) => setOpen((v) => (v === k ? null : k));
  // 지금 하는 일: 총괄이 알린 진행 → 지금 도는 행동 → 마지막 행동
  const p = a?.progress ?? null;
  const running = a ? [...a.steps].reverse().find((s) => s.end == null) : undefined;
  const doing = p?.doing ?? (running ? stepName(running) : a?.steps.length ? stepName(a.steps[a.steps.length - 1]!) : null);
  const icon = p ? '📍' : running ? toolLabel(String(running.tool)).icon : '📍';
  const left = p?.eta_min != null && Number.isFinite(Date.parse(p.at)) ? p.eta_min - (now - Date.parse(p.at)) / 60_000 : null;
  return (
    <div className="dock" role="status" aria-live="polite">
      <div className={`pill ${tone}`}>
        <span className="pill-main">
          {busy ? <>{t('생각 중')}<span className="typing" aria-hidden="true"><span /><span /><span /></span>{a && Number.isFinite(Date.parse(a.since)) && <span className="pill-time">{dur(now - Date.parse(a.since))}</span>}</>
            : resume ? <>⏸ {t('일시 멈춤')}</> : <>👁 {t('감시 {n}개', { n: runW.length })}</>}
        </span>
        {(a?.total ?? 0) > 0 && <button type="button" className="pill-link" aria-expanded={open === 'steps'} onClick={() => toggle('steps')}>{t('행동 {n}', { n: a!.total })} {open === 'steps' ? '▴' : '▾'}</button>}
        {queued.length > 0 && <button type="button" className="pill-link" aria-expanded={open === 'queue'} onClick={() => toggle('queue')}>🕒 {t('대기 {n}', { n: queued.length })} {open === 'queue' ? '▴' : '▾'}</button>}
        {runW.length > 0 && (busy || resume) && <button type="button" className="pill-link" aria-expanded={open === 'watch'} onClick={() => toggle('watch')}>👁 {runW.length} {open === 'watch' ? '▴' : '▾'}</button>}
        {!busy && !resume && runW.length > 0 && <button type="button" className="pill-link" aria-expanded={open === 'watch'} onClick={() => toggle('watch')}>{open === 'watch' ? '▴' : '▾'}</button>}
      </div>
      {busy && doing && (
        <div className="pill-sub"><span aria-hidden="true">{icon}</span> {doing}{left != null && <> · {left > 0.5 ? t('약 {n}분 남음', { n: Math.max(1, Math.round(left)) }) : t('예상보다 늦어짐')}</>}</div>
      )}
      {resume && (
        <div className="pill-sub pause">{t('이어서 할 일: {what}', { what: first(resume.doing || resume.text) })} · <button type="button" className="pill-link" onClick={() => void act(() => api('/api/po/queue-resume/skip', 'POST', {}), t('멈췄던 일은 이어서 하지 않습니다'))}>{t('이어서 하지 않기')}</button></div>
      )}
      {open === 'steps' && a && <div className="dock-card"><Timeline steps={a.steps} now={now} total={a.total} /></div>}
      {open === 'queue' && queued.length > 0 && <div className="dock-card"><QueueBar q={queue} busy={busy} bare /></div>}
      {open === 'watch' && runW.length > 0 && <div className="dock-card"><WatchList ws={watches} /></div>}
    </div>
  );
}

/** 팀 화면: PM 이 일하는 중이면 같은 알약(지금 하는 일 한 줄) */
export function TeamDock({ note }: { note: string | null | undefined }) {
  return (
    <div className="dock" role="status" aria-live="polite">
      <div className="pill run"><span className="pill-main">{t('PM 일하는 중')}<span className="typing" aria-hidden="true"><span /><span /><span /></span></span></div>
      {note && <div className="pill-sub">📍 {note}</div>}
    </div>
  );
}
