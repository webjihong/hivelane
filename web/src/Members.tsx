import { useState } from 'react';
import { checkRoles, MEMBER_LIMIT_DEFAULT, picksExact, planChanges, planMembers, riskAreas } from '../../shared/roles.ts';
import type { MemberPick, StateSnapshot, TeamView } from '../../shared/types.ts';
import { t } from './i18n.ts';
import { act, api, refreshState } from './store.ts';

/** 설정 › 직속 팀 › 수정 · 업무 팀 상세: 구성(역할·인원) 바꾸기 — 대화·작업 폴더를 이어 간다(템플릿 변경과 다름) */
export function MembersEditor({ tm, snap }: { tm: TeamView; snap: StateSnapshot }) {
  const cur = tm.members ?? [];
  const catalog = snap.roleCatalog ?? [];
  const [picks, setPicks] = useState<MemberPick[]>(() => picksExact(cur));
  const [add, setAdd] = useState('');
  const [busy, setBusy] = useState(false);
  if (!tm.members || !catalog.length) return null; // 옛 서버
  const nameOf = (role: string) => catalog.find((d) => d.key === role)?.name ?? cur.find((r) => (r.role ?? r.key) === role)?.name ?? role;
  const total = (l: MemberPick[]) => l.reduce((n, p) => n + (p.count ?? 1), 0);
  const set = (l: MemberPick[]) => setPicks(total(l) > 1 && !l.some((p) => p.role === 'pm') ? [{ role: 'pm' }, ...l] : l);
  const patch = (i: number, p: Partial<MemberPick>) => set(picks.map((x, j) => (j === i ? { ...x, ...p } : x)));
  // 화면은 덧붙임을 늘 그대로 보낸다(지우면 빈 글)
  const body = picks.map((p) => ({ role: p.role, count: p.count ?? 1, note: p.note ?? '' }));
  const plan = planMembers(catalog, cur, body);
  const max = snap.settings.maxTeamMembers ?? MEMBER_LIMIT_DEFAULT;
  const err = 'error' in plan ? plan.error : checkRoles(catalog, plan.roles, { risk: riskAreas(`${tm.name}\n${tm.standing_brief}`), max });
  const dirty = !('error' in plan) && planChanges(plan);
  const working = tm.state === 'running' || tm.state === 'reviving';
  const pending = tm.members_pending;
  const task = tm.lifetime === 'task';
  const url = `/api/${task ? 'teams' : 'standing'}/${encodeURIComponent(tm.id)}/members`;
  const save = async () => {
    setBusy(true);
    const r = await act(() => api<{ status: string }>(url, 'PUT', { members: body }), working ? t('구성 변경을 예약했습니다') : t('구성을 바꿨습니다'));
    setBusy(false);
    if (r !== undefined) await refreshState();
  };
  const cancel = async () => { const r = await act(() => api(url, 'DELETE'), t('예약을 취소했습니다')); if (r !== undefined) await refreshState(); };
  const names = (l: { name: string }[]) => l.map((r) => r.name).join(', ');
  return (
    <div className="wide mb-box">
      <div><b>{t('팀 구성')}</b> <span className="muted small">{t('지금 {n}명 · 상한 {max}명(PM 포함) · 바꿔도 PM 대화·작업 폴더·브랜치와 남는 팀원의 대화는 이어집니다', { n: cur.length, max })}</span></div>
      {pending && <div className="task-note warn" role="status">{task ? t('예약됨 · PM 의 지금 턴이 끝나면 바꾸고 이어서 일합니다') : t('예약됨 · 이번 일이 끝나고 대기로 돌아가면 바꿉니다')}: {pending.picks.map((p) => `${nameOf(p.role)}×${p.count ?? 1}`).join(' + ')} <button className="btn" type="button" onClick={() => void cancel()}>{t('예약 취소')}</button></div>}
      {picks.map((p, i) => (
        <div key={i} className="mb-row">
          <b>{nameOf(p.role)}</b>
          {p.role === 'pm' ? <span className="muted small mb-n">{t('1명')}</span> : (
            <span className="mb-n">
              <button className="btn" type="button" aria-label={t('{name} 줄이기', { name: nameOf(p.role) })} disabled={(p.count ?? 1) <= 1} onClick={() => patch(i, { count: (p.count ?? 1) - 1 })}>−</button>
              <span aria-live="polite">{p.count ?? 1}</span>
              <button className="btn" type="button" aria-label={t('{name} 늘리기', { name: nameOf(p.role) })} disabled={(p.count ?? 1) >= 5} onClick={() => patch(i, { count: (p.count ?? 1) + 1 })}>＋</button>
            </span>
          )}
          <input className="txt" maxLength={2000} value={p.note ?? ''} placeholder={t('덧붙임(선택) · 일하는 방법만, 권한은 바뀌지 않음')} aria-label={t('{name} 덧붙임', { name: nameOf(p.role) })} onChange={(e) => patch(i, { note: e.target.value })} />
          <button className="link-btn" type="button" aria-label={t('{name} 빼기', { name: nameOf(p.role) })} disabled={picks.length <= 1} onClick={() => set(picks.filter((_, j) => j !== i))}>✕</button>
        </div>
      ))}
      <div className="row">
        <select value={add} aria-label={t('더할 역할')} onChange={(e) => setAdd(e.target.value)}>
          <option value="">{t('역할 더하기…')}</option>
          {catalog.filter((d) => d.key !== 'pm' || !picks.some((p) => p.role === 'pm')).map((d) => <option key={d.key} value={d.key}>{d.name}{d.verify ? ` · ${t('검증')}` : ''}</option>)}
        </select>
        <button className="btn" type="button" disabled={!add} onClick={() => { set([...picks, { role: add, count: 1 }]); setAdd(''); }}>{t('더하기')}</button>
      </div>
      {err && <div className="task-note warn" role="alert">{err}</div>}
      {dirty && <div className="small" role="status">
        {plan.added.length > 0 && <div>＋ {t('추가@구성')}: <b>{names(plan.added)}</b></div>}
        {plan.removed.length > 0 && <div>− {t('제거@구성')}: <b>{names(plan.removed)}</b> <span className="muted">{t('(기록은 남고 대화만 끝남)')}</span></div>}
        <div className="muted">＝ {t('유지@구성')}: {names(plan.kept)}{plan.changed.length ? ` · ${t('덧붙임·역할 바뀜')}: ${plan.roles.filter((r) => plan.changed.includes(r.key)).map((r) => r.name).join(', ')}` : ''}</div>
      </div>}
      <div className="row">
        <button className="btn primary" type="button" disabled={busy || !dirty || !!err} onClick={() => void save()}>{working ? t('구성 바꾸기 예약') : t('구성 바꾸기')}</button>
        {dirty && <button className="btn" type="button" onClick={() => setPicks(picksExact(cur))}>{t('되돌리기@구성')}</button>}
        {working && <span className="muted small">{task ? t('일하는 중이라 PM 의 지금 턴이 끝나면 바뀝니다') : t('일하는 중이라 이번 일이 끝나면 바뀝니다')}</span>}
      </div>
    </div>
  );
}
