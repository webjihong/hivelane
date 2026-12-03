/**
 * 설정 › 연결 — 외부 MCP 서비스 등록·토큰(키체인)·연결 시험·조직별 켜기·「허락·자동 승인한 항목」 되돌리기·기다리는 승인.
 * 토큰은 맥에서만 입력하고 화면·응답에 다시 보이지 않는다(「있음」만).
 */
import { useEffect, useMemo, useState } from 'react';
import type { McpAccess, McpApprovalView, McpCatalogView, McpCategory, McpConnectionView, McpGrantView, StateSnapshot } from '../../shared/types.ts';
import { t } from './i18n.ts';
import { act, api, snapshot, toast, useBox } from './store.ts';
import { Section } from './ui.tsx';

interface McpState { catalog: McpCatalogView[]; connections: McpConnectionView[]; grants: McpGrantView[]; approvals: McpApprovalView[] }

export const ACCESS_LABEL: Record<McpAccess, string> = { none: '없음', read: '읽기만', write: '쓰기 허용' };
const CAT_LABEL: Record<McpCategory, string> = {
  comm: '소통·문서', issues: '이슈·일정', dev: '개발·배포', ops: '운영·감시', design: '디자인', db: '데이터베이스', pay: '결제·고객 관리', workflow: '워크플로우', devtools: '개발 도구', browser: '브라우저', custom: '직접 추가',
};
const STATUS_LABEL: Record<McpConnectionView['status'], string> = { new: '시험 전', ok: '연결됨', expired: '만료', error: '실패', 'needs-login': '로그인 필요' };
const AUTH_LABEL: Record<McpCatalogView['auth'], string> = { token: '토큰', oauth: '로그인', 'oauth-app': '앱 등록 + 로그인', none: '인증 없음' };
const CLS_LABEL = { read: '읽기', write: '쓰기', danger: '위험' } as const;

let cache: McpState | null = null;
const subs = new Set<(s: McpState) => void>();
async function loadMcp(): Promise<McpState | null> {
  try { cache = await api<McpState>('/api/mcp'); subs.forEach((f) => f(cache!)); return cache; } catch { return null; }
}
function useMcp(): McpState | null {
  const [s, setS] = useState<McpState | null>(cache);
  useEffect(() => { subs.add(setS); void loadMcp(); const iv = setInterval(() => void loadMcp(), 15_000); return () => { subs.delete(setS); clearInterval(iv); }; }, []);
  return s;
}
/** 템플릿 역할 권한에 보여 줄 서비스(등록된 연결이 있는 것) */
export function useConnectedServices(): { service: string; name: string }[] {
  const s = useMcp();
  return useMemo(() => {
    if (!s) return [];
    const seen = new Set(s.connections.map((c) => c.service));
    return s.catalog.filter((c) => seen.has(c.service)).map((c) => ({ service: c.service, name: c.name }));
  }, [s]);
}

export function ConnectionsSection({ snap: scoped, ro }: { snap: StateSnapshot; ro: boolean }) {
  // 연결은 플랫폼 공통 — 모든 조직을 보여 준다
  const snap = useBox(snapshot) ?? scoped;
  const s = useMcp();
  const [cat, setCat] = useState<McpCategory | 'all'>('all');
  if (!s) return <Section title={t('연결')}><div className="panel muted">{t('불러오는 중…')}</div></Section>;
  const cats = [...new Set(s.catalog.map((c) => c.category))];
  const shown = s.catalog.filter((c) => cat === 'all' || c.category === cat).sort((a, b) => a.phase - b.phase);
  const orgs = snap.orgs ?? [];
  return (
    <Section title={t('연결')} sub={t('외부 서비스(MCP)를 총괄·팀 도구로 · 토큰은 맥 키체인에만 · 조직마다 켜고 계정을 고름')}>
      {s.approvals.length > 0 && <Approvals list={s.approvals} snap={snap} />}
      <div className="mc-cats" role="tablist">
        <button type="button" role="tab" aria-selected={cat === 'all'} className={`mc-cat${cat === 'all' ? ' on' : ''}`} onClick={() => setCat('all')}>{t('전체')}</button>
        {cats.map((c) => <button key={c} type="button" role="tab" aria-selected={cat === c} className={`mc-cat${cat === c ? ' on' : ''}`} onClick={() => setCat(c)}>{t(CAT_LABEL[c])}</button>)}
      </div>
      <div className="mc-grid">
        {shown.map((c) => <ServiceCard key={c.service} c={c} conns={s.connections.filter((x) => x.service === c.service)} orgs={orgs} ro={ro} />)}
      </div>
      <Grants grants={s.grants} conns={s.connections} orgs={orgs} ro={ro} />
    </Section>
  );
}

function ServiceCard({ c, conns, orgs, ro }: { c: McpCatalogView; conns: McpConnectionView[]; orgs: NonNullable<StateSnapshot['orgs']>; ro: boolean }) {
  const [url, setUrl] = useState('');
  const [label, setLabel] = useState('');
  const soon = c.phase !== 1;
  const add = () => act(async () => {
    await api('/api/mcp/connections', 'POST', { service: c.service, label: label.trim() || undefined, ...(c.service === 'custom' ? { url: url.trim() } : {}) });
    setUrl(''); setLabel('');
    await loadMcp();
  }, t('연결을 추가했습니다'));
  return (
    <div className={`panel mc-card${soon ? ' soon' : ''}`}>
      <div className="mc-h">
        <b>{c.service === 'custom' ? t('직접 추가') : c.name}</b>
        {c.service !== 'custom' && <span className="chip">{t(CAT_LABEL[c.category])}</span>}
        {c.service !== 'custom' && <span className="chip">{c.transport === 'http' ? t('공식 원격') : t('로컬 실행')}</span>}
        <span className="chip">{t(AUTH_LABEL[c.auth])}{c.tokenOk ? ` · ${t('토큰도 됨')}` : ''}</span>
        {soon && <span className="chip muted">{t('준비 중')}</span>}
        {c.docs && <a className="small" href={c.docs} target="_blank" rel="noreferrer">{t('문서')}</a>}
      </div>
      {conns.map((x) => <ConnRow key={x.id} c={c} x={x} orgs={orgs} ro={ro} />)}
      {!soon && !ro && (
        <div className="mc-add">
          <input className="txt short" value={label} maxLength={60} placeholder={t('계정 이름(예: 회사)')} onChange={(e) => setLabel(e.target.value)} aria-label={t('계정 이름')} />
          {c.service === 'custom' && <input className="txt grow" value={url} placeholder="https://…/mcp" onChange={(e) => setUrl(e.target.value)} aria-label={t('MCP 서버 주소')} />}
          <button className="btn" type="button" disabled={c.service === 'custom' && !/^https?:\/\//.test(url.trim())} onClick={() => void add()}>+ {t('계정 추가')}</button>
        </div>
      )}
    </div>
  );
}

function ConnRow({ c, x, orgs, ro }: { c: McpCatalogView; x: McpConnectionView; orgs: NonNullable<StateSnapshot['orgs']>; ro: boolean }) {
  const [secret, setSecret] = useState('');
  const [tools, setTools] = useState(false);
  const [busy, setBusy] = useState(false);
  const tokenAuth = c.auth === 'token' || c.tokenOk || c.service === 'custom';
  const saveSecret = () => act(async () => { await api(`/api/mcp/connections/${x.id}/secret`, 'PUT', { secret: secret.trim() || null }); setSecret(''); await loadMcp(); }, t('키체인에 저장했습니다'));
  const test = async () => { setBusy(true); await act(async () => { const r = await api<{ ok: boolean; note: string | null; tools: unknown[] }>(`/api/mcp/connections/${x.id}/test`, 'POST', {}); await loadMcp(); if (!r.ok) throw new Error(r.note ?? t('연결 실패')); return r; }, t('연결됐습니다')); setBusy(false); };
  const remove = () => { if (confirm(t('「{label}」 연결을 지울까요? 키체인의 토큰도 지웁니다.', { label: x.label }))) void act(async () => { await api(`/api/mcp/connections/${x.id}`, 'DELETE'); await loadMcp(); }, t('지웠습니다')); };
  const setOrg = (org: string, patch: { enabled?: boolean; po_enabled?: boolean }) => act(async () => { await api(`/api/mcp/orgs/${org}/${x.id}`, 'PUT', patch); await loadMcp(); });
  const counts = { read: x.tools.filter((tl) => tl.cls === 'read').length, write: x.tools.filter((tl) => tl.cls === 'write').length, danger: x.tools.filter((tl) => tl.cls === 'danger').length };
  return (
    <div className="mc-conn">
      <div className="mc-conn-h">
        <span className={`mc-st ${x.status}`}>● {t(STATUS_LABEL[x.status])}</span>
        <b>{x.label}</b>
        {x.account_name && <span className="muted small">{x.account_name}</span>}
        {x.url && c.service === 'custom' && <span className="mono small muted">{x.url}</span>}
        <span className="small muted">{x.secret_set ? t('토큰 있음(키체인)') : c.auth === 'none' ? '' : t('토큰 없음')}</span>
        {x.status_note && <span className="small muted" title={x.status_note}>· {x.status_note.slice(0, 80)}</span>}
      </div>
      {!ro && (
        <div className="mc-conn-a">
          {tokenAuth && <input className="txt" type="password" autoComplete="off" value={secret} placeholder={c.tokenHint ? t(c.tokenHint) : t('토큰')} onChange={(e) => setSecret(e.target.value)} aria-label={t('토큰')} />}
          {tokenAuth && <button className="btn" type="button" disabled={!secret.trim()} onClick={() => void saveSecret()}>{t('토큰 저장')}</button>}
          {(c.auth === 'oauth' || c.auth === 'oauth-app') && <span className="small muted" title={t('로그인 연결은 다음 단계에서 열립니다')}>{t('로그인(준비 중)')}</span>}
          <button className="btn" type="button" disabled={busy || (!x.secret_set && c.auth !== 'none')} onClick={() => void test()}>{busy ? t('시험 중…') : t('연결 시험')}</button>
          <button className="btn" type="button" onClick={remove}>{t('해제')}</button>
        </div>
      )}
      <div className="mc-orgs">
        {orgs.map((o) => {
          const m = x.orgs.find((y) => y.org_id === o.id);
          return (
            <span key={o.id} className="mc-org">
              <span className="org-dot sm" style={{ background: o.color }} aria-hidden="true" />
              <label className="chk small"><input type="checkbox" disabled={ro} checked={!!m?.enabled} onChange={(e) => void setOrg(o.id, { enabled: e.target.checked })} />{o.name}</label>
              {m?.enabled && <label className="chk small muted" title={t('총괄도 이 연결을 씀(읽기 · 쓰기는 매번 허락)')}><input type="checkbox" disabled={ro} checked={m.po_enabled} onChange={(e) => void setOrg(o.id, { po_enabled: e.target.checked })} />{t('총괄도')}</label>}
            </span>
          );
        })}
      </div>
      {x.tools.length > 0 && (
        <div className="mc-tools">
          <button type="button" className="linkish small" onClick={() => setTools((v) => !v)}>{t('도구 {n}개 · 읽기 {r} · 쓰기 {w} · 위험 {d}', { n: x.tools.length, r: counts.read, w: counts.write, d: counts.danger })} {tools ? '▴' : '▾'}</button>
          {tools && <div className="mc-tool-list">{x.tools.map((tl) => <span key={tl.name} className={`mc-tool ${tl.cls}`} title={t(CLS_LABEL[tl.cls])}>{tl.name}</span>)}</div>}
        </div>
      )}
    </div>
  );
}

function Grants({ grants, conns, orgs, ro }: { grants: McpGrantView[]; conns: McpConnectionView[]; orgs: NonNullable<StateSnapshot['orgs']>; ro: boolean }) {
  if (!grants.length) return null;
  const name = (key: string) => { const [id, tool] = key.split(':'); const c = conns.find((x) => x.id === id); return `${c?.label ?? id} · ${tool}`; };
  const revoke = (g: McpGrantView) => act(async () => { await api('/api/mcp/grants', 'DELETE', { org_id: g.org_id, grant_key: g.grant_key }); await loadMcp(); }, t('되돌렸습니다 · 다음부터 다시 묻습니다'));
  return (
    <div className="panel mc-grants">
      <b>{t('허락·자동 승인한 항목')}</b>
      <div className="small muted">{t('일반 쓰기는 처음 한 번 허락하면 자동 · 위험 항목은 「이 항목 자동 승인」을 고른 것만 자동 · 되돌리면 다음부터 다시 묻습니다')}</div>
      {grants.map((g) => (
        <div key={`${g.org_id}:${g.grant_key}`} className="mc-grant">
          <span className="org-dot sm" style={{ background: orgs.find((o) => o.id === g.org_id)?.color }} aria-hidden="true" />
          <span className="small">{orgs.find((o) => o.id === g.org_id)?.name}</span>
          <span className="mono small">{name(g.grant_key)}</span>
          <span className="chip">{g.level === 'auto' ? t('자동 승인(위험 항목)') : t('처음 1회 허락')}</span>
          {!ro && <button className="btn" type="button" onClick={() => void revoke(g)}>{t('되돌리기')}</button>}
        </div>
      ))}
    </div>
  );
}

function Approvals({ list, snap }: { list: McpApprovalView[]; snap: StateSnapshot }) {
  const answer = (id: string, choice: 'allow' | 'deny' | 'auto') => act(async () => { await api(`/api/mcp/approvals/${id}`, 'POST', { choice }); await loadMcp(); });
  return (
    <div className="panel mc-pending">
      <b>{t('기다리는 승인 {n}', { n: list.length })}</b>
      {list.map((a) => (
        <div key={a.id} className="mc-ap">
          <div className="small">{a.who === 'po' ? t('총괄') : snap.teams.find((tm) => tm.id === a.team_id)?.name ?? a.team_id} · <b>{a.label}</b> · <span className="mono">{a.tool}</span> · <span className={`mc-tool ${a.cls}`}>{t(CLS_LABEL[a.cls])}</span></div>
          <pre className="mc-prev">{a.preview}</pre>
          <div className="row">
            <button className="btn primary" type="button" onClick={() => void answer(a.id, 'allow')}>{t('승인')}</button>
            <button className="btn" type="button" onClick={() => void answer(a.id, 'deny')}>{t('거절')}</button>
            {a.who === 'team' && a.cls === 'danger' && <button className="btn" type="button" onClick={() => void answer(a.id, 'auto')}>{t('이 항목 자동 승인')}</button>}
          </div>
        </div>
      ))}
    </div>
  );
}

/** 총괄 대화의 승인 카드 단추(action:mcp:<id>:<choice>) */
export function McpActionButton({ href, label }: { href: string; label: string }) {
  const [, id, choice] = href.slice('action:'.length).split(':');
  const [done, setDone] = useState(false);
  return <button type="button" className={`btn${choice === 'allow' ? ' primary' : ''}`} disabled={done} onClick={() => void act(async () => { await api(`/api/mcp/approvals/${id}`, 'POST', { choice }); setDone(true); }).catch(() => toast(t('이미 답했거나 없는 승인입니다'), 'info'))}>{label}</button>;
}
