import { useEffect, useState } from 'react';
import { DEFAULT_SPLIT, SPLIT_WAYS_MAX, SPLIT_WAYS_MIN, type SplitCfg, type SplitView } from '../../shared/split.ts';
import type { OrgView } from '../../shared/types.ts';
import { t } from './i18n.ts';
import { act, api, refreshState } from './store.ts';

/** 「나눔: N갈래 · 이유」 / 「나누지 않음 · 이유」 — 정책이 꺼진 조직·옛 서버면 없음 */
export function SplitLine({ s }: { s: SplitView | null | undefined }) {
  if (!s || typeof s !== 'object' || !s.mode) return null;
  const lanes = Array.isArray(s.lanes) ? s.lanes : [];
  return (
    <div className="small split-line">
      <b>{s.mode === 'none' ? t('나누지 않음') : t('나눔: {n}갈래', { n: s.ways })}</b>
      {s.mode === 'members' && <span className="muted"> ({t('한 팀 안에서 함께')})</span>}
      {s.mode === 'teams' && <span className="muted"> ({t('팀 여러 개 가운데 하나')})</span>}
      {s.reason && <span className="muted"> · {s.reason}</span>}
      {lanes.length > 0 && <ul>{lanes.map((l, i) => <li key={i}>{l.name} <span className="muted mono">{(l.files ?? []).slice(0, 6).join(', ')}{(l.files ?? []).length > 6 ? ' …' : ''}</span></li>)}</ul>}
      {!!s.shared?.length && <div className="muted">{t('PM 만 고치는 공용 파일')}: <span className="mono">{s.shared.join(', ')}</span></div>}
      {s.warn && <div className="warn-t">⚠ {t('병합 안 된 변경과 겹침')}: {s.warn}</div>}
    </div>
  );
}

/** 설정 › 조직: 나누기 정책 */
export function SplitCard({ o, v, ro }: { o: OrgView; v: SplitCfg | undefined; ro: boolean }) {
  const [f, setF] = useState<SplitCfg>(v ?? DEFAULT_SPLIT);
  const key = JSON.stringify(v ?? null);
  useEffect(() => { if (v) setF(v); }, [key]);
  if (!v) return null; // 옛 서버
  const save = (p: Partial<SplitCfg>) => { setF({ ...f, ...p }); void act(async () => { await api(`/api/orgs/${o.id}/split`, 'PUT', p); await refreshState(); }, t('저장했습니다')); };
  return (
    <>
      <div className="set-row"><label htmlFor={`sp-${o.id}`}>{t('나눌 수 있는 일은 나눠서 동시에')}<small>{t('켜면 총괄과 PM 이 독립된 갈래가 둘 이상인지 먼저 판단해 팀 여러 개나 개발 여러 명으로 함께 진행합니다 · 토큰을 더 씀 · 작은 일은 그대로 1인 · 승인·검증·자원 상한은 그대로')}</small></label>
        <span className="set-v"><input id={`sp-${o.id}`} className="switch" type="checkbox" disabled={ro} checked={f.on} onChange={(e) => save({ on: e.target.checked })} /></span></div>
      {f.on && <div className="set-row"><label htmlFor={`spw-${o.id}`}>{t('한 번에 최대 갈래')}<small>{t('팀 수·팀원 수 상한과 CPU·메모리 여유가 더 작으면 그쪽을 따릅니다')}</small></label>
        <span className="set-v"><select id={`spw-${o.id}`} disabled={ro} value={f.maxWays} onChange={(e) => save({ maxWays: Number(e.target.value) })}>{Array.from({ length: SPLIT_WAYS_MAX - SPLIT_WAYS_MIN + 1 }, (_, i) => i + SPLIT_WAYS_MIN).map((n) => <option key={n} value={n}>{t('{n}갈래', { n })}</option>)}</select></span></div>}
    </>
  );
}
