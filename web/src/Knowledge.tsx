import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { KnowledgeView } from '../../shared/types.ts';
import { act, api, currentOrg, route, snapshot, useBox } from './store.ts';
import { ConfirmButton, RichText, hhmm } from './ui.tsx';
import { t } from './i18n.ts';

/** 조직이 여러 개면 기억이 어느 조직 것인지(공통 = 모든 총괄이 읽음) · 맥에서는 바꿀 수 있음 */
function OrgTag({ k, onChanged, onMoved }: { k: KnowledgeView; onChanged: () => void; onMoved?: (tab: string) => void }) {
  const snap = useBox(snapshot);
  const orgs = snap?.orgs ?? [];
  if (orgs.length < 2) return null;
  const move = (v: string) => void act(async () => { await api(`/api/knowledge/${encodeURIComponent(k.id)}`, 'PATCH', { org_id: v === 'common' ? null : v }); onChanged(); onMoved?.(v); }, t('옮겼습니다'));
  return (
    <select className="kn-org" value={k.org_id ?? 'common'} disabled={snap?.access === 'remote'} onClick={(e) => e.stopPropagation()} onChange={(e) => move(e.target.value)} aria-label={t('조직')}>
      {orgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
      <option value="common">{t('공통')}</option>
    </select>
  );
}

function Item({ k, onChanged, onMoved }: { k: KnowledgeView; onChanged: () => void; onMoved?: (tab: string) => void }) {
  const [edit, setEdit] = useState(false);
  const [d, setD] = useState({ name: k.name, when_to_use: k.when_to_use, body: k.body, kind: k.kind });
  const [open, setOpen] = useState(false);
  const save = async () => {
    const r = await act(() => api(`/api/knowledge/${encodeURIComponent(k.id)}`, 'PATCH', d), t('저장했습니다'));
    if (r !== undefined) { setEdit(false); onChanged(); }
  };
  const del = async () => { const r = await act(() => api(`/api/knowledge/${encodeURIComponent(k.id)}`, 'DELETE'), t('지웠습니다')); if (r !== undefined) onChanged(); };
  return (
    <div className="kn-item">
      <div className="kn-head" onClick={() => !edit && setOpen(!open)} role="button" tabIndex={0} onKeyDown={(e) => { if (e.key === 'Enter' && !edit) setOpen(!open); }}>
        <span className={`kn-kind ${k.kind}`}>{k.kind === 'skill' ? t('스킬') : t('메모')}</span>
        <div className="kn-title">
          <b>{k.name}</b>
          <div className="muted small">{k.when_to_use || (k.kind === 'note' ? k.body.slice(0, 90) : '')}</div>
        </div>
        <OrgTag k={k} onChanged={onChanged} onMoved={onMoved} />
        <span className="muted small kn-meta">{k.uses ? `${t('{n}회 사용', { n: k.uses })} · ` : ''}{hhmm(k.updated_at)}</span>
      </div>
      {(open || edit) && (
        edit ? (
          <div className="form-grid kn-edit">
            <label>{t('종류')}<select value={d.kind} onChange={(e) => setD({ ...d, kind: e.target.value as KnowledgeView['kind'] })}><option value="skill">{t('스킬 (절차)')}</option><option value="note">{t('메모 (늘 기억)')}</option></select></label>
            <label>{t('이름')}<input className="txt" value={d.name} maxLength={80} onChange={(e) => setD({ ...d, name: e.target.value })} /></label>
            <label className="wide">{t('언제 쓰나')}<input className="txt" value={d.when_to_use} maxLength={500} onChange={(e) => setD({ ...d, when_to_use: e.target.value })} /></label>
            <label className="wide">{t('본문@지식')}<textarea className="txt area mono" rows={12} value={d.body} onChange={(e) => setD({ ...d, body: e.target.value })} /></label>
            <div className="row"><button className="btn primary" type="button" onClick={() => void save()} disabled={!d.name.trim() || !d.body.trim()}>{t('저장')}</button><button className="btn" type="button" onClick={() => { setEdit(false); setD({ name: k.name, when_to_use: k.when_to_use, body: k.body, kind: k.kind }); }}>{t('취소')}</button></div>
          </div>
        ) : (
          <div className="kn-body">
            <RichText text={k.body} />
            {k.source && <div className="muted small">{t('출처:')} {k.source}</div>}
            <div className="row"><button className="btn" type="button" onClick={() => setEdit(true)}>{t('고치기')}</button><ConfirmButton label={t('지우기')} confirmLabel={t('정말 지우기')} onConfirm={() => void del()} /></div>
          </div>
        )
      )}
    </div>
  );
}

/** 조직 탭 줄: 한 줄 · 넘치면 가로 스크롤(휠로도) · 양 끝 흐림과 ‹ › · 고른 탭은 보이는 곳으로 */
function OrgTabs({ tabs, cur, onPick }: { tabs: { id: string; name: string; color: string | null; n: number }[]; cur: string; onPick: (id: string) => void }) {
  const bar = useRef<HTMLDivElement>(null);
  const [edge, setEdge] = useState({ l: false, r: false });
  const measure = () => { const b = bar.current; if (b) setEdge({ l: b.scrollLeft > 2, r: b.scrollLeft + b.clientWidth < b.scrollWidth - 2 }); };
  useLayoutEffect(() => {
    bar.current?.querySelector<HTMLElement>('.kn-tab.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    measure();
  }, [cur, tabs.length]);
  useEffect(() => {
    const b = bar.current;
    if (!b) return;
    // 세로 휠도 가로로(탭이 넘칠 때만)
    const wheel = (e: WheelEvent) => { if (b.scrollWidth <= b.clientWidth || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return; e.preventDefault(); b.scrollLeft += e.deltaY; };
    b.addEventListener('wheel', wheel, { passive: false });
    const ro = new ResizeObserver(measure);
    ro.observe(b);
    return () => { b.removeEventListener('wheel', wheel); ro.disconnect(); };
  }, []);
  const by = (d: number) => bar.current?.scrollBy({ left: d * Math.max(160, (bar.current?.clientWidth ?? 300) * 0.7), behavior: 'smooth' });
  return (
    <div className={`kn-tabs-wrap${edge.l ? ' fade-l' : ''}${edge.r ? ' fade-r' : ''}`}>
      {edge.l && <button type="button" className="kn-tabs-nav l" aria-label={t('앞 탭')} onClick={() => by(-1)}>‹</button>}
      <div className="kn-tabs" ref={bar} role="tablist" onScroll={measure}>
        {tabs.map((tb) => (
          <button key={tb.id} type="button" role="tab" aria-selected={cur === tb.id} className={`kn-tab${cur === tb.id ? ' on' : ''}`} onClick={() => onPick(tb.id)}>
            <span className="kn-tab-dot" style={{ background: tb.color ?? 'transparent', borderColor: tb.color ?? 'var(--muted)' }} aria-hidden="true" />
            {tb.name} <span className="kn-tab-n">{tb.n}</span>
          </button>
        ))}
      </div>
      {edge.r && <button type="button" className="kn-tabs-nav r" aria-label={t('다음 탭')} onClick={() => by(1)}>›</button>}
    </div>
  );
}

/** 탭 하나의 줄(탭의 수도 이 줄 수) — 'common' = 공통 */
export const knowledgeIn = (rows: KnowledgeView[], tab: string): KnowledgeView[] => rows.filter((k) => (k.org_id ?? 'common') === tab);

export function KnowledgeDrawer({ onClose }: { onClose: () => void }) {
  const [rows, setRows] = useState<KnowledgeView[] | null>(null);
  const snap = useBox(snapshot);
  const orgs = snap?.orgs ?? [];
  // 기본 탭: 지금 보고 있는 조직(전체 보기면 공통)
  const [tab, setTab] = useState<string>(() => (route.get().name === 'orgs' ? 'common' : currentOrg.get()));
  const load = async () => { const r = await act(() => api<KnowledgeView[]>('/api/knowledge')); if (r) setRows(r); };
  // 총괄이 배우거나 잊었을 때·다른 화면에서 옮기거나 지웠을 때도 열어 둔 목록을 다시 받는다
  useEffect(() => { void load(); }, [snap?.knowledge?.rev]);
  useEffect(() => { const h = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); }; addEventListener('keydown', h); return () => removeEventListener('keydown', h); }, [onClose]);
  const multi = orgs.length > 1;
  const shown = !rows ? [] : multi ? knowledgeIn(rows, tab) : rows;
  const skills = shown.filter((k) => k.kind === 'skill');
  const notes = shown.filter((k) => k.kind === 'note');
  const tabs = [{ id: 'common', name: t('공통'), color: null, n: knowledgeIn(rows ?? [], 'common').length }, ...orgs.map((o) => ({ id: o.id, name: o.name, color: o.color, n: knowledgeIn(rows ?? [], o.id).length }))];
  const list = (
    <>
      {multi && tab === 'common' && <div className="muted small kn-common-note">{t('모든 조직 총괄이 읽음, 총괄은 고치지 못함')}</div>}
      {!shown.length ? <div className="muted">{t('아직 배운 것이 없습니다.')}</div> : (
        <>
          <h4 className="kn-h">{t('스킬 {n}', { n: skills.length })}</h4>
          {skills.map((k) => <Item key={`${k.id}:${k.updated_at}:${k.org_id}`} k={k} onChanged={() => void load()} onMoved={setTab} />)}
          <h4 className="kn-h">{t('메모 {n}', { n: notes.length })}</h4>
          {notes.map((k) => <Item key={`${k.id}:${k.updated_at}:${k.org_id}`} k={k} onChanged={() => void load()} onMoved={setTab} />)}
        </>
      )}
    </>
  );
  return (
    <>
      <div className="scrim" onClick={onClose} />
      <aside className="drawer" aria-label={t('총괄이 배운 것')}>
        <div className="drawer-h">
          <div>
            <h2>{t('총괄이 배운 것')}</h2>
            <div className="drawer-sub muted">{t('총괄에게 「이렇게 하는 법 배워둬」, 「기억해」, 「잊어」라고 말하면 여기에 쌓입니다. 스킬은 해당 상황에 꺼내 쓰고, 메모는 늘 기억합니다.')}</div>
          </div>
          <button className="btn" type="button" onClick={onClose}>{t('닫기')}</button>
        </div>
        <div className="drawer-b kn-body">
          {multi && <OrgTabs tabs={tabs} cur={tab} onPick={setTab} />}
          {rows === null ? <div className="muted">{t('불러오는 중…')}</div> : list}
        </div>
      </aside>
    </>
  );
}
