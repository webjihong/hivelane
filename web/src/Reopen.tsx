/** 업무팀 작업종료(완료 보고 뒤) · 끝난 팀 → 업무팀으로 복귀 단추 */
import { useState } from 'react';
import { t } from './i18n.ts';
import { act, api, go, refreshState, snapshot, toast, useBox } from './store.ts';

/** 총괄 대화의 「업무팀 작업종료」: 이미 끝났거나 다시 일하는 중이면 상태만 보여 준다 */
export function FinishTeamButton({ teamId, label }: { teamId: string; label: string }) {
  const snap = useBox(snapshot);
  const tm = snap?.teams.find((x) => x.id === teamId);
  const [busy, setBusy] = useState(false);
  if (tm && ['done', 'archived', 'failed'].includes(tm.state)) return <span className="ev-link done">✓ {t('작업종료됨')}</span>;
  if (tm && tm.state !== 'waiting_human') return <span className="ev-link done">{t('다시 일하는 중')}</span>;
  const go2 = () => { setBusy(true); void act(async () => { await api(`/api/teams/${encodeURIComponent(teamId)}/finish`, 'POST', {}); await refreshState(); }, t('업무팀을 작업종료했습니다')).finally(() => setBusy(false)); };
  return <button type="button" className="ev-link primary" disabled={busy} onClick={go2}>{label}</button>;
}

/** 끝난 팀 → 업무팀으로 복귀(정리된 worktree 는 브랜치로 다시 만들고 보관한 변경을 되살림) */
export function ReopenButton({ teamId, compact }: { teamId: string; compact?: boolean }) {
  const [busy, setBusy] = useState(false);
  const run = () => {
    if (!confirm(t('이 팀을 업무팀으로 되돌릴까요? 같은 PM 대화로 이어서 일하고, 정리된 작업 폴더는 브랜치로 다시 만듭니다.'))) return;
    setBusy(true);
    void act(async () => {
      const r = await api<{ patch: 'none' | 'applied' | 'failed' }>(`/api/teams/${encodeURIComponent(teamId)}/reopen`, 'POST', {});
      await refreshState();
      if (r.patch === 'failed') toast(t('보관해 둔 변경은 자동으로 되살리지 못했습니다. 끝난 팀 › 정리 기록에서 변경을 확인하세요.'), 'info');
      go(`#team-${teamId}`);
    }, t('업무팀으로 복귀했습니다')).finally(() => setBusy(false));
  };
  return <button type="button" className={`btn${compact ? ' sm' : ''}`} disabled={busy} onClick={run}>{busy ? t('복귀하는 중…') : t('업무팀으로 복귀')}</button>;
}
