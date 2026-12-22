import { useEffect, useState } from 'react';
import { DEFAULT_OP_HOURS, type OpHoursCfg, type OpHoursView } from '../../shared/opHours.ts';
import type { OrgView, StateSnapshot, TeamView } from '../../shared/types.ts';
import { t } from './i18n.ts';
import { act, api, refreshState } from './store.ts';

const DAYS = [t('일@요일'), t('월@요일'), t('화@요일'), t('수@요일'), t('목@요일'), t('금@요일'), t('토@요일')];
/** 오늘이면 시각만, 아니면 날짜까지 */
export function whenText(iso: string | null | undefined, now = new Date()): string {
  if (!iso) return '-';
  const d = new Date(iso);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return d.toDateString() === now.toDateString() ? hm : `${d.getMonth() + 1}/${d.getDate()}(${DAYS[d.getDay()]}) ${hm}`;
}

const over = (org: string, body: Record<string, unknown>, msg: string) => act(async () => { await api(`/api/orgs/${org}/hours/override`, 'POST', body); await refreshState(); }, msg);

/** 다음에 오는 HH:MM(지났으면 내일) */
export function nextClock(hhmm: string, now = new Date()): Date {
  const [h, m] = hhmm.split(':').map(Number) as [number, number];
  const d = new Date(now); d.setHours(h, m, 0, 0);
  if (d.getTime() <= now.getTime()) d.setDate(d.getDate() + 1);
  return d;
}

function UntilPick({ org, label }: { org: string; label: string }) {
  const [v, setV] = useState('');
  return (
    <span className="oh-until">
      <input type="time" value={v} onChange={(e) => setV(e.target.value)} aria-label={t('몇 시까지 켤지')} />
      <button className="btn" type="button" disabled={!v} onClick={() => { const d = nextClock(v); void over(org, { mode: 'until', until: d.toISOString() }, t('{t}까지 켭니다', { t: whenText(d.toISOString()) })); }}>{label}</button>
    </span>
  );
}

const statusText = (v: OpHoursView): string => {
  switch (v.phase) {
    case 'off': return t('꺼짐 · 팀이 시간과 상관없이 일합니다');
    case 'open': return t('운영 중 · {t}에 끝', { t: whenText(v.endAt) });
    case 'warn': return t('곧 끝남 · {t}에 끝(팀이 마무리하는 중)', { t: whenText(v.endAt) });
    case 'closing': return v.stopAt ? t('끝 시각 지남 · {t}에 멈춤', { t: whenText(v.stopAt) }) : t('끝 시각 지남 · 곧 멈춤');
    default: return t('운영 시간 밖 · 다음 시작 {t}', { t: whenText(v.nextStart) });
  }
};

/** 화면 위 한 줄: 운영 시간을 켠 조직만 — 지금 상태·다음 시각 · 수동 켜기 */
export function HoursBar({ full, org }: { full: StateSnapshot; org: string }) {
  const v = full.hoursByOrg?.[org];
  if (!v || v.phase === 'off') return null;
  const shut = v.phase === 'closed' || v.phase === 'closing';
  return (
    <div className={`oh-bar ${v.phase}`} role="status">
      <b><span aria-hidden="true">{shut ? '🌙' : '🕒'}</span> {statusText(v)}</b>
      {v.override && !shut && <span className="muted">{v.override.mode === 'once' ? t('이번만 켬') : t('{t}까지 켬', { t: whenText(v.override.until) })}</span>}
      {!shut && v.nextStart && <span className="muted oh-next">{t('다음 시작 {t}', { t: whenText(v.nextStart) })}</span>}
      <span className="oh-acts">
        {shut && v.nextStart && <button className="btn" type="button" title={t('다음 시작 시각까지 켜고, 그 뒤엔 정한 시간대로')} onClick={() => void over(org, { mode: 'once' }, t('이번만 켰습니다'))}>{t('이번만 켜기')}</button>}
        {(shut || v.phase === 'warn') && <UntilPick org={org} label={shut ? t('까지 켜기') : t('까지 연장')} />}
        {v.override && !shut && <button className="btn" type="button" onClick={() => void over(org, { mode: 'off' }, t('수동 켜기를 끝냈습니다'))}>{t('수동 켜기 끝내기')}</button>}
      </span>
      {v.left.length > 0 && (
        <details className="oh-left"><summary>{t('남은 백그라운드 프로세스 {n}개', { n: v.left.length })}</summary>
          <ul>{v.left.map((p) => <li key={p.pid}><b>{p.team}</b> · pid {p.pid} · <code>{p.command.slice(0, 160)}</code> {p.killed ? `· ${t('정리함')}` : p.sure ? '' : `· ${t('이 팀 것인지 확인 안 됨')}`}</li>)}</ul>
        </details>
      )}
    </div>
  );
}

/** 설정 › 조직: 운영 시간 */
export function HoursCard({ o, v, teams, ro }: { o: OrgView; v: OpHoursView | undefined; teams: TeamView[]; ro: boolean }) {
  const [f, setF] = useState<OpHoursCfg>(v?.cfg ?? DEFAULT_OP_HOURS);
  const key = JSON.stringify(v?.cfg ?? null);
  useEffect(() => { if (v) setF(v.cfg); }, [key]);
  if (!v) return null; // 옛 서버
  const save = (p: Partial<OpHoursCfg>) => { const next = { ...f, ...p }; setF(next); if (next.start === next.end) return; void act(async () => { await api(`/api/orgs/${o.id}/hours`, 'PUT', p); await refreshState(); }, t('저장했습니다')); };
  const blur = (k: 'start' | 'end' | 'warnMin' | 'graceMin') => () => { if (f[k] !== v.cfg[k] && f[k] !== '') save({ [k]: f[k] }); };
  const live = teams.filter((x) => !['done', 'failed', 'archived'].includes(x.state));
  const cross = f.end <= f.start;
  return (
    <div className={`oh-card${f.on ? ' on' : ''}`}>
      <div className="set-row"><label htmlFor={`oh-${o.id}`}>🕒 {t('운영 시간')}<small>{t('정한 시각에 팀을 자동으로 켜고 끕니다 · 직접 멈춘 팀은 시작 때도 켜지 않음 · 총괄 대화는 늘 답합니다')}</small></label>
        <span className="set-v"><input id={`oh-${o.id}`} className="switch" type="checkbox" disabled={ro} checked={f.on} onChange={(e) => save({ on: e.target.checked })} /></span></div>
      <div className="oh-sub">
        <div className="muted small" role="status">{t('지금')}: {statusText(v)}{v.phase !== 'off' && v.phase !== 'closed' && v.nextStart ? ` · ${t('다음 시작 {t}', { t: whenText(v.nextStart) })}` : ''}</div>
        <div className="set-row"><label>{t('시작 · 끝')}<small>{t('시간대: 이 맥 기준({tz})', { tz: v.tz })}{cross ? ` · ${t('끝은 다음 날')}` : ''}</small></label>
          <span className="set-v"><input type="time" disabled={ro} value={f.start} aria-label={t('시작 시각')} onChange={(e) => setF({ ...f, start: e.target.value })} onBlur={blur('start')} /> ~ <input type="time" disabled={ro} value={f.end} aria-label={t('끝 시각')} onChange={(e) => setF({ ...f, end: e.target.value })} onBlur={blur('end')} /></span></div>
        {f.start === f.end && <div className="small crit-t">{t('시작과 끝 시각이 같습니다')}</div>}
        <div className="set-row"><label>{t('요일@운영')}<small>{t('시작하는 날 기준 · 금요일 밤에 시작하면 토요일 새벽까지가 금요일')}</small></label>
          <span className="set-v oh-days">{DAYS.map((d, i) => { const on = f.days.includes(i); return <button key={d} type="button" className={`btn${on ? ' on' : ''}`} aria-pressed={on} disabled={ro || (on && f.days.length === 1)} onClick={() => save({ days: on ? f.days.filter((x) => x !== i) : [...f.days, i].sort() })}>{d}</button>; })}</span></div>
        <div className="set-row"><label>{t('마감 알림')}<small>{t('끝나기 몇 분 전에 팀과 총괄에게 마무리하라고 알릴지 · 0이면 안 알림')}</small></label>
          <span className="set-v"><input type="number" min={0} max={240} disabled={ro} value={f.warnMin} onChange={(e) => setF({ ...f, warnMin: Number(e.target.value) })} onBlur={blur('warnMin')} aria-label={t('마감 알림')} /> {t('분@단위')}</span></div>
        <div className="set-row"><label>{t('유예')}<small>{t('끝 시각 뒤 몇 분을 더 기다렸다 멈출지')}</small></label>
          <span className="set-v"><input type="number" min={0} max={240} disabled={ro} value={f.graceMin} onChange={(e) => setF({ ...f, graceMin: Number(e.target.value) })} onBlur={blur('graceMin')} aria-label={t('유예')} /> {t('분@단위')}</span></div>
        <div className="set-row"><label htmlFor={`oh-p-${o.id}`}>{t('남은 백그라운드 프로세스')}<small>{t('정리는 그 팀이 띄운 것으로 확인된 것만 · 그 팀 작업 폴더에서 돌아도 누가 띄웠는지 모르면 알리기만 합니다')}</small></label>
          <span className="set-v"><select id={`oh-p-${o.id}`} disabled={ro} value={f.procs} onChange={(e) => save({ procs: e.target.value as OpHoursCfg['procs'] })}><option value="notify">{t('끝까지 둠(알리기만)')}</option><option value="clean">{t('정리')}</option></select></span></div>
        {live.length > 0 && <fieldset className="oh-ex"><legend>{t('운영 시간과 상관없이 늘 켜 둘 팀(예외)')}</legend>
          {live.map((x) => <label key={x.id} className="chk"><input type="checkbox" disabled={ro} checked={!!x.hours?.exempt} onChange={(e) => void act(async () => { await api(`/api/teams/${encodeURIComponent(x.id)}/hours`, 'PUT', { exempt: e.target.checked }); await refreshState(); }, t('저장했습니다'))} />{x.title || x.name}</label>)}</fieldset>}
      </div>
    </div>
  );
}
