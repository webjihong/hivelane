/**
 * 설정 › 연결 — 외부 MCP 서비스 등록·토큰(키체인)·연결 시험·조직별 켜기·「허락·자동 승인한 항목」 되돌리기·기다리는 승인.
 * 토큰은 맥에서만 입력하고 화면·응답에 다시 보이지 않는다(「있음」만).
 */
import { isDevSite, siteFromInput } from '../../shared/site.ts';
import { okOption, okSite, siteWarn } from './siteAllow.ts';
import { useEffect, useMemo, useState } from 'react';
import { copyWithToast } from './copy.ts';
import type { BrowserConfig, ClaudeAiState, McpAccess, McpApprovalView, McpCatalogView, McpCategory, McpConnectionView, McpGrantView, StateSnapshot } from '../../shared/types.ts';
import { t } from './i18n.ts';
import { act, api, snapshot, toast, useBox } from './store.ts';
import { Section } from './ui.tsx';

interface BrowserState { config: BrowserConfig; running: boolean; url: string | null; lock: { holder: string; at: number } | null; held?: { id: string; holder: string; shown: boolean }[] }
/** 총괄 터미널 실행 「항상 허락」(command '*' = 이 터미널 모두 · 위험 제외) */
interface TermGrantView { org_id: string; key: string; command: string; name?: string; prod?: boolean; by: string; at: string }
interface McpState { catalog: McpCatalogView[]; connections: McpConnectionView[]; grants: McpGrantView[]; approvals: McpApprovalView[]; callback?: string; browser?: Record<string, BrowserState>; termGrants?: TermGrantView[]; termProdAlways?: Record<string, boolean> }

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
    if (Object.values(s.browser ?? {}).some((b) => b.config.enabled)) seen.add('browser');
    return s.catalog.filter((c) => seen.has(c.service)).map((c) => ({ service: c.service, name: c.name }));
  }, [s]);
}

export function ConnectionsSection({ snap: scoped, ro }: { snap: StateSnapshot; ro: boolean }) {
  // 연결은 플랫폼 공통 — 모든 조직을 보여 준다
  const snap = useBox(snapshot) ?? scoped;
  const s = useMcp();
  const [cat, setCat] = useState<McpCategory | 'all'>('all');
  if (!s) return <Section title={t('연결@설정')}><div className="panel muted">{t('불러오는 중…')}</div></Section>;
  const cats = [...new Set(s.catalog.map((c) => c.category))];
  const shown = s.catalog.filter((c) => cat === 'all' || c.category === cat).sort((a, b) => a.phase - b.phase);
  const orgs = snap.orgs ?? [];
  return (
    <Section title={t('연결@설정')} sub={t('외부 서비스(MCP)를 총괄·팀 도구로 · 토큰은 맥 키체인에만 · 조직마다 켜고 계정을 고름')}>
      {s.approvals.length > 0 && <Approvals list={s.approvals} snap={snap} />}
      <div className="mc-cats" role="tablist">
        <button type="button" role="tab" aria-selected={cat === 'all'} className={`mc-cat${cat === 'all' ? ' on' : ''}`} onClick={() => setCat('all')}>{t('전체')}</button>
        {cats.map((c) => <button key={c} type="button" role="tab" aria-selected={cat === c} className={`mc-cat${cat === c ? ' on' : ''}`} onClick={() => setCat(c)}>{t(CAT_LABEL[c])}</button>)}
      </div>
      <div className="mc-grid">
        {shown.map((c) => (c.service === 'browser' ? <BrowserCard key={c.service} c={c} s={s} orgs={orgs} ro={ro} /> : <ServiceCard key={c.service} c={c} conns={s.connections.filter((x) => x.service === c.service)} orgs={orgs} ro={ro} />))}
      </div>
      <ClaudeAiCard orgs={orgs} ro={ro} />
      <Grants grants={s.grants} term={s.termGrants ?? []} conns={s.connections} orgs={orgs} ro={ro} />
      {s.termProdAlways && orgs.length > 0 && <TermProdAlways on={s.termProdAlways} orgs={orgs} ro={ro} />}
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
        <span className="chip">{c.service === 'github' ? t('gh 로그인 가져오기') : c.service === 'custom' ? t('주소를 보고 로그인·토큰') : t(AUTH_LABEL[c.auth])}{c.tokenOk ? ` · ${t('토큰도 됨')}` : ''}</span>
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
  // 연결마다 인증 방식(직접 추가는 주소를 보고 서버가 정함): 로그인이 되면 로그인이 기본, 토큰은 「고급」
  const auth = x.auth;
  const isGh = c.service === 'github';
  const canLogin = auth === 'oauth' || auth === 'oauth-app';
  const tokenPrimary = !canLogin && !isGh && auth === 'token';
  const tokenAdvanced = isGh || (canLogin && (c.tokenOk || c.service === 'custom'));
  const tokenRow = (
    <>
      <input className="txt" type="password" autoComplete="off" value={secret} placeholder={c.tokenHint ? t(c.tokenHint) : t('토큰')} onChange={(e) => setSecret(e.target.value)} aria-label={t('토큰')} />
      <button className="btn" type="button" disabled={!secret.trim()} onClick={() => void saveSecret()}>{t('토큰 저장')}</button>
    </>
  );
  const saveSecret = () => act(async () => { await api(`/api/mcp/connections/${x.id}/secret`, 'PUT', { secret: secret.trim() || null }); setSecret(''); await loadMcp(); }, t('키체인에 저장했습니다'));
  const login = () => act(async () => {
    const r = await api<{ url: string | null }>(`/api/mcp/connections/${x.id}/login`, 'POST', {});
    if (r.url) { window.open(r.url, '_blank', 'noopener'); toast(t('브라우저에서 로그인을 마치면 자동으로 연결을 시험합니다'), 'info'); for (let i = 0; i < 40; i++) { await new Promise((ok) => setTimeout(ok, 3000)); const s = await loadMcp(); const y = s?.connections.find((z) => z.id === x.id); if (y?.secret_set && y.status !== 'new') break; } }
    else { await loadMcp(); toast(t('이미 로그인돼 있습니다'), 'good'); }
  });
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
        <span className="small muted">{x.secret_set ? (canLogin ? t('로그인됨(키체인)') : t('토큰 있음(키체인)')) : auth === 'none' ? t('인증 없음') : canLogin ? t('로그인 전') : t('토큰 없음')}</span>
        {x.status_note && <span className="small muted" title={x.status_note}>· {x.status_note.slice(0, 80)}</span>}
      </div>
      {!ro && (
        <div className="mc-conn-a">
          {isGh && <GhImport x={x} />}
          {canLogin && <button className="btn primary" type="button" disabled={auth === 'oauth-app' && !x.client_id} title={auth === 'oauth-app' && !x.client_id ? t('먼저 앱의 Client ID·Secret 을 넣으세요(등록 안내 참고)') : undefined} onClick={() => void login()}>{x.secret_set ? t('다시 로그인') : t('로그인')}</button>}
          {tokenPrimary && tokenRow}
          <button className="btn" type="button" disabled={busy || (!x.secret_set && auth !== 'none')} onClick={() => void test()}>{busy ? t('시험 중…') : t('연결 시험')}</button>
          <button className="btn" type="button" onClick={remove}>{t('해제')}</button>
        </div>
      )}
      {!ro && tokenAdvanced && (
        <details className="mc-adv">
          <summary className="small muted">{t('고급: 토큰 직접 입력')}</summary>
          <div className="mc-conn-a">{tokenRow}</div>
        </details>
      )}
      {c.auth === 'oauth-app' && !ro && <AppRegistration c={c} x={x} />}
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

/** Slack MCP 서버가 OAuth 메타데이터로 알리는 사용자 토큰 권한(2026-12-03 확인) */
const SLACK_SCOPES = ['canvases:read', 'canvases:write', 'channels:history', 'channels:read', 'channels:write', 'chat:write', 'emoji:read', 'files:read', 'files:write', 'groups:history', 'groups:read', 'groups:write', 'im:history', 'im:read', 'im:write', 'lists:read', 'lists:write', 'mpim:history', 'mpim:read', 'mpim:write', 'reactions:read', 'reactions:write', 'search:read.files', 'search:read.im', 'search:read.mpim', 'search:read.private', 'search:read.public', 'search:read.users', 'users:read', 'users:read.email'];

/** Slack 처럼 앱을 먼저 등록해야 하는 서비스: 단계별 안내 + Client ID·Secret(키체인) */
function AppRegistration({ c, x }: { c: McpCatalogView; x: McpConnectionView }) {
  // 리디렉트 주소: 서버가 알려 준 값(맥 로컬 · 로그인은 맥 브라우저에서 하므로 휴대폰에서 봐도 맥 주소). 예전 서버라 값이 없으면 맥 화면에선 지금 주소로 만든다
  const local = /^(127\.0\.0\.1|localhost)$/.test(location.hostname);
  const cb = cache?.callback || (local ? `${location.origin}/api/mcp/oauth/callback` : '');
  const [open, setOpen] = useState(!x.client_id);
  const [id, setId] = useState(x.client_id ?? '');
  const [secret, setSecret] = useState('');
  const save = () => act(async () => { await api(`/api/mcp/connections/${x.id}/app`, 'PUT', { client_id: id.trim(), client_secret: secret.trim() || null }); setSecret(''); await loadMcp(); }, t('앱 정보를 저장했습니다(Secret 은 키체인)'));
  // Slack 앱 매니페스트(공식 형식 · From a manifest 에 붙여넣기)
  const manifest = JSON.stringify({ display_information: { name: 'Hivelane' }, oauth_config: { redirect_urls: [cb], scopes: { user: SLACK_SCOPES } }, settings: { org_deploy_enabled: false, socket_mode_enabled: false, token_rotation_enabled: false } }, null, 2);
  return (
    <div className="mc-app">
      <button type="button" className="linkish small" onClick={() => setOpen((v) => !v)}>{x.client_id ? t('앱 등록됨 · Client ID {id}', { id: x.client_id }) : t('{name} 앱 등록 안내', { name: c.name })} {open ? '▴' : '▾'}</button>
      {open && (
        <ol className="mc-steps small">
          <li>{t('앱 설정(매니페스트)을 복사합니다 — 리디렉트 주소와 필요한 권한이 들어 있습니다')} <button className="btn" type="button" disabled={!cb} onClick={(e) => void copyWithToast(manifest, { select: e.currentTarget.nextElementSibling })}>{t('매니페스트 복사')}</button>
            <pre className="mono mc-scopes">{cb ? manifest : t('주소를 아직 모릅니다 — 서버를 다시 시작하거나 맥 화면에서 여세요')}</pre></li>
          <li>{t('Slack 에서 「From a manifest」로 앱을 만듭니다: 워크스페이스 고르기 → 붙여넣기 → Create')} <a href="https://api.slack.com/apps?new_app=1" target="_blank" rel="noreferrer">api.slack.com/apps</a></li>
          <li>{t('「Basic Information」의 Client ID·Client Secret 을 아래에 넣고 저장합니다(Secret 은 맥 키체인에만)')}</li>
          <li className="mc-app-f">
            <input className="txt" value={id} placeholder="Client ID" onChange={(e) => setId(e.target.value)} aria-label="Client ID" />
            <input className="txt" type="password" autoComplete="off" value={secret} placeholder="Client Secret" onChange={(e) => setSecret(e.target.value)} aria-label="Client Secret" />
            <button className="btn" type="button" disabled={id.trim().length < 3} onClick={() => void save()}>{t('저장')}</button>
          </li>
          <li>{t('「로그인」 → 브라우저에서 허용 · 관리자 승인이 필요한 워크스페이스면 승인 뒤 다시 「로그인」')}</li>
          <li className="muted">{t('리디렉트 주소(참고):')} <code className="mono">{cb || '—'}</code></li>
        </ol>
      )}
    </div>
  );
}

/** 브라우저(1-c): 조직마다 켜기·방식(전용 / 지금 쓰는 Chrome)·도메인 목록·「맥에서 로그인」 */
function BrowserCard({ c, s, orgs, ro }: { c: McpCatalogView; s: McpState; orgs: NonNullable<StateSnapshot['orgs']>; ro: boolean }) {
  return (
    <div className="panel mc-card mc-browser">
      <div className="mc-h">
        <b>{t('브라우저')}</b><span className="chip">{t('조직마다')}</span><span className="chip">{t('맥에서 실행')}</span>
        <a className="small" href={c.docs} target="_blank" rel="noreferrer">{t('문서')}</a>
      </div>
      <div className="small muted">{t('총괄·팀이 맥의 브라우저에서 직접 보고 누릅니다 · 조회는 바로, 보내기·저장·제출·결제·삭제는 승인 카드(지금 화면 스크린샷) · 비밀번호는 AI 가 입력하지 않음 · API·연결이 있으면 그것을 먼저 씀')}</div>
      {orgs.map((o) => <BrowserOrg key={o.id} org={o} b={s.browser?.[o.id]} sites={s.grants.filter((g) => g.org_id === o.id && (g.level === 'site' || g.level === 'site_money'))} ro={ro} />)}
    </div>
  );
}

const minLabel = (m: number) => (m % 60 ? t('{n}분 뒤', { n: m }) : t('{n}시간 뒤', { n: m / 60 }));
const opts = (xs: number[], cur: number) => (xs.includes(cur) ? xs : [cur, ...xs]);

interface SiteLogRow { who: string; team_id: string | null; tool: string; decision: string; args_preview: string; created_at: string }
/** 「이 사이트 모두 허락」 목록(조직별): 추가 · 돈 관련 켜기 · 되돌리기 · 묻지 않고 한 일 */
function SiteAllow({ org, sites, ro }: { org: string; sites: McpGrantView[]; ro: boolean }) {
  const [v, setV] = useState('');
  const [log, setLog] = useState<SiteLogRow[] | null>(null);
  const put = (site: string, money: boolean) => act(async () => { await api(`/api/mcp/browser/${org}/sites`, 'PUT', { site, money, confirm: true }); await loadMcp(); }, t('저장했습니다'));
  const add = () => {
    const site = siteFromInput(v);
    if (!site) { toast(t('이름을 정확히 적으세요(예: admin.example.com · localhost:3000) · IP 주소와 * 는 안 됩니다'), 'crit'); return; }
    if (okSite(site)) void put(site, false).then(() => setV(''));
  };
  const drop = (site: string) => act(async () => { await api(`/api/mcp/browser/${org}/sites`, 'DELETE', { site }); await loadMcp(); }, t('되돌렸습니다 · 다음부터 다시 묻습니다'));
  return (
    <div className="mc-sites">
      <div className="small"><b>{t('묻지 않고 허락한 사이트')}</b></div>
      <div className="small muted">{siteWarn()} · {t('파일 올리기·결제와 비밀번호 칸은 그대로 묻거나 막습니다 · 이름이 정확히 같은 사이트만')}</div>
      {sites.map((g) => { const site = g.grant_key.slice('site:'.length); return (
        <div key={site} className="mc-grant">
          <span className="mono small">{site}</span>
          {!isDevSite(site) && <span className="chip crit-t">{t('운영')}</span>}
          <label className="chk small" title={t('결제·구매처럼 돈이 드는 일도 묻지 않습니다.')}><input type="checkbox" disabled={ro} checked={g.level === 'site_money'} onChange={(e) => { const on = e.target.checked; if (!on || okSite(site, true)) void put(site, on); }} />{t('돈 관련도')}</label>
          {!ro && <button className="btn" type="button" onClick={() => void drop(site)}>{t('되돌리기')}</button>}
        </div>
      ); })}
      {!ro && <div className="mc-conn-a"><input className="txt grow" value={v} placeholder="admin.dev.example.com" aria-label={t('허락할 사이트')} onChange={(e) => setV(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) add(); }} /><button className="btn" type="button" disabled={!v.trim()} onClick={add}>{t('사이트 추가')}</button></div>}
      {!!sites.length && <details className="small" onToggle={(e) => { if (e.currentTarget.open) void api<SiteLogRow[]>(`/api/mcp/browser/${org}/site-log`).then(setLog).catch(() => setLog([])); }}>
        <summary>{t('사이트 허락으로 묻지 않고 한 일')}</summary>
        {log && !log.length && <div className="muted">{t('아직 없습니다')}</div>}
        {log?.map((r, i) => <div key={i} className="mc-prev">{new Date(r.created_at).toLocaleString()} · {r.who === 'po' ? t('총괄') : r.team_id} · {r.tool.replace('browser_', '')}{r.decision === 'auto-site-money' ? ` · ${t('돈 관련')}` : ''} · {r.args_preview}</div>)}
      </details>}
    </div>
  );
}

function BrowserOrg({ org, b, sites, ro }: { org: NonNullable<StateSnapshot['orgs']>[number]; b: BrowserState | undefined; sites: McpGrantView[]; ro: boolean }) {
  const cfg = b?.config;
  const [allowed, setAllowed] = useState((cfg?.allowed ?? []).join('\n'));
  const [blocked, setBlocked] = useState((cfg?.blocked ?? []).join('\n'));
  const [profile, setProfile] = useState(cfg?.chromeProfile ?? '');
  const [url, setUrl] = useState('https://');
  useEffect(() => { setAllowed((cfg?.allowed ?? []).join('\n')); setBlocked((cfg?.blocked ?? []).join('\n')); setProfile(cfg?.chromeProfile ?? ''); }, [cfg?.allowed.join(','), cfg?.blocked.join(','), cfg?.chromeProfile]);
  if (!cfg) return null;
  const save = (patch: Partial<BrowserConfig>, msg?: string) => act(async () => { await api(`/api/mcp/browser/${org.id}`, 'PUT', patch); await loadMcp(); }, msg ?? t('저장했습니다'));
  const lines = (v: string) => v.split(/[\n,]/).map((x) => x.trim()).filter(Boolean);
  const open = () => act(async () => { await api(`/api/mcp/browser/${org.id}/open`, 'POST', { url: url.trim() }); await loadMcp(); }, t('맥에서 브라우저를 열었습니다 · 직접 로그인하면 이 조직 브라우저에 남습니다'));
  return (
    <div className="mc-conn">
      <div className="mc-conn-h">
        <span className="org-dot sm" style={{ background: org.color }} aria-hidden="true" />
        <label className="chk"><input type="checkbox" disabled={ro} checked={cfg.enabled} onChange={(e) => void save({ enabled: e.target.checked })} /><b>{org.name}</b></label>
        {cfg.enabled && <span className={`mc-st ${b?.running ? 'ok' : 'new'}`}>● {b?.running ? t('실행 중') : t('쓸 때 켜짐')}</span>}
        {b?.lock && Date.now() - b.lock.at < 90_000 && <span className="small muted">{t('사용 중: {who}', { who: b.lock.holder })}</span>}
      </div>
      {cfg.enabled && (
        <>
          <div className="mc-conn-a">
            <label className="chk small"><input type="radio" name={`bm-${org.id}`} disabled={ro} checked={cfg.mode === 'dedicated'} onChange={() => void save({ mode: 'dedicated' })} />{t('전용 브라우저(추천)')}</label>
            <label className="chk small"><input type="radio" name={`bm-${org.id}`} disabled={ro} checked={cfg.mode === 'chrome'} onChange={() => void save({ mode: 'chrome' })} />{t('지금 쓰는 Chrome')}</label>
            {cfg.mode === 'dedicated' && <label className="chk small"><input type="checkbox" disabled={ro} checked={cfg.headless} onChange={(e) => void save({ headless: e.target.checked })} />{t('창 숨기기')}</label>}
            <label className="chk small" title={t('총괄도 이 브라우저를 씀(읽기 · 바꾸는 행동은 매번 허락)')}><input type="checkbox" disabled={ro} checked={cfg.po} onChange={(e) => void save({ po: e.target.checked })} />{t('총괄도')}</label>
          </div>
          {cfg.mode === 'chrome' ? (
            <div className="small mc-warn">
              {t('이 조직의 AI가 이 Chrome 프로필의 로그인 상태를 씁니다. 다른 조직의 업무 사이트를 같은 프로필에 로그인해 두지 마세요.')}{' '}
              <a href="https://github.com/microsoft/playwright/tree/main/packages/extension" target="_blank" rel="noreferrer">{t('Chrome 확장 설치 안내')}</a>
              <div className="mc-conn-a"><input className="txt short" disabled={ro} value={profile} placeholder={t('Chrome 프로필 폴더(예: Profile 1, 비우면 기본)')} onChange={(e) => setProfile(e.target.value)} onBlur={() => { if (profile.trim() !== (cfg.chromeProfile ?? '')) void save({ chromeProfile: profile.trim() || null }); }} aria-label={t('Chrome 프로필 폴더')} /></div>
            </div>
          ) : <div className="small muted">{t('조직마다 따로인 프로필(로그인 한 번 하면 유지 · 다른 조직과 쿠키가 섞이지 않음)')}</div>}
          {cfg.idleMin !== undefined && (
            <div className="mc-conn-a">
              <label className="small">{t('안 쓰는 창 닫기')}{' '}
                <select className="txt short" disabled={ro} value={cfg.idleMin} onChange={(e) => void save({ idleMin: Number(e.target.value) })}>{opts([15, 30, 60, 180, 720, 0], cfg.idleMin).map((m) => <option key={m} value={m}>{m ? minLabel(m) : t('닫지 않음')}</option>)}</select>
              </label>
              <label className="small" title={t('팀·총괄이 로그인이나 답을 기다리는 동안, 또는 「맥에서 열어 로그인」으로 연 뒤')}>{t('로그인·답을 기다릴 때')}{' '}
                <select className="txt short" disabled={ro || !cfg.idleMin} value={cfg.loginHoldMin} onChange={(e) => void save({ loginHoldMin: Number(e.target.value) })}>{opts([180, 720, 1440, 4320, 0], cfg.loginHoldMin).map((m) => <option key={m} value={m}>{m ? minLabel(m) : t('닫지 않음')}</option>)}</select>
              </label>
              <span className="small muted">{t('차례가 끝나도 창은 남습니다 · 창을 직접 닫아도 되고, 다음에 쓸 때 다시 열립니다')}</span>
            </div>
          )}
          {cfg.mode === 'dedicated' && cfg.headless && <div className="small muted">{t('로그인처럼 직접 할 일이 생기면 그 창이 맥에 저절로 뜨고, 끝나면 다시 숨습니다. 쓰는 동안 Dock 에 크롬 아이콘이 하나 더 보입니다')}</div>}
          <div className="mc-doms">
            <label className="small">{t('허용 사이트(비우면 전부 · 한 줄에 하나)')}<textarea className="txt" rows={2} disabled={ro} value={allowed} placeholder="admin.example.com" onChange={(e) => setAllowed(e.target.value)} onBlur={() => void save({ allowed: lines(allowed) })} /></label>
            <label className="small">{t('막을 사이트(한 줄에 하나)')}<textarea className="txt" rows={2} disabled={ro} value={blocked} placeholder="bank.example.com" onChange={(e) => setBlocked(e.target.value)} onBlur={() => void save({ blocked: lines(blocked) })} /></label>
          </div>
          {cfg.idleMin !== undefined && <SiteAllow org={org.id} sites={sites} ro={ro} />}
          {!ro && (
            <div className="mc-conn-a">
              <input className="txt grow" value={url} onChange={(e) => setUrl(e.target.value)} aria-label={t('열 주소')} />
              <button className="btn primary" type="button" disabled={!/^https?:\/\/.+/.test(url.trim())} onClick={() => void open()} title={t('사이트 첫 로그인·2단계 인증·캡차는 여기서 직접')}>{t('맥에서 열어 로그인')}</button>
              {b?.held?.some((h) => h.holder === 'user') && <button className="btn" type="button" onClick={() => void act(async () => { for (const h of b.held!.filter((x) => x.holder === 'user')) await api(`/api/mcp/browser/${org.id}/held/${h.id}/done`, 'POST', {}); await loadMcp(); })}>{cfg.headless ? t('다 했어요 · 다시 숨기기') : t('다 했어요')}</button>}
              {b?.running && <button className="btn" type="button" onClick={() => void act(async () => { await api(`/api/mcp/browser/${org.id}/stop`, 'POST', {}); await loadMcp(); })}>{t('멈추기')}</button>}
              {cfg.mode === 'dedicated' && <button className="btn" type="button" onClick={() => { if (confirm(t('「{org}」 전용 브라우저의 로그인·쿠키를 모두 지울까요?', { org: org.name }))) void act(async () => { await api(`/api/mcp/browser/${org.id}/reset`, 'POST', {}); await loadMcp(); }, t('로그아웃했습니다')); }}>{t('로그아웃(프로필 지우기)')}</button>}
            </div>
          )}
        </>
      )}
    </div>
  );
}

/**
 * claude.ai 계정 연결 — AI 계정의 claude.ai 로그인에 딸린 연결(claude-artifacts·Gmail·Drive·Notion …)을 조직마다 연결별로 켠다.
 * 기본은 모두 끔. 조직이 쓰는 AI 계정(총괄·팀)에 그 연결이 없거나 claude.ai 에서 연결 로그인이 필요하면 켜도 붙지 않는다.
 */
function ClaudeAiCard({ orgs, ro }: { orgs: NonNullable<StateSnapshot['orgs']>; ro: boolean }) {
  const [s, setS] = useState<ClaudeAiState | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const load = async () => { try { setS(await api<ClaudeAiState>('/api/mcp/claudeai')); } catch { /* 옛 서버 */ } };
  useEffect(() => { void load(); }, []);
  if (!s) return null;
  const refresh = async (id: string) => { setBusy(id); await act(async () => { const r = await api<{ error: string | null }>(`/api/mcp/claudeai/${id}/refresh`, 'POST', {}); await load(); if (r.error) throw new Error(r.error); }, t('연결 목록을 다시 읽었습니다')); setBusy(null); };
  const setOrg = (org: string, key: string, patch: { enabled?: boolean; po?: boolean }) => act(async () => { await api(`/api/mcp/claudeai/orgs/${org}/${encodeURIComponent(key)}`, 'PUT', patch); await load(); });
  const accName = (id: string) => s.accounts.find((a) => a.account_id === id)?.name ?? id;
  // 모든 계정의 연결(이름 기준으로 묶음)
  const keys = new Map<string, { name: string; builtin: boolean }>();
  for (const a of s.accounts) for (const it of a.items) if (!keys.has(it.key)) keys.set(it.key, { name: it.name, builtin: !!it.builtin });
  const has = (accId: string, key: string) => { const it = s.accounts.find((a) => a.account_id === accId)?.items.find((x) => x.key === key); return it ? (it.builtin ? (s.localCli ? 'ok' : 'nocli') : it.status) : 'none'; };
  const ST: Record<string, string> = { ok: '연결됨', 'needs-auth': 'claude.ai 에서 연결 로그인 필요', error: '연결 실패', builtin: '내장', none: '이 계정엔 없음', nocli: '맥에 claude CLI 없음' };
  return (
    <div className="panel mc-card mc-cai">
      <div className="mc-h">
        <b>{t('claude.ai 계정 연결')}</b><span className="chip">{t('AI 계정의 claude.ai 로그인에 딸림')}</span><span className="chip">{t('조직마다 · 연결마다')}</span>
      </div>
      <div className="small muted">{t('총괄·팀이 쓰는 AI 계정의 claude.ai 로그인에 붙은 연결입니다(기본은 모두 끔). 조직에서 켜도 그 조직이 쓰는 AI 계정에 연결이 없거나 연결 로그인이 필요하면 붙지 않습니다. 읽기는 바로, 쓰기는 승인 카드(다른 연결과 같은 규칙).')}</div>
      {s.accounts.map((a) => (
        <div key={a.account_id} className="mc-conn">
          <div className="mc-conn-h">
            <span className={`mc-st ${a.loggedIn === false ? 'expired' : a.error ? 'error' : a.at ? 'ok' : 'new'}`}>● {a.loggedIn === false ? t('로그인 필요') : a.error ? t('실패') : a.at ? t('읽음') : t('아직 안 읽음')}</span>
            <b>{a.name}</b>
            <span className="small muted">{a.at ? t('{time} 확인', { time: new Date(a.at).toLocaleString() }) : t('「연결 다시 읽기」로 이 계정의 claude.ai 연결을 확인하세요')}</span>
            {a.error && <span className="small muted" title={a.error}>· {a.error.slice(0, 80)}</span>}
            {!ro && <button className="btn" type="button" disabled={busy === a.account_id} onClick={() => void refresh(a.account_id)}>{busy === a.account_id ? t('읽는 중…') : t('연결 다시 읽기')}</button>}
          </div>
          <div className="mc-tool-list">{a.items.map((it) => <span key={it.key} className={`mc-tool ${it.status === 'ok' || (it.builtin && s.localCli) ? 'read' : 'danger'}`} title={t(ST[it.builtin ? (s.localCli ? 'builtin' : 'nocli') : it.status] ?? '')}>{it.name}{it.tools ? ` · ${it.tools}` : ''}{it.status === 'needs-auth' ? ' ⚠' : ''}</span>)}</div>
        </div>
      ))}
      {[...keys].map(([key, k]) => (
        <div key={key} className="mc-conn">
          <div className="mc-conn-h"><b>{k.name}</b>{k.builtin && <span className="chip">{t('아티팩트(내장)')}</span>}</div>
          <div className="mc-orgs">
            {orgs.map((o) => {
              const m = s.orgs[o.id]?.[key];
              const oa = s.orgAccounts[o.id];
              const lead = oa ? has(oa.lead, key) : 'none';
              const bad = oa ? [...new Set([oa.lead, ...oa.teams])].filter((id) => has(id, key) !== 'ok') : [];
              return (
                <span key={o.id} className="mc-org">
                  <span className="org-dot sm" style={{ background: o.color }} aria-hidden="true" />
                  <label className="chk small"><input type="checkbox" disabled={ro} checked={!!m?.enabled} onChange={(e) => void setOrg(o.id, key, { enabled: e.target.checked })} />{o.name}</label>
                  {m?.enabled && <label className="chk small muted" title={t('총괄도 이 연결을 씀(읽기 · 쓰기는 매번 허락)')}><input type="checkbox" disabled={ro} checked={m.po} onChange={(e) => void setOrg(o.id, key, { po: e.target.checked })} />{t('총괄도')}</label>}
                  {m?.enabled && bad.length > 0 && <span className="small mc-warn" title={bad.map((id) => `${accName(id)}: ${t(ST[has(id, key)] ?? '')}`).join('\n')}>⚠ {bad.map((id) => `${accName(id)} ${t(ST[has(id, key)] ?? '')}`).join(' · ')}</span>}
                  {m?.enabled && !bad.length && lead === 'ok' && <span className="small muted">{t('계정: {name}', { name: accName(oa!.lead) })}</span>}
                </span>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}

/** GitHub: 이 맥의 gh CLI 로그인을 가져온다(GitHub 원격 MCP 는 앱 등록 없는 로그인을 지원하지 않음) */
function GhImport({ x }: { x: McpConnectionView }) {
  const [gh, setGh] = useState<{ installed: boolean; accounts: { login: string; active: boolean; scopes: string[] }[] } | null>(null);
  const [login, setLogin] = useState('');
  useEffect(() => { void api<typeof gh>('/api/mcp/gh-accounts').then((r) => { setGh(r); setLogin(r?.accounts.find((a) => a.active)?.login ?? r?.accounts[0]?.login ?? ''); }).catch(() => setGh({ installed: false, accounts: [] })); }, []);
  if (!gh) return <span className="small muted">{t('gh 확인 중…')}</span>;
  if (!gh.accounts.length) return <span className="small muted">{gh.installed ? t('gh 에 로그인된 계정이 없습니다 — 터미널에서 gh auth login 뒤 새로 고침') : t('gh(GitHub CLI)가 없습니다 — brew install gh 뒤 gh auth login, 또는 「고급」에서 토큰')}</span>;
  const pick = gh.accounts.find((a) => a.login === login);
  const run = () => act(async () => { await api(`/api/mcp/connections/${x.id}/gh-import`, 'POST', { login }); await loadMcp(); }, t('gh 로그인을 가져왔습니다(키체인)'));
  return (
    <>
      {gh.accounts.length > 1 && <select value={login} onChange={(e) => setLogin(e.target.value)} aria-label={t('gh 계정')}>{gh.accounts.map((a) => <option key={a.login} value={a.login}>@{a.login}</option>)}</select>}
      <button className="btn primary" type="button" disabled={!login} onClick={() => void run()} title={pick ? t('권한 범위: {s}', { s: pick.scopes.join(', ') || '-' }) : undefined}>{x.secret_set ? t('gh 로그인 다시 가져오기') : t('gh 로그인 가져오기')}{gh.accounts.length === 1 ? ` (@${login})` : ''}</button>
    </>
  );
}

function Grants({ grants: all, term, conns, orgs, ro }: { grants: McpGrantView[]; term: TermGrantView[]; conns: McpConnectionView[]; orgs: NonNullable<StateSnapshot['orgs']>; ro: boolean }) {
  // 사이트 허락은 브라우저 카드의 조직별 목록에서 보여 준다
  const grants = all.filter((g) => g.level !== 'site' && g.level !== 'site_money');
  if (!grants.length && !term.length) return null;
  const revokeTerm = (g: TermGrantView) => act(async () => { await api('/api/termrun/grants', 'DELETE', { org_id: g.org_id, key: g.key, command: g.command }); await loadMcp(); }, t('되돌렸습니다 · 다음부터 다시 묻습니다'));
  const termName = (g: TermGrantView) => `${t('터미널')} ${g.name ?? g.key.replace(/^(ssh|local):/, '')}${g.prod ? ` · ⚠ ${t('운영 서버')}` : ''}`;
  const name = (key: string) => { const [id, ...rest] = key.split(':'); const c = conns.find((x) => x.id === id); const r = rest.join(' · '); return `${id === 'browser' ? t('브라우저') : c?.label ?? id} · ${r === '*' ? t('전체') : r}`; };
  const revoke = (g: McpGrantView) => act(async () => { await api('/api/mcp/grants', 'DELETE', { org_id: g.org_id, grant_key: g.grant_key }); await loadMcp(); }, t('되돌렸습니다 · 다음부터 다시 묻습니다'));
  return (
    <div className="panel mc-grants">
      <b>{t('허락·자동 승인한 항목')}</b>
      <div className="small muted">{t('조직마다 따로 · 「연결 전체 항상 허락」도 위험 항목(결제·배포·SQL·삭제·임의 실행)은 매번 묻습니다 · 되돌리면 다음부터 다시 묻습니다')}</div>
      {grants.map((g) => (
        <div key={`${g.org_id}:${g.grant_key}`} className="mc-grant">
          <span className="org-dot sm" style={{ background: orgs.find((o) => o.id === g.org_id)?.color }} aria-hidden="true" />
          <span className="small">{orgs.find((o) => o.id === g.org_id)?.name}</span>
          <span className="mono small">{name(g.grant_key)}</span>
          <span className={`chip${g.level === 'deny' ? ' crit-t' : ''}`}>{t({ auto: '이 도구 항상 허락', conn: '이 연결 전체 항상 허락(위험 제외)', deny: '이 도구 항상 거절', first_ok: '처음 1회 허락', site: '이 사이트 모두 허락', site_money: '이 사이트 모두 허락' }[g.level])}</span>
          {!ro && <button className="btn" type="button" onClick={() => void revoke(g)}>{t('되돌리기')}</button>}
        </div>
      ))}
      {term.map((g) => (
        <div key={`t:${g.org_id}:${g.key}:${g.command}`} className="mc-grant">
          <span className="org-dot sm" style={{ background: orgs.find((o) => o.id === g.org_id)?.color }} aria-hidden="true" />
          <span className="small">{orgs.find((o) => o.id === g.org_id)?.name}</span>
          <span className="mono small" title={g.key}>{termName(g)}</span>
          <span className="chip">{g.command === '*' ? t('모두 허락(위험 제외)') : t('같은 명령만: {c}', { c: g.command.length > 40 ? `${g.command.slice(0, 40)}…` : g.command })}</span>
          {!ro && <button className="btn" type="button" onClick={() => void revokeTerm(g)}>{t('되돌리기')}</button>}
        </div>
      ))}
    </div>
  );
}

/** 운영 서버(SSH) 터미널에도 「항상 허락」을 쓸지(조직별 · 기본 끔 — 슈퍼 권한의 운영 서버 규칙과 같은 원리) */
function TermProdAlways({ on, orgs, ro }: { on: Record<string, boolean>; orgs: NonNullable<StateSnapshot['orgs']>; ro: boolean }) {
  const set = (org: string, v: boolean) => act(async () => { await api(`/api/termrun/${org}/prod-always`, 'PUT', { on: v }); await loadMcp(); }, v ? t('운영 서버 터미널에도 「항상 허락」을 쓸 수 있습니다') : t('운영 서버 터미널은 다시 매번 묻습니다'));
  return (
    <div className="panel mc-grants">
      <b>{t('총괄 터미널 실행 — 운영 서버')}</b>
      <div className="small muted">{t('「이 터미널 항상 허락」은 로컬·일반 서버만 됩니다. 운영 서버(SSH)에도 쓰려면 조직마다 켜세요 · 위험 명령은 언제나 매번 묻습니다')}</div>
      {orgs.map((o) => (
        <label key={o.id} className="mc-grant">
          <input type="checkbox" checked={!!on[o.id]} disabled={ro} onChange={(e) => void set(o.id, e.target.checked)} />
          <span className="org-dot sm" style={{ background: o.color }} aria-hidden="true" />
          <span className="small">{o.name}</span>
          <span className="small muted">{t('운영 서버 터미널에도 「항상 허락」 허용')}</span>
        </label>
      ))}
    </div>
  );
}

/** 카드 선택지 이름 */
export const CHOICE_LABEL: Record<NonNullable<McpApprovalView['options']>[number], string> = {
  once: '이번만 허락', session: '이 작업 동안 허락', tool: '이 도구 항상 허락', conn: '이 연결 전체 항상 허락', site: '이 사이트 모두 허락', deny: '거절', deny_tool: '이 도구 항상 거절',
};
/** 총괄 터미널 실행(terminal_run) 카드의 선택지 이름 */
const TERM_LABEL: Partial<Record<string, string>> = { once: '이번만 실행', session: '이 작업 동안 이 터미널 모두 허락(위험 제외)', tool: '이 터미널 항상 허락(위험 명령 제외)', deny: '거절' };
const SITE_LABEL = (site: string) => `${t('이 사이트 모두 허락')} (${site})`;
export const choiceLabel = (a: McpApprovalView, o: string): string => (a.service === 'terminal' ? TERM_LABEL[o] ?? o : CHOICE_LABEL[o as keyof typeof CHOICE_LABEL]);
const optionsOf = (a: McpApprovalView) => a.options ?? (a.cls === 'danger' ? ['once', 'tool', 'deny', 'deny_tool'] as const : ['once', 'session', 'tool', 'conn', 'deny', 'deny_tool'] as const);
const answerOne = (id: string, choice: string) => act(async () => { await api(`/api/mcp/approvals/${id}`, 'POST', { choice }); await loadMcp(); });

function Approvals({ list, snap }: { list: McpApprovalView[]; snap: StateSnapshot }) {
  return (
    <div className="panel mc-pending">
      <b>{t('기다리는 승인 {n}', { n: list.length })}</b>
      {list.length > 1 && <ApprovalBatch list={list} />}
      {list.map((a) => (
        <div key={a.id} className="mc-ap">
          <div className="small">{a.who === 'po' ? t('총괄') : snap.teams.find((tm) => tm.id === a.team_id)?.name ?? a.team_id} · <b>{a.label}</b> · <span className="mono">{a.tool}</span> · <span className={`mc-tool ${a.cls}`}>{t(CLS_LABEL[a.cls])}</span></div>
          <pre className="mc-prev">{a.preview}</pre>
          <div className="row">{optionsOf(a).map((o) => <button key={o} className={`btn${o === 'once' ? ' primary' : ''}`} type="button" title={o === 'site' ? siteWarn() : undefined} onClick={() => { if (o !== 'site' || okSite(a.site ?? '')) void answerOne(a.id, o); }}>{o === 'site' && a.site ? SITE_LABEL(a.site) : t(choiceLabel(a, o))}</button>)}</div>
          {a.site && <div className="small muted">{t('이 사이트 모두 허락')}: {siteWarn()}</div>}
        </div>
      ))}
    </div>
  );
}

/** 허락 대기 카드가 여러 장이면 한 번에(위험 항목은 「이번만」으로 처리됨) */
export function ApprovalBatch({ list: all0 }: { list: McpApprovalView[] }) {
  // 위험한 터미널 명령 카드는 묶음에서 빼고 하나씩 답한다
  const list = all0.filter((a) => !(a.service === 'terminal' && a.cls === 'danger'));
  if (list.length < 2) return null;
  const all = (choice: 'once' | 'session' | 'deny') => act(async () => { await api('/api/mcp/approvals', 'POST', { ids: list.map((a) => a.id), choice }); await loadMcp(); }, choice === 'deny' ? t('모두 거절했습니다') : t('모두 허락했습니다'));
  return (
    <div className="mc-batch">
      <span>{t('허락 대기 {n}건', { n: list.length })} · {[...new Set(list.map((a) => `${a.label} · ${a.tool}`))].slice(0, 3).join(', ')}{list.length > 3 ? ' …' : ''}</span>
      <button className="btn primary" type="button" onClick={() => void all('once')}>{t('{n}건 모두 허락', { n: list.length })}</button>
      {list.some((a) => a.cls !== 'danger') && <button className="btn" type="button" onClick={() => void all('session')} title={t('위험 항목은 이번만 허락')}>{t('이 작업 동안 모두 허락')}</button>}
      <button className="btn" type="button" onClick={() => void all('deny')}>{t('모두 거절')}</button>
    </div>
  );
}

/** 사람이 할 일의 브라우저 창을 맥에 띄운다. 휴대폰에서 누르면 맥에 띄워만 둔다 */
export const showWindow = (org: string, id: string) => act(async () => {
  const r = await api<{ local: boolean }>(`/api/mcp/browser/${encodeURIComponent(org)}/held/${encodeURIComponent(id)}/show`, 'POST', {});
  toast(r.local ? t('브라우저 창을 띄웠습니다') : t('맥에 창을 띄워 두었습니다 · 맥에서 해 주세요'), 'good');
});

/** 질문 카드의 「창 열기」 */
export function WindowButton({ org, id }: { org: string; id: string }) {
  const remote = useBox(snapshot)?.access === 'remote';
  const [busy, setBusy] = useState(false);
  return (
    <div className="tc-ask-o">
      <button type="button" className="btn" disabled={busy} onClick={() => { setBusy(true); void showWindow(org, id).finally(() => setBusy(false)); }}>🖥 {remote ? t('맥에 창 띄워 두기') : t('창 열기')}</button>
      <span className="small muted">{remote ? t('맥에서 해야 하는 일입니다 · 끝나면 답해 주세요') : t('끝나면 답해 주세요 · 창은 다시 숨깁니다')}</span>
    </div>
  );
}

/** 총괄 대화의 브라우저 단추(action:browser:<조직>:<id>:<show|done>) */
export function BrowserActionButton({ href, label }: { href: string; label: string }) {
  const [, org, id, what] = href.slice('action:'.length).split(':');
  const [done, setDone] = useState(false);
  return <button type="button" className={`btn${what === 'show' ? ' primary' : ''}`} disabled={done} onClick={() => void (what === 'show' ? showWindow(org!, id!) : act(async () => { await api(`/api/mcp/browser/${encodeURIComponent(org!)}/held/${encodeURIComponent(id!)}/done`, 'POST', {}); setDone(true); }))}>{label}</button>;
}

/** 총괄 대화의 승인 카드 단추(action:mcp:<id>:<choice>) */
export function McpActionButton({ href, label }: { href: string; label: string }) {
  const [, id, choice] = href.slice('action:'.length).split(':');
  const [done, setDone] = useState(false);
  return <button type="button" data-mcp={id} className={`btn${choice === 'once' || choice === 'allow' ? ' primary' : ''}`} disabled={done} title={choice === 'site' ? siteWarn() : undefined} onClick={() => okOption(label) && void act(async () => { await api(`/api/mcp/approvals/${id}`, 'POST', { choice }); setDone(true); }).catch(() => toast(t('이미 답했거나 없는 승인입니다'), 'info'))}>{label}</button>;
}
