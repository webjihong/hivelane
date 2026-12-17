/**
 * 입력창 위 「생각 중」 — 기존 Hivelane 디자인 요소만 쓴다(새 모양·알약·강한 테두리 없음).
 * A(기본): 컨테이너 없이 가운데 작은 회색 글자 「생각 중 · 1분 56초」 + 기존 점 애니메이션,
 *          아래 더 작은 글자 「📍 지금 하는 일 · 약 n분 남음」, 같은 줄 오른쪽에 기존 링크 「행동 6 · 대기 1 · 감시 2」.
 *          생각 중에는 입력창 윗선이 강조색 얇은 진행 줄로 은은하게 움직인다(chat-f.working).
 * B: 대화 마지막 자리에 총괄 말풍선과 같은 모양의 「입력 중」 말풍선(점 3개 + 작은 지금 하는 일 줄) — 메신저식.
 * 고르기: localStorage hl.dock.style = 'a' | 'b'.
 * 펼친 타임라인·대기열·감시는 기존 카드(.panel) 스타일. 상태 색(⏸ 주황·👁 감시)은 글자색·작은 점으로만.
 */
import { useState } from 'react';
import type { PoQueueView, WatchView } from '../../shared/types.ts';
import { normActivity } from './compat.ts';
import { t } from './i18n.ts';
import { QueueBar, WatchList } from './QueueBar.tsx';
import { act, api, clock, useBox } from './store.ts';
import { dur, stepName, Timeline } from './TurnActivity.tsx';

export type DockStyle = 'a' | 'b';
export const dockStyle = (): DockStyle => { try { return localStorage.getItem('hl.dock.style') === 'b' ? 'b' : 'a'; } catch { return 'a'; } };

const first = (s: string) => { const l = s.split('\n').map((x) => x.trim()).find(Boolean) ?? ''; return l.length > 80 ? `${l.slice(0, 79)}…` : l; };
const Dots = () => <span className="typing" aria-hidden="true"><span /><span /><span /></span>;

export function PoDock({ busy, activity, queue, watches }: { busy: boolean; activity: unknown; queue?: PoQueueView; watches?: WatchView[] }) {
  const now = useBox(clock);
  const [open, setOpen] = useState<'steps' | 'queue' | 'watch' | null>(null);
  const style = dockStyle();
  const a = busy ? normActivity(activity) : null;
  const queued = queue?.items.filter((i) => i.state === 'queued') ?? [];
  const resume = queue?.resume ?? null;
  const runW = (watches ?? []).filter((w) => w.status === 'running');
  if (!busy && !queued.length && !resume && !runW.length) return null;
  const toggle = (k: NonNullable<typeof open>) => setOpen((v) => (v === k ? null : k));
  const p = a?.progress ?? null;
  const running = a ? [...a.steps].reverse().find((s) => s.end == null) : undefined;
  const doing = p?.doing ?? (running ? stepName(running) : a?.steps.length ? stepName(a.steps[a.steps.length - 1]!) : null);
  const left = p?.eta_min != null && Number.isFinite(Date.parse(p.at)) ? p.eta_min - (now - Date.parse(p.at)) / 60_000 : null;
  const since = a && Number.isFinite(Date.parse(a.since)) ? dur(now - Date.parse(a.since)) : null;

  const head = busy
    ? <>{t('생각 중')}<Dots />{since && <span className="dk-time">· {since}</span>}</>
    : resume ? <><i className="dk-dot pause" aria-hidden="true" />{t('일시 멈춤')}</> : <><i className="dk-dot watch" aria-hidden="true" />{t('감시 {n}개', { n: runW.length })}</>;
  const sub = busy && doing
    ? <>📍 {doing}{left != null && <> · {left > 0.5 ? t('약 {n}분 남음', { n: Math.max(1, Math.round(left)) }) : t('예상보다 늦어짐')}</>}</>
    : resume ? <span className="dk-pause">{t('이어서 할 일: {what}', { what: first(resume.doing || resume.text) })} · <button type="button" className="ta-link" onClick={() => void act(() => api('/api/po/queue-resume/skip', 'POST', {}), t('멈췄던 일은 이어서 하지 않습니다'))}>{t('이어서 하지 않기')}</button></span> : null;
  // 펼칠 수 있는 링크: ▾/▴ · 툴팁 · 펼치면 강조색 · 키보드(Tab·Enter) · aria-expanded — 0개면 링크도 없음
  const steps = a?.steps.length ?? 0;
  const Link = ({ k, label, tip, dot }: { k: NonNullable<typeof open>; label: string; tip: string; dot?: boolean }) => (
    <button type="button" className={`ta-link dk-link${open === k ? ' on' : ''}`} aria-expanded={open === k} title={open === k ? t('눌러서 접기') : tip} onClick={() => toggle(k)}>
      {dot && <i className="dk-dot watch" aria-hidden="true" />}{label}<span className="dk-caret" aria-hidden="true">{open === k ? '▴' : '▾'}</span>
    </button>
  );
  const links = [
    steps > 0 && <Link key="s" k="steps" label={t('행동 {n}', { n: a!.total })} tip={t('눌러서 행동 목록 펼치기')} />,
    queued.length > 0 && <Link key="q" k="queue" label={t('대기 {n}', { n: queued.length })} tip={t('눌러서 대기 메시지 펼치기')} />,
    runW.length > 0 && <Link key="w" k="watch" label={t('감시 {n}', { n: runW.length })} tip={t('눌러서 감시 목록 펼치기')} dot />,
  ].filter(Boolean);
  const linkRow = links.length > 0 && <span className="dk-links">{links.flatMap((l, j) => (j ? [<span key={`d${j}`} className="dk-sep">·</span>, l] : [l]))}</span>;
  const cards = (
    <>
      {open === 'steps' && a && steps > 0 && <div className="panel dk-card"><Timeline steps={a.steps} now={now} total={a.total} /></div>}
      {open === 'queue' && queued.length > 0 && <div className="panel dk-card"><QueueBar q={queue} busy={busy} bare /></div>}
      {open === 'watch' && runW.length > 0 && <div className="panel dk-card"><WatchList ws={watches} /></div>}
    </>
  );

  if (style === 'b') {
    // B: 총괄 말풍선과 같은 모양의 「입력 중」 말풍선
    return (
      <div className="dock dock-b" role="status" aria-live="polite">
        <div className="c po dk-bubble">
          <div className="dk-bh">{head}{linkRow}</div>
          {sub && <div className="dk-sub">{sub}</div>}
        </div>
        {cards}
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
      {sub && <div className="dk-sub">{sub}</div>}
      {cards}
    </div>
  );
}

/** 팀 화면: PM 이 일하는 중이면 같은 모양 */
export function TeamDock({ note }: { note: string | null | undefined }) {
  if (dockStyle() === 'b') {
    return <div className="dock dock-b" role="status" aria-live="polite"><div className="c po dk-bubble"><div className="dk-bh">{t('PM 일하는 중')}<Dots /></div>{note && <div className="dk-sub">📍 {note}</div>}</div></div>;
  }
  return (
    <div className="dock dock-a" role="status" aria-live="polite">
      <div className="dk-row"><span /><span className="dk-head">{t('PM 일하는 중')}<Dots /></span><span /></div>
      {note && <div className="dk-sub">📍 {note}</div>}
    </div>
  );
}
