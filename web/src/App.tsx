import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import type { StateSnapshot } from '../../shared/types.ts';
import { AgentDrawer } from './AgentDrawer.tsx';
import { nowCount } from './chan.ts';
import { Chat } from './Chat.tsx';
import { Finished } from './Finished.tsx';
import { Now } from './Now.tsx';
import { PrSection } from './Prs.tsx';
import { Settings, type SettingsTab } from './Settings.tsx';
import { Scripts } from './Scripts.tsx';
import { Sidebar } from './Sidebar.tsx';
import { TeamChannel } from './TeamChannel.tsx';
import { Templates } from './Templates.tsx';
import { lastTerminalHash, TermMain, TermSidebar } from './Terminals.tsx';
import { api, conn, currentOrg, openAgent, route, scopeSnap, setOrg, silentSec, snapshot, toasts, useBox, type Route } from './store.ts';
import { BinariesBanner } from './RestartBanner.tsx';
import { RestartBar, RestartPage } from './Restart.tsx';
import { LoginBanner } from './Accounts.tsx';
import { ShortcutHost, ShortcutSettings } from './Shortcuts.tsx';
import { RunPanel } from './RunPanel.tsx';
import { TermFloats } from './TermFloat.tsx';
import { HoursBar } from './OpHours.tsx';
import { SuperBanner, SuperPage, OrgRail, OrgSettings, OrgsOverview, OtherOrgsNote } from './Orgs.tsx';
import { t } from './i18n.ts';
import { useMobile } from './mobile.ts';
import { costShownIn, setCostShown } from './ui.tsx';

/** 아래 알림(맥 앱 독립 창에서도 씀 — PopApp) */
export function Toasts() {
  const list = useBox(toasts);
  return (
    <div className="toasts" role="status" aria-live="polite">
      {list.map((ts) => <div key={ts.id} className={`toast ${ts.tone}`} onClick={() => toasts.set((l) => l.filter((x) => x.id !== ts.id))}>{ts.text}</div>)}
    </div>
  );
}

/** 휴대폰 하단 탭: 대화(채널 목록) · PR · 설정 */
/** 맨 왼쪽 아이콘 줄(데스크톱): AI(대화·팀) · 터미널 — 슬랙의 작업 공간 줄처럼 왼쪽 목록을 바꾼다 */
const AI_LAST = 'hl.ai.last';
function Rail({ snap, full, r }: { snap: StateSnapshot; full: StateSnapshot; r: Route }) {
  const termOn = r.name === 'terminal';
  useEffect(() => { if (!termOn) { try { localStorage.setItem(AI_LAST, location.hash || '#now'); } catch { /* 저장 안 됨 */ } } }, [termOn, r]);
  const aiHref = () => { try { return localStorage.getItem(AI_LAST) || '#now'; } catch { return '#now'; } };
  const { need } = nowCount(snap);
  const live = snap.terminals?.terminals.filter((v) => v.alive).length ?? 0;
  return (
    <nav className="rail" aria-label={t('작업 공간')}>
      <a href={termOn ? aiHref() : '#now'} className={`rail-btn${termOn ? '' : ' on'}`} title={t('AI 팀')} aria-current={termOn ? undefined : 'page'}>
        <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true"><g strokeLinejoin="round" strokeWidth="1.6"><polygon points="7.6,4.2 10.9,6.1 10.9,9.9 7.6,11.8 4.3,9.9 4.3,6.1" fill="none" stroke="currentColor" /><polygon points="16.4,4.2 19.7,6.1 19.7,9.9 16.4,11.8 13.1,9.9 13.1,6.1" fill="none" stroke="currentColor" /><polygon points="12,11.8 15.3,13.7 15.3,17.5 12,19.4 8.7,17.5 8.7,13.7" fill="#F2B33D" stroke="#F2B33D" /></g></svg>
        <span>AI</span>
        {termOn && need > 0 && <span className="rail-badge">{need}</span>}
      </a>
      {/* 조직은 AI(총괄·팀) 쪽 구분이라 AI 아래에 붙인다 · 터미널은 조직과 무관(공통) */}
      <OrgRail full={full} />
      <a href={termOn ? '#terminal' : lastTerminalHash()} className={`rail-btn${termOn ? ' on' : ''}`} title={t('터미널')} aria-current={termOn ? 'page' : undefined}>
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2.5" /><path d="M7 9l3 3-3 3M12.5 15H17" /></svg>
        <span>{t('터미널')}</span>
        {live > 0 && <span className="rail-badge dim">{live}</span>}
      </a>
    </nav>
  );
}

function BottomNav({ snap, r }: { snap: StateSnapshot; r: Route }) {
  const { need, news } = nowCount(snap);
  const chatOn = !['prs', 'scripts', 'finished', 'settings', 'templates', 'terminal'].includes(r.name);
  const runningScripts = snap.scripts.filter((s) => s.running_run_id).length;
  const openPrs = snap.prs.filter((p) => p.state === 'OPEN').length;
  return (
    <nav className="bnav b5" aria-label={t('화면')}>
      <a href="#list" className={chatOn ? 'on' : ''}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><path d="M4 5h16v11H9l-5 4z" /></svg>{t('대화')}{need + news > 0 && <span className="badge">{need + news}</span>}</a>
      <a href="#prs" className={r.name === 'prs' ? 'on' : ''}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><circle cx="6" cy="6" r="2.5" /><circle cx="6" cy="18" r="2.5" /><circle cx="18" cy="18" r="2.5" /><path d="M6 8.5v7M18 15.5V10a3 3 0 0 0-3-3h-4" /></svg>PR{openPrs > 0 && <span className="badge dim">{openPrs}</span>}</a>
      <a href={r.name === 'terminal' ? '#terminal' : lastTerminalHash()} className={r.name === 'terminal' ? 'on' : ''}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2.5" /><path d="M7 9l3 3-3 3M12.5 15H17" /></svg>{t('터미널')}</a>
      <a href="#scripts" className={r.name === 'scripts' ? 'on' : ''}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M7 9l3 3-3 3M12 15h5" /></svg>{t('스크립트')}{runningScripts > 0 && <span className="badge dot" />}</a>
      <a href="#settings" className={r.name === 'settings' || r.name === 'templates' ? 'on' : ''}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><path d="M4 7h10M18 7h2M4 17h4M12 17h8" /><circle cx="16" cy="7" r="2" /><circle cx="10" cy="17" r="2" /></svg>{t('설정')}</a>
    </nav>
  );
}

const SET_TABS: [string, string, string][] = [
  ['display', t('화면'), '#settings/display'], ['orgs', t('조직'), '#settings/orgs'], ['engine', t('총괄·엔진'), '#settings'], ['accounts', t('AI 계정'), '#settings/accounts'], ['images', t('이미지 생성(Codex)'), '#settings/images'], ['connections', t('연결@설정'), '#settings/connections'], ['projects', t('프로젝트@목록'), '#settings/projects'], ['standing', t('직속 팀@목록'), '#settings/standing'],
  ['templates', t('팀 템플릿'), '#templates'], ['notify', t('알림'), '#settings/notify'], ['remote', t('원격 접속'), '#settings/remote'], ['search', t('검색'), '#settings/search'], ['storage', t('저장 공간'), '#settings/storage'], ['backup', t('백업'), '#settings/backup'], ['keys', t('단축키'), '#settings/keys'],
];
/** 설정: 왼쪽 탭(휴대폰은 위쪽 가로) + 구역 하나 */
function SettingsLayout({ cur, children }: { cur: string; children: ReactElement }) {
  return (
    <div className="set-wrap">
      <nav className="set-nav" aria-label={t('설정 구역')}>
        <div className="set-nav-h">{t('설정')}</div>
        {SET_TABS.map(([k, l, href]) => <a key={k} href={href} className={cur === k ? 'on' : ''} aria-current={cur === k ? 'page' : undefined}>{l}</a>)}
      </nav>
      <div className="set-body">{children}</div>
    </div>
  );
}

/** 이 화면을 마지막으로 만진 때(무엇을 눌렀는지는 보지 않는다) */
let touched = Date.now();
const touchedAt = () => touched;
if (typeof addEventListener === 'function') for (const k of ['pointerdown', 'keydown', 'touchmove', 'wheel']) addEventListener(k, () => { touched = Date.now(); }, { passive: true, capture: true });

/** 이미 확인한 알림을 휴대폰 알림창에서 지운다(지금 연 대화의 것 포함) */
async function closeSeenPush(drop: string[], view: string | null): Promise<void> {
  try {
    const reg = await navigator.serviceWorker?.getRegistration('/sw.js');
    const at = view?.startsWith('team:') ? `#team-${view.slice(5)}` : null;
    for (const n of (await reg?.getNotifications()) ?? []) {
      const url = String((n.data as { url?: string } | null)?.url ?? '');
      if (drop.includes(n.tag) || (at && n.tag !== 'hl-held' && url.split('#')[1]?.split('/')[0] === at.slice(1))) n.close();
    }
  } catch { /* 지원 안 함 */ }
}

export function App() {
  const full = useBox(snapshot);
  // 비용($) 표시 설정을 화면 전체에(Cost 등)
  setCostShown(costShownIn(full));
  const org = useBox(currentOrg);
  // 화면은 고른 조직 것만(팀·제안·프로젝트·스크립트·PR). 터미널·자원·계정은 공통
  const snap = useMemo(() => scopeSnap(full, org), [full, org]);
  const r = useBox(route);
  // 다른 조직의 팀 링크(알림 등)를 열면 그 조직으로 — 팀 채널에 「들어갈 때」 한 번만(사용자가 조직을 바꾸면 되돌리지 않는다)
  const alignedFor = useRef<string | null>(null);
  useEffect(() => {
    if (r.name !== 'team') { alignedFor.current = null; return; }
    if (alignedFor.current === r.id) return;
    const tm = full?.teams.find((x) => x.id === r.id);
    if (!tm) return;
    alignedFor.current = r.id;
    if ((tm.org_id ?? 'o-default') !== currentOrg.get()) setOrg(tm.org_id ?? 'o-default');
  }, [r, full]);
  // 보관된(없는) 조직을 보고 있었으면 첫 조직으로
  useEffect(() => { if (full?.orgs?.length && !full.orgs.some((o) => o.id === org)) setOrg(full.orgs[0]!.id); }, [full, org]);
  const agent = useBox(openAgent);
  const c = useBox(conn);
  const silent = useBox(silentSec) > 0;
  const mobile = useMobile();

  useEffect(() => { if (r.name !== 'team') openAgent.set(null); }, [r]);
  // 지금 보고 있는 대화를 서버에 알린다 → 그 대화의 답은 알림을 울리지 않는다
  const view = r.name === 'team' ? `team:${r.id}` : r.name === 'po' ? 'po' : null;
  const hash = location.hash;
  useEffect(() => {
    let device = '';
    try { device = localStorage.getItem('hl.device') ?? ''; if (!device) { device = `d-${Math.random().toString(36).slice(2, 10)}`; localStorage.setItem('hl.device', device); } } catch { device = 'd-nostore'; }
    let told = 0;
    const tell = () => {
      const active = document.visibilityState === 'visible' && document.hasFocus();
      told = Date.now();
      void api<{ drop?: string[] }>('/api/presence', 'POST', { device, view: active ? view : null, org, hash: hash.slice(0, 200), idle_ms: Date.now() - touchedAt(), active }).then((r) => { if (r.drop) void closeSeenPush(r.drop, view); }).catch(() => {});
    };
    // 오래 두었다가 다시 만지면 바로 알린다(「휴대폰에서 쓰는 중」 판정)
    const again = () => { if (Date.now() - told > 10_000) tell(); };
    addEventListener('pointerdown', again);
    tell();
    const iv = setInterval(tell, 25_000);
    document.addEventListener('visibilitychange', tell);
    addEventListener('focus', tell); addEventListener('blur', tell);
    return () => { clearInterval(iv); removeEventListener('pointerdown', again); document.removeEventListener('visibilitychange', tell); removeEventListener('focus', tell); removeEventListener('blur', tell); };
  }, [view, org, hash]);
  // 읽지 않은 수: 탭 제목·앱 아이콘 배지
  const unreadTotal = full ? full.poUnread + full.teams.reduce((a, tm) => a + (tm.state === 'archived' ? 0 : tm.unread), 0) : 0;
  useEffect(() => {
    document.title = unreadTotal ? `(${unreadTotal}) Hivelane` : 'Hivelane';
    const nav = navigator as Navigator & { setAppBadge?: (n?: number) => Promise<void>; clearAppBadge?: () => Promise<void> };
    try { void (unreadTotal ? nav.setAppBadge?.(unreadTotal) : nav.clearAppBadge?.())?.catch(() => {}); } catch { /* 지원 안 함 */ }
  }, [unreadTotal]);

  if (!snap || !full) return <div className="boot muted">{c === 'down' || silent ? t('서버에 연결하지 못했습니다 · 다시 시도 중') : t('불러오는 중…')}</div>;

  // 휴대폰: 첫 화면은 채널 목록. 데스크톱: 첫 화면은 「할 일」
  const term = r.name === 'terminal';
  const showList = mobile && (r.name === 'home' || r.name === 'list' || (term && !r.id));
  let main: ReactElement;
  if (r.name === 'settings' && r.tab === 'keys') main = <div className="page"><SettingsLayout cur="keys"><ShortcutSettings ro={snap.access === 'remote'} /></SettingsLayout></div>;
  else if (r.name === 'settings' && r.tab === 'orgs') main = <div className="page"><SettingsLayout cur="orgs"><OrgSettings snap={snap} full={full} ro={snap.access === 'remote'} /></SettingsLayout></div>;
  else if (r.name === 'settings') { const top = r.tab?.split('/')[0] ?? ''; const tab = (['projects', 'standing', 'notify', 'remote', 'search', 'storage', 'display', 'accounts', 'backup', 'images', 'connections'].includes(top) ? top : 'engine') as SettingsTab; main = <div className="page"><SettingsLayout cur={tab}><Settings snap={snap} tab={tab} /></SettingsLayout></div>; }
  else if (r.name === 'super') main = <div className="page"><SuperPage key={r.id} full={full} id={r.id} /></div>;
  else if (r.name === 'restart') main = <div className="page"><RestartPage snap={full ?? snap} /></div>;
  else if (r.name === 'orgs') main = <div className="page"><OrgsOverview full={full} /></div>;
  else if (r.name === 'templates') main = <div className="page"><SettingsLayout cur="templates"><Templates snap={snap} /></SettingsLayout></div>;
  else if (r.name === 'scripts') main = <div className="page"><Scripts snap={snap} /></div>;
  else if (r.name === 'finished') main = <div className="page"><Finished key={org} snap={snap} tab={r.tab} /></div>;
  else if (r.name === 'prs') main = <div className="page"><PrSection key={r.focus ?? ''} snap={snap} focus={r.focus} /></div>;
  else if (r.name === 'po') main = <Chat key={org} snap={snap} />;
  else if (r.name === 'team') main = <TeamChannel key={r.id} id={r.id} snap={snap} detail={!!r.detail} />;
  else if (r.name === 'terminal') main = <TermMain snap={snap} id={r.id} />;
  else main = <div className="page"><OtherOrgsNote full={full} /><Now key={org} snap={snap} focus={r.name === 'now' ? r.focus : undefined} /></div>;

  return (
    <>
      <div className={`app${mobile ? ' m' : ' has-rail'}${showList ? ' m-list' : ''}${term ? ' is-term' : ''}`}>
        {!mobile && <Rail snap={snap} full={full} r={r} />}
        {!mobile && <ShortcutHost full={full} snap={snap} />}
        <RunPanel snap={snap} />
        {!mobile && <TermFloats snap={full} />}
        {(!mobile || showList) && (term ? <TermSidebar snap={snap} cur={r.id} /> : <Sidebar snap={snap} />)}
        {!showList && <main className="app-main"><SilentBar /><RestartBar snap={full} /><BinariesBanner snap={full} /><LoginBanner snap={full} r={r} /><SuperBanner full={full} org={org} /><HoursBar full={full} org={org} />{mobile && r.name !== 'po' && r.name !== 'team' && !term && <a href="#list" className="m-back">{t('← 목록')}</a>}{main}</main>}
      </div>
      {mobile && <BottomNav snap={snap} r={r} />}
      {agent && <AgentDrawer key={agent} id={agent} snap={snap} />}
      <Toasts />
    </>
  );
}

/** 서버가 요청에 대답하지 않을 때. 대답이 오면 저절로 사라진다 */
export function SilentBar() {
  const n = useBox(silentSec);
  if (!n) return null;
  return <div className="restart-bar rs-crit" role="status"><b>{t('서버가 {n}초째 대답하지 않습니다', { n })}</b><span>{t('맥이 바쁘거나 서버가 멈췄습니다. 쓴 글은 그대로 있고, 대답이 오면 이 줄은 사라집니다.')}</span></div>;
}
