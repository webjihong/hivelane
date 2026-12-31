/**
 * 조직(워크스페이스): 왼쪽 위 전환기 · 전체 보기 · 설정(조직별 우선순위·총괄 지시서) · 이관(백업하고 나누기)·합치기.
 * 조직마다 총괄·직속 팀·업무 팀·기억이 따로이고, 자원 엔진·AI 계정·알림 채널·터미널은 공통이다.
 */
import { HoursCard, whenText } from './OpHours.tsx';
import { SplitCard } from './Split.tsx';
import { useEffect, useState } from 'react';
import { leadQuiet } from './chan.ts';
import { Bar, slowest } from './Progress.tsx';
import type { Model, OrgMigrationDraft, OrgView, StateSnapshot } from '../../shared/types.ts';
import { t } from './i18n.ts';
import { act, api, currentOrg, go, refreshState, setOrg, snapshot, switchOrg, toast, useBox } from './store.ts';
import { COST_TIP, Section } from './ui.tsx';
import { costShown } from './ui.tsx';

const COLORS = ['#e8833a', '#2f80ed', '#16a085', '#8e44ad', '#c0392b', '#d4a017', '#27ae60', '#2c3e50'];
const initial = (name: string) => [...name.trim()][0]?.toUpperCase() ?? '?';

/** 조직마다 내 답이 필요한 수: 사람 확인 대기 팀 + 대기 중 제안 + 안 읽은 총괄 답 */
export function orgNeeds(snap: StateSnapshot, orgId: string): number {
  const mine = (x: { org_id?: string | null }) => (x.org_id ?? 'o-default') === orgId;
  return snap.teams.filter((tm) => mine(tm) && tm.state === 'waiting_human' && !leadQuiet(tm)).length + snap.proposals.filter((p) => mine(p) && p.status === 'pending').length + (snap.poByOrg?.[orgId]?.unread ?? 0);
}

/** 맨 왼쪽 아이콘 줄 위쪽: 조직 동그라미(⌘1~9) + 전체 보기 */
export function OrgRail({ full }: { full: StateSnapshot }) {
  const cur = useBox(currentOrg);
  const orgs = full.orgs ?? [];
  // ⌘1~9 조직 전환은 단축키(설정 › 단축키 · Shortcuts.tsx)가 처리
  if (orgs.length < 2) return null;
  return (
    <div className="org-rail" role="tablist" aria-label={t('조직')}>
      {orgs.map((o, i) => {
        const need = orgNeeds(full, o.id);
        // 일하는 중(팀이 도는 중이거나 총괄이 답하는 중): 깜빡이지 않는 고정 표시(초록 점 + 테두리)
        const running = full.teams.filter((tm) => (tm.org_id ?? 'o-default') === o.id && tm.state === 'running').length;
        const working = running > 0 || !!full.poByOrg?.[o.id]?.busy;
        const tip = `${o.name}${i < 9 ? ` (⌘${i + 1})` : ''}${working ? ` · ${running ? t('일하는 팀 {n}', { n: running }) : t('총괄이 일하는 중')}` : ''}`;
        return (
          <button key={o.id} type="button" role="tab" aria-selected={cur === o.id} className={`org-dot${cur === o.id ? ' on' : ''}${working ? ' working' : ''}${full.superByOrg?.[o.id]?.on ? ' super' : ''}`} style={{ background: o.color }} title={tip} aria-label={tip} onClick={() => switchOrg(o.id)}>
            {o.icon || initial(o.name)}
            {working && <span className="org-work" aria-hidden="true" />}
            {need > 0 && <span className="rail-badge">{need}</span>}
          </button>
        );
      })}
      <a href="#orgs" className="org-all" title={t('전체 보기')} aria-label={t('전체 보기')}>▦</a>
    </div>
  );
}

/** 휴대폰·목록 위쪽: 조직 고르기 */
export function OrgPicker() {
  const cur = useBox(currentOrg);
  const full = useBox(snapshot);
  const orgs = full?.orgs ?? [];
  if (!full) return null;
  if (orgs.length < 2) return null;
  const o = orgs.find((x) => x.id === cur) ?? orgs[0]!;
  return (
    <label className="org-pick" style={{ ['--oc' as string]: o.color }}>
      <span className="org-pick-dot" aria-hidden="true" />
      <select value={o.id} onChange={(e) => switchOrg(e.target.value)} aria-label={t('조직')}>
        {orgs.map((x) => <option key={x.id} value={x.id}>{x.name}{orgNeeds(full, x.id) ? ` (${orgNeeds(full, x.id)})` : ''}</option>)}
      </select>
    </label>
  );
}

/** 전체 보기: 조직별 진행 중 팀·질문·비용·자원만(대화·보고 내용은 섞지 않음) */
export function OrgsOverview({ full }: { full: StateSnapshot }) {
  const orgs = full.orgs ?? [];
  return (
    <Section title={t('전체 보기')} sub={t('조직마다 진행 상황만 · 내용은 각 조직에서')}>
      <div className="org-cards">
        {orgs.map((o) => {
          const mine = full.teams.filter((tm) => (tm.org_id ?? 'o-default') === o.id && tm.state !== 'archived');
          const running = mine.filter((tm) => tm.state === 'running').length;
          const active = mine.filter((tm) => !['done', 'failed', 'archived'].includes(tm.state)).length;
          // 팀 비용은 하루 단위 기록이 없어, 화면에 있는 팀(진행 중 + 최근 끝난 팀)의 누적 비용 합계
          const cost = mine.reduce((a, tm) => a + tm.cost_usd, 0);
          const use = full.orgUsage?.[o.id];
          const need = orgNeeds(full, o.id);
          const slow = slowest(mine, Date.now());
          return (
            <button key={o.id} type="button" className="org-card" style={{ ['--oc' as string]: o.color }} onClick={() => { setOrg(o.id); go('#now'); }}>
              <span className="org-dot big" style={{ background: o.color }}>{o.icon || initial(o.name)}</span>
              <b>{o.name}</b>
              <span className="org-stats">
                <span>{t('일하는 팀 {n}', { n: running })}</span>
                <span>{t('진행 중 {n}@org', { n: active })}</span>
                <span className={need ? 'hot' : ''}>{t('내 답 필요 {n}', { n: need })}</span>
                <span>CPU {Math.round(use?.cpu ?? 0)}% · {t('메모리 {m}MB', { m: Math.round(use?.rss ?? 0) })}</span>
                {costShown() && <span title={`${t('진행 중·최근 끝난 팀의 누적 비용')} · ${COST_TIP}`}>{t('API 환산 누적 ${c}', { c: cost.toFixed(2) })}</span>}
              </span>
              {['closed', 'closing'].includes(full.hoursByOrg?.[o.id]?.phase ?? '') && <span className="muted small">🌙 {t('운영 시간 밖 · 다음 시작 {t}', { t: whenText(full.hoursByOrg![o.id]!.nextStart) })}</span>}
              {slow && <span className="org-slow" title={slow.tm.title || slow.tm.name}><span className="small muted">{t('가장 늦은 팀')}</span> <span className="org-slow-n">{slow.tm.title || slow.tm.name}</span> <Bar pct={slow.l.pct} phase={slow.l.phase} size="s" /> <b className="small">{slow.l.pct}%</b></span>}
              {full.poByOrg?.[o.id]?.busy && <span className="muted small">{t('총괄이 일하는 중')}</span>}
            </button>
          );
        })}
        <NewOrgCard ro={full.access === 'remote'} count={orgs.length} />
      </div>
    </Section>
  );
}

/** 전체 보기 마지막: 「+」 카드 — 눌러서 이름을 넣으면 조직을 만든다(맥에서만) */
function NewOrgCard({ ro, count }: { ro: boolean; count: number }) {
  const [edit, setEdit] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const create = () => {
    const n = name.trim();
    if (!n || busy) return;
    setBusy(true);
    void act(async () => {
      const o = await api<OrgView>('/api/orgs', 'POST', { name: n, color: COLORS[count % COLORS.length] });
      await refreshState();
      setName(''); setEdit(false);
      setOrg(o.id);
    }, t('조직을 만들었습니다')).finally(() => setBusy(false));
  };
  if (ro) return <div className="org-card org-new off" title={t('조직 만들기는 맥에서만 할 수 있습니다.')}><span className="org-new-plus" aria-hidden="true">+</span><span className="muted small">{t('조직 만들기는 맥에서만 할 수 있습니다.')}</span></div>;
  if (!edit) return <button type="button" className="org-card org-new" onClick={() => setEdit(true)} aria-label={t('조직 만들기')}><span className="org-new-plus" aria-hidden="true">+</span><b>{t('조직 만들기')}</b></button>;
  return (
    <div className="org-card org-new editing">
      <span className="org-new-plus sm" aria-hidden="true">+</span>
      <input autoFocus value={name} placeholder={t('새 조직 이름')} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') create(); if (e.key === 'Escape') { setEdit(false); setName(''); } }} aria-label={t('새 조직 이름')} />
      <span className="org-new-acts">
        <button type="button" className="btn" onClick={() => { setEdit(false); setName(''); }}>{t('취소')}</button>
        <button type="button" className="btn primary" disabled={!name.trim() || busy} onClick={create}>{t('만들기')}</button>
      </span>
      <span className="muted small">{t('만든 뒤 설정 › 조직에서 색·우선순위·총괄 지시서를 정합니다')}</span>
    </div>
  );
}

function OrgEditor({ o, ro, snap }: { o: OrgView; ro: boolean; snap: StateSnapshot }) {
  const [f, setF] = useState(o);
  useEffect(() => setF(o), [o]);
  const save = (patch: Partial<OrgView>, msg?: string) => act(async () => { await api(`/api/orgs/${o.id}`, 'PATCH', patch); await refreshState(); }, msg ?? t('저장했습니다'));
  const blur = (k: keyof OrgView) => () => { if (f[k] !== o[k]) void save({ [k]: f[k] }); };
  const archive = () => { if (confirm(t('「{name}」 조직을 보관할까요?', { name: o.name }))) void act(async () => { await api(`/api/orgs/${o.id}/archive`, 'POST', {}); await refreshState(); }, t('보관했습니다')); };
  return (
    <div className="panel org-ed" style={{ ['--oc' as string]: o.color }}>
      <div className="org-ed-h">
        <span className="org-dot" style={{ background: f.color }}>{f.icon || initial(f.name)}</span>
        <input value={f.name} disabled={ro} onChange={(e) => setF({ ...f, name: e.target.value })} onBlur={blur('name')} aria-label={t('조직 이름')} />
        <span className="org-colors">{COLORS.map((c) => <button key={c} type="button" disabled={ro} className={`org-c${f.color === c ? ' on' : ''}`} style={{ background: c }} aria-label={c} onClick={() => { setF({ ...f, color: c }); void save({ color: c }); }} />)}</span>
        {o.id !== 'o-default' && !ro && <button type="button" className="btn" onClick={archive}>{t('보관')}</button>}
      </div>
      <div className="set-row"><label>{t('우선순위 가중치')}<small>{t('100 = 보통 · 높을수록 자리가 날 때 먼저 돌고 맥이 바쁠 때 나중에 멈춤')}</small></label>
        <span className="set-v"><input type="number" min={10} max={500} step={10} disabled={ro} value={f.weight} onChange={(e) => setF({ ...f, weight: Number(e.target.value) })} onBlur={blur('weight')} /></span></div>
      <div className="set-row"><label>{t('긴급은 조직과 상관없이 먼저')}<small>{t('끄면 이 조직의 긴급 팀도 가중치를 따름')}</small></label>
        <span className="set-v"><input className="switch" type="checkbox" disabled={ro} checked={f.urgent_first} onChange={(e) => { setF({ ...f, urgent_first: e.target.checked }); void save({ urgent_first: e.target.checked }); }} /></span></div>
      <div className="set-row"><label>{t('최소 1팀 보장')}<small>{t('이 조직에 도는 팀이 없으면 자리가 날 때 이 조직 팀을 먼저 · 빨강 구간에선 적용 안 함')}</small></label>
        <span className="set-v"><input className="switch" type="checkbox" disabled={ro} checked={f.guarantee} onChange={(e) => { setF({ ...f, guarantee: e.target.checked }); void save({ guarantee: e.target.checked }); }} /></span></div>
      <div className="set-row"><label>{t('총괄 모델')}<small>{t('비우면 총괄·엔진 설정을 따름')}</small></label>
        <span className="set-v"><select disabled={ro} value={f.po_model ?? ''} onChange={(e) => { const v = (e.target.value || null) as Model | null; setF({ ...f, po_model: v }); void save({ po_model: v }); }}><option value="">{t('전체 설정')}</option><option value="opus">Opus</option><option value="sonnet">Sonnet</option><option value="haiku">Haiku</option></select></span></div>
      <div className="set-row"><label>{t('팀 구성 자동 승인')}</label>
        <span className="set-v"><select disabled={ro} value={f.auto_approve === null ? '' : f.auto_approve ? 'on' : 'off'} onChange={(e) => { const v = e.target.value === '' ? null : e.target.value === 'on'; setF({ ...f, auto_approve: v }); void save({ auto_approve: v }); }}><option value="">{t('전체 설정')}</option><option value="on">{t('켜기')}</option><option value="off">{t('끄기')}</option></select></span></div>
      <div className="set-row"><label>{t('「내 환경」 팀에 사용자 MCP 허용')}<small>{t('켜면 「내 환경 그대로」 팀이 내 Claude Code 의 MCP 서버(설정·플러그인)를 씁니다 · claude.ai 계정 연결은 늘 막힘')}</small></label>
        <span className="set-v"><input className="switch" type="checkbox" disabled={ro} checked={!!f.user_mcp} onChange={(e) => { setF({ ...f, user_mcp: e.target.checked }); void save({ user_mcp: e.target.checked }); }} /></span></div>
      <div className="set-row"><label>{t('총괄이 권한 요청 판단')}<small>{t('켜면 팀의 명령 승인·임시 권한 요청을 이 조직 총괄이 근거와 함께 처리합니다(5분 안에 못 하면 사람에게 · 팀 채널에서 직접 답하면 그게 우선) · 비밀값·강제 push·보호 브랜치·결제·운영 배포·지우기 명령은 늘 사람에게')}</small></label>
        <span className="set-v">
          {snap.superByOrg?.[o.id]?.on
            // 슈퍼 권한이 켜진 동안은 함께 켜짐(잠금) — 끄거나 만료되면 아래 원래 값으로 돌아감
            ? <span className="small" title={t('슈퍼 권한이 켜진 동안 총괄 판단도 켜집니다 · 끄거나 만료되면 원래 값({v})으로 돌아갑니다', { v: f.po_permits ? t('켬') : t('끔') })}><input className="switch" type="checkbox" disabled checked aria-describedby={`pp-lock-${o.id}`} /> <span id={`pp-lock-${o.id}`} className="muted">🔒 {t('슈퍼 권한으로 켜짐')} · {t('원래 값 {v}', { v: f.po_permits ? t('켬') : t('끔') })}</span></span>
            : <input className="switch" type="checkbox" disabled={ro} checked={!!f.po_permits} onChange={(e) => { setF({ ...f, po_permits: e.target.checked }); void save({ po_permits: e.target.checked }); }} />}
        </span></div>
      <SuperCard o={o} s={snap.superByOrg?.[o.id]} ro={ro} />
      <PermitLog orgId={o.id} />
      {snap.todosByOrg?.[o.id] && <div className="set-row"><label htmlFor={`ta-${o.id}`}>{t('다음 할 일 자동으로 보내기')}<small>{t('팀이 완료를 보고하거나 쉬면 「시작 전」을 정한 순서대로 보냅니다(같은 영역끼리 최대 3개) · 끄면 직접 누르거나 총괄이 보낼 때만')}</small></label>
        <span className="set-v"><input id={`ta-${o.id}`} className="switch" type="checkbox" disabled={ro} checked={snap.todosByOrg[o.id]!.auto} onChange={(e) => { const on = e.target.checked; void act(async () => { await api(`/api/todos/auto?org=${o.id}`, 'PUT', { on }); await refreshState(); }, t('저장했습니다')); }} /></span></div>}
      <SplitCard o={o} v={snap.splitByOrg?.[o.id]} ro={ro} />
      <HoursCard o={o} v={snap.hoursByOrg?.[o.id]} teams={snap.teams.filter((tm) => (tm.org_id ?? 'o-default') === o.id)} ro={ro} />
      <label className="org-brief">{t('총괄 지시서(이 조직)')}<small className="muted">{t('이 조직 총괄이 늘 지킬 것 · 기획 문서 경로 등')}</small>
        <textarea rows={4} disabled={ro} value={f.po_brief} onChange={(e) => setF({ ...f, po_brief: e.target.value })} onBlur={blur('po_brief')} /></label>
      <div className="muted small">{t('프로젝트 {p} · 진행 중 팀 {n}', { p: snap.projects.filter((p) => (p.org_id ?? 'o-default') === o.id).length, n: snap.teams.filter((tm) => (tm.org_id ?? 'o-default') === o.id && !['done', 'failed', 'archived'].includes(tm.state)).length })}</div>
    </div>
  );
}

/** 이관(처음 한 번): 초안 고치기 → 백업하고 나누기 */
function Migration({ full, ro }: { full: StateSnapshot; ro: boolean }) {
  const [d, setD] = useState<OrgMigrationDraft | null>(null);
  const [orgs, setOrgs] = useState<{ key: string; name: string; color: string; po_brief?: string; default?: boolean }[]>([]);
  const [proj, setProj] = useState<Record<string, string>>({});
  const [teams, setTeams] = useState<Record<string, string>>({});
  const [props, setProps] = useState<Record<string, string>>({});
  const [know, setKnow] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const load = () => api<OrgMigrationDraft>('/api/orgs/migration').then((x) => {
    setD(x);
    setOrgs(x.orgs.map((o, i) => ({ key: o.key, name: o.name, color: o.color, default: i === 0 })));
    setProj(Object.fromEntries(x.projects.map((p) => [p.id, p.org])));
    setTeams(Object.fromEntries(x.unassigned.teams.map((tm) => [tm.id, x.orgs[0]!.key])));
    setProps(Object.fromEntries(x.unassigned.proposals.map((p) => [p.id, x.orgs[0]!.key])));
    setKnow(Object.fromEntries(x.knowledge.map((k) => [k.id, k.org ?? 'common'])));
  }).catch((e: unknown) => toast(e instanceof Error ? e.message : String(e), 'crit'));
  useEffect(() => { void load(); }, []);
  if (!d) return <div className="panel muted">{t('불러오는 중…')}</div>;
  if (d.migrated) return null;
  const plan = () => ({ orgs, projects: proj, teams, proposals: props, knowledge: know });
  const keyOpts = (extra?: [string, string]) => <>{orgs.map((o) => <option key={o.key} value={o.key}>{o.name}</option>)}{extra && <option value={extra[0]}>{extra[1]}</option>}</>;
  const addOrg = () => { const key = String.fromCharCode(65 + orgs.length); setOrgs([...orgs, { key, name: t('새 조직 {k}', { k: key }), color: COLORS[orgs.length % COLORS.length]! }]); };
  const run = () => {
    if (!confirm(t('DB 를 백업하고 조직을 나눌까요?\n\n· 지금 총괄 대화는 「{name}」에 남고, 진행 중인 일·미결 요약을 받아 새 세션으로 이어 갑니다.\n· 다른 조직 총괄은 새로 시작합니다.\n· 「조직 합치기」로 되돌릴 수 있습니다.', { name: orgs.find((o) => o.default)?.name ?? orgs[0]!.name }))) return;
    setBusy(true);
    void act(async () => {
      const r = await api<{ backup: string; summary: string }>('/api/orgs/migrate', 'POST', plan());
      await refreshState();
      toast(t('백업: {b}', { b: r.backup }), 'info');
    }, t('조직을 나눴습니다')).finally(() => setBusy(false));
  };
  const saveDraft = () => act(async () => { await api('/api/orgs/migration', 'PUT', plan()); }, t('초안을 저장했습니다'));
  return (
    <div className="panel org-mig">
      <h3>{t('조직 나누기(처음 한 번)')}</h3>
      <p className="muted small">{t('지금은 모든 것이 한 조직에 있습니다. 아래 초안을 확인하고 「백업하고 나누기」를 누르면 나뉩니다. 누르기 전에는 아무것도 바뀌지 않습니다.')}</p>
      <h4>{t('조직')}</h4>
      <table className="org-tbl"><tbody>
        {orgs.map((o, i) => (
          <tr key={o.key}>
            <td><input type="color" value={o.color} disabled={ro} onChange={(e) => setOrgs(orgs.map((x, j) => (j === i ? { ...x, color: e.target.value } : x)))} aria-label={t('색')} /></td>
            <td><input value={o.name} disabled={ro} onChange={(e) => setOrgs(orgs.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} aria-label={t('조직 이름')} /></td>
            <td><label className="small"><input type="radio" name="org-def" disabled={ro} checked={!!o.default} onChange={() => setOrgs(orgs.map((x, j) => ({ ...x, default: j === i })))} /> {t('지금 총괄 대화를 이어받음')}</label></td>
            <td><input className="org-brief-in" placeholder={t('총괄 지시서(선택)')} value={o.po_brief ?? ''} disabled={ro} onChange={(e) => setOrgs(orgs.map((x, j) => (j === i ? { ...x, po_brief: e.target.value } : x)))} /></td>
            <td>{orgs.length > 1 && !o.default && <button type="button" className="tm-ib" disabled={ro} aria-label={t('빼기')} onClick={() => setOrgs(orgs.filter((_, j) => j !== i))}>×</button>}</td>
          </tr>
        ))}
      </tbody></table>
      {!ro && <button type="button" className="btn" onClick={addOrg}>+ {t('조직 추가')}</button>}
      <h4>{t('프로젝트 → 조직')} <small className="muted">{t('그 프로젝트의 직속 팀·업무 팀·기록이 함께 갑니다')}</small></h4>
      <table className="org-tbl"><tbody>{d.projects.map((p) => (
        <tr key={p.id}><td>{p.name}</td><td><select disabled={ro} value={proj[p.id] ?? orgs[0]!.key} onChange={(e) => setProj({ ...proj, [p.id]: e.target.value })}>{keyOpts()}</select></td>
          <td className="muted small">{d.standing.filter((s) => s.project_id === p.id).map((s) => s.name).join(', ')}</td></tr>
      ))}</tbody></table>
      {(d.unassigned.teams.length > 0 || d.unassigned.proposals.length > 0) && <>
        <h4>{t('미분류 — 프로젝트 없는 팀·제안')}</h4>
        <table className="org-tbl"><tbody>
          {d.unassigned.teams.map((tm) => <tr key={tm.id}><td>{tm.name} <span className="muted small">{tm.lifetime === 'standing' ? t('직속') : t('업무')} · {tm.state}</span></td><td><select disabled={ro} value={teams[tm.id]} onChange={(e) => setTeams({ ...teams, [tm.id]: e.target.value })}>{keyOpts()}</select></td></tr>)}
          {d.unassigned.proposals.map((p) => <tr key={p.id}><td>{p.title} <span className="muted small">{t('제안')} · {p.status}</span></td><td><select disabled={ro} value={props[p.id]} onChange={(e) => setProps({ ...props, [p.id]: e.target.value })}>{keyOpts()}</select></td></tr>)}
        </tbody></table>
      </>}
      <h4>{t('총괄 기억')} <small className="muted">{t('공통 = 모든 조직 총괄이 읽음(지우기는 사용자만)')}</small></h4>
      <table className="org-tbl"><tbody>{d.knowledge.map((k) => (
        <tr key={k.id}><td>{k.name} <span className="muted small">{k.kind === 'skill' ? t('스킬') : t('메모')}</span></td><td><select disabled={ro} value={know[k.id] ?? 'common'} onChange={(e) => setKnow({ ...know, [k.id]: e.target.value })}>{keyOpts(['common', t('공통')])}</select></td></tr>
      ))}</tbody></table>
      {d.busyTeams > 0 && <div className="rg warn small">{t('지금 일하는 팀이 {n}개 있습니다. 일이 끝난 뒤에 나눌 수 있습니다.', { n: d.busyTeams })}</div>}
      {!ro && <div className="org-mig-acts">
        <button type="button" className="btn" onClick={() => void saveDraft()}>{t('초안 저장')}</button>
        <button type="button" className="btn primary" disabled={busy || d.busyTeams > 0} onClick={run}>{busy ? t('나누는 중…(총괄 요약 포함 1~2분)') : t('백업하고 나누기')}</button>
      </div>}
    </div>
  );
}

/** 설정 › 조직 */
export function OrgSettings({ snap, full, ro }: { snap: StateSnapshot; full: StateSnapshot; ro: boolean }) {
  const orgs = full.orgs ?? [];
  const [name, setName] = useState('');
  const add = () => { const n = name.trim(); if (!n) return; void act(async () => { const o = await api<OrgView>('/api/orgs', 'POST', { name: n, color: COLORS[orgs.length % COLORS.length] }); setName(''); await refreshState(); setOrg(o.id); }, t('조직을 만들었습니다')); };
  const merge = () => { if (confirm(t('모든 조직을 첫 조직 하나로 합칠까요? 먼저 DB 를 백업합니다. 다른 조직은 보관됩니다.'))) void act(async () => { const r = await api<{ backup: string }>('/api/orgs/merge', 'POST', {}); await refreshState(); setOrg('o-default'); toast(t('백업: {b}', { b: r.backup }), 'info'); }, t('조직을 합쳤습니다')); };
  const move = (kind: 'projects' | 'teams', id: string, org: string) => act(async () => { await api(`/api/${kind}/${id}/org`, 'POST', { org_id: org }); await refreshState(); }, t('옮겼습니다'));
  const loose = full.teams.filter((tm) => !tm.project_id && tm.state !== 'archived');
  return (
    <Section title={t('조직')} sub={t('조직마다 총괄·직속 팀·업무 팀·기억이 따로 · 자원 엔진·AI 계정·알림·터미널은 공통')}>
      {ro && <div className="ro-note">{t('조직 만들기·옮기기·나누기는 맥에서만 할 수 있습니다.')}</div>}
      <Migration full={full} ro={ro} />
      <div className="org-eds">{orgs.map((o) => <OrgEditor key={o.id} o={o} ro={ro} snap={full} />)}</div>
      {!ro && <div className="panel org-add"><input value={name} placeholder={t('새 조직 이름')} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') add(); }} /><button type="button" className="btn" onClick={add}>+ {t('조직 만들기')}</button></div>}
      {orgs.length > 1 && <div className="panel"><h3>{t('옮기기')}</h3>
        <table className="org-tbl"><tbody>
          {full.projects.map((p) => <tr key={p.id}><td>{p.name} <span className="muted small">{t('프로젝트')}</span></td><td><select disabled={ro} value={p.org_id ?? 'o-default'} onChange={(e) => void move('projects', p.id, e.target.value)}>{orgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select></td></tr>)}
          {loose.map((tm) => <tr key={tm.id}><td>{tm.name} <span className="muted small">{t('프로젝트 없는 팀')}</span></td><td><select disabled={ro} value={tm.org_id ?? 'o-default'} onChange={(e) => void move('teams', tm.id, e.target.value)}>{orgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select></td></tr>)}
        </tbody></table>
      </div>}
      {orgs.length > 1 && !ro && <div className="panel"><h3>{t('되돌리기')}</h3><p className="muted small">{t('모든 프로젝트·팀·기록·대화를 첫 조직으로 합치고 다른 조직은 보관합니다. 먼저 DB 를 백업합니다(~/.hivelane/backups).')}</p><button type="button" className="btn" onClick={merge}>{t('조직 합치기')}</button></div>}
      <div className="muted small org-note">{t('지금 보고 있는 조직: {name}', { name: orgs.find((o) => o.id === currentOrg.get())?.name ?? '-' })} · {t('프로젝트 {n}개', { n: snap.projects.length })}</div>
    </Section>
  );
}

/** 「할 일」 위: 다른 조직에서 내 답이 필요한 것 한 줄 */
export function OtherOrgsNote({ full }: { full: StateSnapshot }) {
  const cur = useBox(currentOrg);
  const others = (full.orgs ?? []).filter((o) => o.id !== cur).map((o) => ({ o, n: orgNeeds(full, o.id) })).filter((x) => x.n > 0);
  if (!others.length) return null;
  return (
    <div className="org-other">
      {others.map(({ o, n }) => <button key={o.id} type="button" className="org-other-b" style={{ ['--oc' as string]: o.color }} onClick={() => switchOrg(o.id)}><span className="org-pick-dot" aria-hidden="true" />{t('「{name}」 내 답 필요 {n}', { name: o.name, n })}</button>)}
    </div>
  );
}

interface PermitRow { id: number; team_name: string; kind: string; subject: string; decision: string; by: string; reason: string; scope: string | null; created_at: string }
const DECISION: Record<string, string> = { po_review: '총괄에게 넘김', approve: '승인', deny: '거절', handoff: '사람에게 넘김', hard: '위험 — 사람에게', super: '슈퍼 권한 자동 허용', on: '슈퍼 권한 켬', off: '슈퍼 권한 끔' };
/** 권한 판단 기록 — 카드형 목록(긴 명령은 말줄임 + 누르면 펼침·복사, 근거도 길면 접기). 카드 폭 안에서만 · 휴대폰도 같은 카드 */
function PermitLog({ orgId }: { orgId: string }) {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<PermitRow[] | null>(null);
  useEffect(() => { if (open) void api<PermitRow[]>(`/api/orgs/${orgId}/permits`).then(setRows).catch(() => setRows([])); }, [open, orgId]);
  return (
    <details className="org-permits" onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
      <summary className="small muted">{t('권한 판단 기록')}</summary>
      {!rows ? <div className="small muted">{t('불러오는 중…')}</div> : !rows.length ? <div className="small muted">{t('기록이 없습니다')}</div> : (
        <ul className="pl-list">{rows.map((r) => <PermitItem key={r.id} r={r} />)}</ul>
      )}
    </details>
  );
}

function PermitItem({ r }: { r: PermitRow }) {
  const [cmd, setCmd] = useState(false);
  const [why, setWhy] = useState(false);
  const subject = r.kind === 'tools' ? `${t('권한')}: ${r.subject}` : r.subject;
  const long = subject.length > 90;
  const longWhy = r.reason.length > 120;
  const tone = r.decision === 'approve' || r.decision === 'super' ? 'ok' : r.decision === 'deny' ? 'no' : r.decision === 'hard' || r.decision === 'handoff' ? 'human' : '';
  const copy = (el: Element | null | undefined) => void import('./copy.ts').then((m) => m.copyWithToast(subject, { select: el }));
  return (
    <li className={`pl-item ${tone}`}>
      <div className="pl-h">
        <span className="mono muted">{r.created_at.slice(5, 16).replace('T', ' ')}</span>
        <span className="pl-team">{r.team_name}</span>
        <b className="pl-dec">{t(DECISION[r.decision] ?? r.decision)}{r.scope === 'task' ? ` · ${t('이 작업 동안')}` : ''}</b>
        <span className="muted">{r.by}</span>
      </div>
      {subject && (cmd || !long
        ? (
          <div className="pl-cmd-full">
            <pre className="mono">{subject}</pre>
            <span className="pl-acts">
              {long && <button type="button" className="linkish small" onClick={() => setCmd(false)}>{t('접기')}</button>}
              <button type="button" className="linkish small" onClick={(e) => copy(e.currentTarget.closest('.pl-cmd-full')?.querySelector('pre'))}>{t('복사')}</button>
            </span>
          </div>
        )
        : <button type="button" className="pl-cmd mono" title={t('눌러서 전체 보기')} onClick={() => setCmd(true)}>{subject}</button>)}
      {r.reason && (
        <div className="pl-why">
          <span className={longWhy && !why ? 'clamp' : ''}>{r.reason}</span>
          {longWhy && <button type="button" className="linkish small" onClick={() => setWhy((v) => !v)}>{why ? t('접기') : t('더 보기')}</button>}
        </div>
      )}
    </li>
  );
}

type SuperS = NonNullable<NonNullable<StateSnapshot['superByOrg']>[string]>;
const untilText = (u: string | null) => (u ? new Date(u).toLocaleString(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : t('계속'));
const putSuper = (orgId: string, body: Record<string, unknown>, msg?: string) => act(async () => { await api(`/api/orgs/${orgId}/super`, 'PUT', body); await refreshState(); }, msg);

/** 화면 맨 위: 지금 조직의 슈퍼 권한이 켜져 있으면 눈에 띄게 + 한 번에 끄기 */
export function SuperBanner({ full, org }: { full: StateSnapshot; org: string }) {
  const s = full.superByOrg?.[org];
  if (!s?.on) return null;
  return (
    <div className="super-bar" role="status">
      <b>⚡ {t('슈퍼 권한 ON')}</b>
      <span>{t('만료 {t}', { t: untilText(s.until) })} · {t('돈이 오가는 일만 사람에게 · 그 밖의 권한 요청은 자동 허용')}{!s.safeSecrets || !s.safeDestructive ? ` · ${t('안전 하위 옵션 일부 꺼짐')}` : ''}</span>
      <span className="super-acts"><button className="btn" type="button" onClick={() => void putSuper(org, { on: false }, t('슈퍼 권한을 껐습니다'))}>{t('끄기')}</button><a className="btn" href={`#super-${org}`}>{t('기간 바꾸기')}</a></span>
    </div>
  );
}

/** 설정 › 조직: 슈퍼 권한(원격은 확인 화면으로 · 하위 옵션은 맥에서만 · 확인 창 · 기간 · 안전 하위 옵션) */
function SuperCard({ o, s, ro }: { o: OrgView; s: SuperS | null | undefined; ro: boolean }) {
  const [dur, setDur] = useState<'1h' | 'today' | '7d' | 'forever'>('1h');
  const [secrets, setSecrets] = useState(s?.safeSecrets ?? true);
  const [destr, setDestr] = useState(s?.safeDestructive ?? true);
  const [prodTerm, setProdTerm] = useState(s?.autoProdTerminal ?? false);
  const [warn, setWarn] = useState(s?.warnSoon ?? true);
  const on = !!s?.on;
  const turnOn = () => {
    if (!confirm(t('「{org}」에 슈퍼 권한을 켤까요?\n\n돈이 오가는 일(결제·구매·구독·송금·환불·결제 수단·유료 플랜·광고비)만 빼고, 팀·총괄의 모든 권한 요청(명령 승인·임시 권한·외부 연결 쓰기·브라우저 행동·push·릴리스·배포)을 묻지 않고 허용합니다. 모든 자동 허용은 기록됩니다.', { org: o.name }))) return;
    void putSuper(o.id, { on: true, duration: dur, safeSecrets: secrets, safeDestructive: destr, autoProdTerminal: prodTerm, warnSoon: warn }, t('슈퍼 권한을 켰습니다'));
  };
  return (
    <div className={`super-card${on ? ' on' : ''}`}>
      <div className="set-row"><label>⚡ {t('슈퍼 권한')}<small>{t('돈이 오가는 일만 빼고 모든 권한 요청을 묻지 않고 허용(기존 하드 차단 포함) · 우선순위: 슈퍼 권한 > 총괄 판단 > 사람 · 휴대폰에서도 켜고 끌 수 있고, 아래 안전 옵션은 맥에서만 바꿉니다')}</small></label>
        <span className="set-v">{on ? <><b className="crit-t">{t('켜짐 · 만료 {t}', { t: untilText(s!.until) })}</b> <button className="btn" type="button" onClick={() => void putSuper(o.id, { on: false }, t('슈퍼 권한을 껐습니다'))}>{t('끄기')}</button> <a className="btn" href={`#super-${o.id}`}>{t('기간 바꾸기')}</a></> : !ro ? (
          <>
            <select value={dur} onChange={(e) => setDur(e.target.value as typeof dur)} aria-label={t('기간')}><option value="1h">{t('1시간')}</option><option value="today">{t('오늘')}</option><option value="7d">{t('7일')}</option><option value="forever">{t('계속')}</option></select>
            <button className="btn" type="button" onClick={turnOn}>{t('켜기')}</button>
          </>
        ) : <a className="btn" href={`#super-${o.id}`}>{t('켜기')}…</a>}</span></div>
      <div className="super-sub small">
        <label className="chk"><input type="checkbox" disabled={ro} checked={on ? s!.safeSecrets : secrets} onChange={(e) => (on ? void putSuper(o.id, { on: true, safeSecrets: e.target.checked }) : setSecrets(e.target.checked))} />{t('비밀값·토큰을 밖으로 보내는 행동은 계속 막기')}</label>
        <label className="chk"><input type="checkbox" disabled={ro} checked={on ? s!.safeDestructive : destr} onChange={(e) => (on ? void putSuper(o.id, { on: true, safeDestructive: e.target.checked }) : setDestr(e.target.checked))} />{t('강제·삭제 push, 보호 브랜치 push, 되돌리기 어려운 삭제(루트 rm -rf·DB drop)는 계속 막기')}</label>
        <label className="chk"><input type="checkbox" disabled={ro} checked={on ? !!s!.autoProdTerminal : prodTerm} onChange={(e) => (on ? void putSuper(o.id, { on: true, autoProdTerminal: e.target.checked }) : setProdTerm(e.target.checked))} />{t('운영 서버(SSH) 터미널에서 총괄이 실행하는 명령도 묻지 않기(기본: 슈퍼 권한이어도 매번 허락)')}</label>
        <label className="chk"><input type="checkbox" disabled={ro} checked={on ? s!.warnSoon !== false : warn} onChange={(e) => (on ? void putSuper(o.id, { on: true, warnSoon: e.target.checked }) : setWarn(e.target.checked))} />{t('만료 15분 전에 알림(만료되어 꺼질 때는 늘 알림)')}</label>
        <span className="muted">{t('「돈 빼고 전부」를 원하면 위 두 칸을 끄세요. 끄면 그 행동도 묻지 않고 실행됩니다.')} {t('켜진 동안 「총괄이 권한 요청 판단」도 함께 켜져, 슈퍼 권한이 자동 허용하지 못한 요청 중 총괄이 판단할 수 있는 것은 총괄이 처리합니다.')}</span>
      </div>
    </div>
  );
}

type Dur = '1h' | 'today' | '7d' | 'forever';
interface SuperPlan { until: Record<Dur, string | null>; safeSecrets: boolean; safeDestructive: boolean; autoProdTerminal: boolean }
/** 이 기기의 푸시 주소(누른 기기에는 「켜졌습니다」 알림을 보내지 않게) */
const myEndpoint = async (): Promise<string | undefined> => { try { return (await (await navigator.serviceWorker?.getRegistration('/sw.js'))?.pushManager.getSubscription())?.endpoint; } catch { return undefined; } };

/** 슈퍼 권한 켜기·기간 바꾸기 확인 화면(휴대폰 · 만료 알림에서도 열린다). 기간 고르기 → 한 번 더 확인 */
export function SuperPage({ full, id }: { full: StateSnapshot; id: string }) {
  const o = full.orgs?.find((x) => x.id === id);
  const s = full.superByOrg?.[id];
  const [plan, setPlan] = useState<SuperPlan | null>(null);
  const [dur, setDur] = useState<Dur>('1h');
  const [sure, setSure] = useState(false);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  // 끝나는 시각은 서버(맥) 시계로. 화면을 오래 두면 달라지므로 확인 단계에서 다시 받는다
  useEffect(() => { void act(async () => setPlan(await api<SuperPlan>(`/api/orgs/${id}/super`))); }, [id, sure]);
  // 두 번 두드려 그대로 켜지지 않게 확인 단추는 잠시 뒤에 눌린다
  useEffect(() => { setReady(false); if (!sure) return; const h = setTimeout(() => setReady(true), 900); return () => clearTimeout(h); }, [sure]);
  if (!o) return <p className="muted">{t('조직이 없습니다')}</p>;
  const on = !!s?.on;
  const until = plan ? (dur === 'forever' ? t('끌 때까지 꺼지지 않습니다') : t('{t} 에 꺼집니다', { t: untilText(plan.until[dur]) })) : '…';
  const go2 = async () => {
    setBusy(true);
    const ok = await act(async () => { await api(`/api/orgs/${id}/super`, 'PUT', { on: true, duration: dur, confirm: true, endpoint: await myEndpoint() }); await refreshState(); return true; }, on ? t('슈퍼 권한 기간을 바꿨습니다') : t('슈퍼 권한을 켰습니다'));
    setBusy(false);
    if (ok) setSure(false);
  };
  return (
    <section className="super-page">
      <h2>⚡ {t('슈퍼 권한')} · {o.name}</h2>
      {on && <div className="super-now"><b>{t('켜짐 · 만료 {t}', { t: untilText(s!.until) })}</b><button className="btn" type="button" onClick={() => void putSuper(id, { on: false }, t('슈퍼 권한을 껐습니다'))}>{t('끄기')}</button></div>}
      <h3>{t('묻지 않고 진행됩니다')}</h3>
      <ul>
        <li>{t('push · PR 병합 · 릴리스')}</li>
        <li>{t('운영 명령(배포 · 인프라 · 운영 DB)')}</li>
        <li>{t('외부 연결에 쓰기(보내기 · 고치기 · 지우기)')}</li>
        <li>{t('브라우저에서 누르기 · 저장 · 스크립트')}</li>
        {plan && !plan.safeSecrets && <li className="crit-t">⚠ {t('비밀값·토큰을 밖으로 보내는 행동(맥에서 막기를 꺼 둠)')}</li>}
        {plan && !plan.safeDestructive && <li className="crit-t">⚠ {t('강제·삭제 push, 보호 브랜치 push, 되돌리기 어려운 삭제(맥에서 막기를 꺼 둠)')}</li>}
        {plan?.autoProdTerminal && <li className="crit-t">⚠ {t('운영 서버(SSH) 터미널에서 총괄이 실행하는 명령(맥에서 켜 둠)')}</li>}
      </ul>
      <h3>{t('계속 묻거나 막습니다')}</h3>
      <ul>
        <li>{t('묻기: 돈이 나가는 일(결제 · 구매 · 환불 · 유료 플랜 · 광고비). 「항상 허락」해 둔 것은 묻지 않습니다')}</li>
        {plan && !plan.autoProdTerminal && <li>{t('묻기: 운영 서버(SSH) 터미널에서 총괄이 실행하는 명령')}</li>}
        {plan?.safeSecrets && <li>{t('막기: 비밀값·토큰을 밖으로 보내기')}</li>}
        {plan?.safeDestructive && <li>{t('막기: 강제·삭제 push, 보호 브랜치 push, 되돌리기 어려운 삭제')}</li>}
      </ul>
      <p className="super-limit">{t('한계: 내용이 보이지 않는 스크립트가 결제를 하면 막지 못합니다.')}</p>
      {!sure ? (
        <>
          <div className="super-durs" role="radiogroup" aria-label={t('기간')}>
            {([['1h', t('1시간')], ['today', t('오늘')], ['7d', t('7일')], ['forever', t('계속')]] as const).map(([k, l]) => <button key={k} type="button" role="radio" aria-checked={dur === k} className="btn" onClick={() => setDur(k)}>{l}</button>)}
          </div>
          <p className={dur === 'forever' ? 'crit-t' : 'muted'}><b>{until}</b></p>
          <button className="btn super-go" type="button" disabled={!plan} onClick={() => setSure(true)}>{on ? t('기간 바꾸기') : t('켜기')}…</button>
        </>
      ) : (
        <div className="super-sure" role="alertdialog" aria-label={t('한 번 더 확인')}>
          <b>{on ? t('「{org}」의 슈퍼 권한 기간을 바꿀까요?', { org: o.name }) : t('「{org}」에 슈퍼 권한을 켤까요?', { org: o.name })}</b>
          <p className={dur === 'forever' ? 'crit-t' : ''}><b>{until}</b></p>
          <button className="btn super-go" type="button" onClick={() => setSure(false)}>{t('취소')}</button>
          <button className="btn danger super-go" type="button" disabled={!ready || busy || !plan} onClick={() => void go2()}>{on ? t('네, 기간을 바꿉니다') : t('네, 켭니다')}</button>
        </div>
      )}
    </section>
  );
}
