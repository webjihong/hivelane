/**
 * 총괄 대기열 막대 — 입력창 바로 위에 늘 보인다(대화 스크롤과 무관).
 * 접힘: 「🕒 대기 n ▾」 + 첫 메시지 한 줄 · 펼침: 대기 순서대로 첫 줄 + [＋ 지금 반영] [⏸ 멈추고 먼저] [✎ 고치기] [✕ 취소] [↗ 원래 메시지]
 * 끌어서 순서 바꾸기 · 3개 넘으면 막대 안에서만 스크롤. 「멈추고 먼저」로 멈춘 일은 「⏸ 일시 멈춤 · 이어서 할 일」 줄로.
 */
import { useState, type DragEvent } from 'react';
import type { PoQueueItem, PoQueueView, WatchView } from '../../shared/types.ts';
import { t } from './i18n.ts';
import { quoteDomId } from './quotes.ts';
import { act, api } from './store.ts';

const first = (s: string) => { const l = s.split('\n').map((x) => x.trim()).find(Boolean) ?? ''; return l.length > 90 ? `${l.slice(0, 89)}…` : l; };
const MODE: Record<PoQueueItem['mode'], string> = { queue: '', inject: '＋ 지금 반영 대기', first: '⏸ 먼저 처리' };

/** 대화 속 사용자 메시지 옆 작은 상태(대기 n번째 · 처리 중 · 작업에 반영됨 · 취소됨) */
export function queueBadge(q: PoQueueView | undefined, id: number): string | null {
  if (!q) return null;
  const it = q.items.find((x) => x.id === id);
  if (it?.state === 'queued') return it.mode === 'first' ? t('⏸ 먼저 처리 대기') : it.mode === 'inject' ? t('＋ 지금 작업에 반영 대기') : t('🕒 대기 {n}번째', { n: it.pos });
  if (it?.state === 'processing') return t('▶ 처리 중');
  if (it?.state === 'injected') return t('＋ 작업에 반영됨');
  if (q.cancelled?.includes(id)) return t('✕ 취소됨');
  return null;
}

const post = (id: number, action: string, text?: string, msg?: string) => act(() => api(`/api/po/queue/${id}`, 'POST', { action, ...(text != null ? { text } : {}) }), msg);

export function QueueBar({ q, busy, bare = false }: { q: PoQueueView | undefined; busy: boolean; /** 고정 영역 알약에서 펼친 목록만(머리·멈춤 줄 없이) */ bare?: boolean }) {
  const [open0, setOpen] = useState(false);
  const open = bare || open0;
  const [edit, setEdit] = useState<{ id: number; text: string } | null>(null);
  const [drag, setDrag] = useState<number | null>(null);
  if (!q) return null;
  const queued = q.items.filter((i) => i.state === 'queued');
  const resume = q.resume;
  if (!queued.length && !resume) return null;
  const jump = (id: number) => { const el = document.getElementById(quoteDomId(`#c${id}`)); el?.scrollIntoView({ block: 'center', behavior: 'smooth' }); el?.classList.add('q-flash'); setTimeout(() => el?.classList.remove('q-flash'), 1500); };
  const drop = (e: DragEvent, target: number) => {
    e.preventDefault();
    if (drag == null || drag === target) return;
    const ids = queued.map((i) => i.id).filter((x) => x !== drag);
    ids.splice(ids.indexOf(target), 0, drag);
    setDrag(null);
    void act(() => api('/api/po/queue', 'PUT', { ids }));
  };
  return (
    <div className="qbar" role="region" aria-label={t('대기열')}>
      {resume && !bare && (
        <div className="qbar-resume">
          <span>⏸ {t('일시 멈춤 · 이어서 할 일: {what}', { what: first(resume.doing || resume.text) })}</span>
          <button type="button" className="ta-link" onClick={() => void act(() => api('/api/po/queue-resume/skip', 'POST', {}), t('멈췄던 일은 이어서 하지 않습니다'))}>{t('이어서 하지 않기')}</button>
        </div>
      )}
      {queued.length > 0 && !bare && (
        <button type="button" className="qbar-h" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          <span>🕒 {t('메시지 대기 {n}', { n: queued.length })}</span>
          {!open && <span className="qbar-peek">{first(queued[0]!.text)}</span>}
          <span className="qbar-tog">{open ? '▴' : '▾'}</span>
        </button>
      )}
      {open && queued.length > 0 && (
        <ol className="qbar-list">
          {queued.map((it) => (
            <li key={it.id} className={`qbar-it${drag === it.id ? ' drag' : ''}`} draggable={!edit} onDragStart={() => setDrag(it.id)} onDragOver={(e) => e.preventDefault()} onDrop={(e) => drop(e, it.id)} onDragEnd={() => setDrag(null)}>
              <span className="qbar-n" title={t('끌어서 순서 바꾸기')}>{it.pos}</span>
              {edit?.id === it.id ? (
                <span className="qbar-edit">
                  <textarea value={edit.text} rows={2} onChange={(e) => setEdit({ id: it.id, text: e.target.value })} aria-label={t('메시지 고치기')} />
                  <button type="button" className="btn sm primary" onClick={() => void post(it.id, 'edit', edit.text, t('고쳤습니다')).then(() => setEdit(null))}>{t('저장')}</button>
                  <button type="button" className="btn sm" onClick={() => setEdit(null)}>{t('취소')}</button>
                </span>
              ) : (
                <>
                  <span className="qbar-t" title={it.text}>{first(it.text)}{MODE[it.mode] && <em className="qbar-mode">{t(MODE[it.mode])}</em>}</span>
                  <span className="qbar-acts">
                    {busy && it.mode !== 'inject' && <button type="button" className="btn sm" title={t('멈추지 않고 지금 하는 작업에 끼워 전달')} onClick={() => void post(it.id, 'inject', undefined, t('지금 작업에 반영합니다'))}>＋ {t('지금 반영')}</button>}
                    {busy && it.mode !== 'first' && <button type="button" className="btn sm" title={t('지금 하던 일을 잠시 멈추고 이것부터 · 끝나면 이어서')} onClick={() => void post(it.id, 'first', undefined, t('먼저 처리합니다'))}>⏸ {t('먼저')}</button>}
                    {it.mode !== 'queue' && <button type="button" className="btn sm" title={t('차례대로 처리로 되돌리기')} onClick={() => void post(it.id, 'queue')}>🕒</button>}
                    <button type="button" className="btn sm" aria-label={t('고치기')} title={t('고치기')} onClick={() => setEdit({ id: it.id, text: it.text })}>✎</button>
                    <button type="button" className="btn sm" aria-label={t('취소')} title={t('취소')} onClick={() => void post(it.id, 'cancel', undefined, t('취소했습니다'))}>✕</button>
                    <button type="button" className="btn sm" aria-label={t('원래 메시지로 이동')} title={t('원래 메시지로 이동')} onClick={() => jump(it.id)}>↗</button>
                  </span>
                </>
              )}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

const WATCH_ICON: Record<WatchView['status'], string> = { running: '👁', success: '✅', failure: '❌', timeout: '⏱', cancelled: '✕', input: '⌨️', unknown: '❔' };
const WATCH_KIND: Record<WatchView['kind'], string> = { gh_run: 'CI', gh_pr: 'PR 검사', ecs: 'ECS', terminal: '터미널' };
/** 엔진이 지켜보는 CI·배포·터미널 명령(총괄은 그동안 다른 지시를 받는다) — 도는 것 + 최근 끝난 것 */
export function WatchList({ ws }: { ws: WatchView[] | undefined }) {
  const [open, setOpen] = useState(false);
  if (!ws?.length) return null;
  const run = ws.filter((w) => w.status === 'running');
  const shown = open ? ws : run;
  if (!run.length && !open) return <button type="button" className="ta-link wl-more" onClick={() => setOpen(true)}>{t('최근 감시 {n}', { n: ws.length })} ▾</button>;
  return (
    <div className="wl" role="region" aria-label={t('감시')}>
      {shown.map((w) => (
        <div key={w.id} className={`wl-it ${w.status}`} title={w.summary ?? ''}>
          <span aria-hidden="true">{WATCH_ICON[w.status]}</span>
          <span className="wl-k">{t(WATCH_KIND[w.kind])}</span>
          <span className="wl-t">{w.label}</span>
          {w.status === 'running'
            ? <button type="button" className="btn sm" onClick={() => void act(() => api(`/api/po/watches/${w.id}/cancel`, 'POST', {}), t('감시를 취소했습니다'))}>{t('취소')}</button>
            : <span className="wl-s">{w.summary?.split('\n')[0] ?? ''}</span>}
        </div>
      ))}
      {ws.length > run.length && <button type="button" className="ta-link" onClick={() => setOpen((v) => !v)}>{open ? t('도는 것만') : t('최근 끝난 것도 보기')}</button>}
    </div>
  );
}
