/**
 * 터미널 대시보드(#terminal) — Termius 처럼 「호스트 중심」.
 * 맨 위 빠른 연결 막대 · 안쪽 메뉴(호스트 · 키 · 포트 포워딩 · 명령 조각).
 * 데이터는 그대로: 호스트 = 그룹의 저장된 터미널 중 SSH, 터널 = 저장된 터미널 중 터널, 키 = ~/.ssh, 조각 = 명령 조각.
 */
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import type { StateSnapshot, TerminalGroup, TerminalPreset, TerminalSnippet, TerminalView } from '../../shared/types.ts';
import { t } from './i18n.ts';
import { act, api, box, go, refreshState, useBox } from './store.ts';
import { joinTarget, splitTarget } from './sshTarget.ts';
import { KeysPanel, loadKeys, sshKeys } from './termTools.tsx';
import { addGroupReq, editGroupReq, openFilesReq, openNew, runGroup } from './Terminals.tsx';

type Tab = 'hosts' | 'keys' | 'tunnels' | 'snippets';
const TAB_KEY = 'hl.term.dash';
const VIEW_KEY = 'hl.term.view';
const RECENT_KEY = 'hl.term.recent';
const QUICK = 'tg-quick';
const home = (p: string) => p.replace(/^\/Users\/[^/]+/, '~');
const COLORS = ['#e8833a', '#2f80ed', '#16a085', '#8e44ad', '#c0392b', '#2c3e50', '#d4a017', '#27ae60'];
const colorOf = (s: string) => COLORS[[...s].reduce((a, c) => a + c.charCodeAt(0), 0) % COLORS.length]!;
function recent(): Record<string, number> { try { return JSON.parse(localStorage.getItem(RECENT_KEY) ?? '{}') as Record<string, number>; } catch { return {}; } }
function touch(id: string): void { try { localStorage.setItem(RECENT_KEY, JSON.stringify({ ...recent(), [id]: Date.now() })); } catch { /* 저장 안 됨 */ } }

type Saved = TerminalPreset & { group: TerminalGroup };
/** 저장된 항목을 연다: 이미 돌고 있으면 그 터미널로, 아니면 새로 */
async function openSaved(it: Saved, terms: TerminalView[], files = false): Promise<void> {
  touch(it.id);
  const live = terms.find((x) => x.presetId === it.id && x.alive);
  let id = live?.id;
  if (!id) {
    const v = await act(() => api<TerminalView>('/api/terminals', 'POST', { groupId: it.group.id, presetId: it.id }));
    if (!v) return;
    await refreshState();
    id = v.id;
  }
  if (files) openFilesReq.set(id);
  go(`#terminal/${id}`);
}
/** 총괄에게 서버 점검 부탁(읽기 전용 점검 도구를 쓴다) */
function askLead(it: Saved): void {
  void act(async () => {
    await api('/api/chat', 'POST', { text: t('「{name}」({target}, 저장 항목 {id}) 서버 상태를 점검해 줘. terminal_check 로 uptime·df -h·free -m·최근 에러 로그를 보고, 문제가 있으면 원인과 해결 방법을 알려 줘.', { name: it.name, target: it.target ?? '', id: it.id }) });
    go('#po');
  }, t('총괄에게 점검을 맡겼습니다'));
}
/** 그룹의 저장된 터미널 목록을 바꿔 저장 */
async function saveItems(g: TerminalGroup, items: TerminalPreset[]): Promise<void> {
  await api(`/api/terminal-groups/${g.id}`, 'PUT', { items });
}

export function TermDashboard({ snap }: { snap: StateSnapshot }) {
  const tv = snap.terminals;
  const groups = (tv?.groups ?? []).filter((g) => g.id !== QUICK || (g.items?.length ?? 0) > 0 || tv?.terminals.some((x) => x.groupId === QUICK));
  const terms = tv?.terminals ?? [];
  const all: Saved[] = groups.flatMap((g) => (g.items ?? []).map((it) => ({ ...it, group: g })));
  const [tab, setTab] = useState<Tab>(() => (localStorage.getItem(TAB_KEY) as Tab | null) ?? 'hosts');
  const pick = (x: Tab) => { setTab(x); try { localStorage.setItem(TAB_KEY, x); } catch { /* 저장 안 됨 */ } };
  const [q, setQ] = useState('');
  const keys = useBox(sshKeys);
  useEffect(() => { if (sshKeys.get() === null) void loadKeys(); }, []);

  const hosts = all.filter((x) => x.kind === 'ssh');
  const tunnels = all.filter((x) => x.kind === 'tunnel');
  const ql = q.trim().toLowerCase();
  const matches = ql ? hosts.filter((h) => `${h.name} ${h.target} ${h.group.name}`.toLowerCase().includes(ql)) : [];
  /** 빠른 연결: 맞는 호스트가 하나면 그것, 아니면 입력한 대상으로 바로 */
  const connect = () => {
    const raw = q.trim().replace(/^ssh\s+/, '');
    if (!raw) return;
    const exact = hosts.find((h) => h.name.toLowerCase() === raw.toLowerCase() || h.target === raw);
    if (exact) { void openSaved(exact, terms); setQ(''); return; }
    if (matches.length === 1 && !raw.includes('@')) { void openSaved(matches[0]!, terms); setQ(''); return; }
    void act(async () => {
      const v = await api<TerminalView>('/api/terminals/quick', 'POST', { target: raw });
      await refreshState();
      setQ('');
      go(`#terminal/${v.id}`);
    });
  };

  const NAV: [Tab, string, number][] = [['hosts', t('호스트'), hosts.length], ['keys', t('키@nav'), keys?.length ?? 0], ['tunnels', t('포트 포워딩'), tunnels.length], ['snippets', t('명령 조각'), tv?.snippets?.length ?? 0]];
  return (
    <div className="d2">
      <form className="d2-bar" onSubmit={(e) => { e.preventDefault(); connect(); }}>
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('호스트 찾기 또는 {ex}', { ex: 'ssh user@hostname…' })} aria-label={t('빠른 연결')} />
        <button type="submit" className="btn primary" disabled={!q.trim()}>{t('연결')}</button>
        {ql && (
          <ul className="d2-suggest">
            {matches.slice(0, 8).map((h) => (
              <li key={h.id}><button type="button" onClick={() => { void openSaved(h, terms); setQ(''); }}><Avatar name={h.name} /> <b>{h.name}</b> <span className="mono muted">{h.target}</span></button></li>
            ))}
            {!matches.some((h) => h.target === q.trim()) && <li><button type="submit">⏎ {t('「{target}」 바로 연결(저장 안 함)', { target: q.trim().replace(/^ssh\s+/, '') })}</button></li>}
          </ul>
        )}
      </form>
      <div className="d2-wrap">
        <nav className="d2-nav" aria-label={t('터미널 메뉴')}>
          {NAV.map(([k, label, n]) => <button key={k} type="button" className={tab === k ? 'on' : ''} onClick={() => pick(k)}>{label}<span>{n}</span></button>)}
        </nav>
        <div className="d2-main">
          {tab === 'hosts' && <HostsTab groups={groups} all={all} terms={terms} q={ql} />}
          {tab === 'keys' && <KeysPanel />}
          {tab === 'tunnels' && <TunnelsTab groups={groups} tunnels={tunnels} hosts={hosts} terms={terms} />}
          {tab === 'snippets' && <SnippetsTab snap={snap} groups={groups} />}
        </div>
      </div>
    </div>
  );
}

function Avatar({ name, kind }: { name: string; kind?: string }) {
  return <span className="d2-av" style={{ background: kind === 'local' ? '#4a5a66' : colorOf(name) }} aria-hidden="true">{kind === 'local' ? '›_' : kind === 'tunnel' ? '⇄' : (name.trim()[0] ?? '?').toUpperCase()}</span>;
}

/* ---------- 호스트 ---------- */
const editHostReq = box<{ item?: Saved; kind: 'ssh' | 'tunnel' } | null>(null);

function HostsTab({ groups, all, terms, q }: { groups: TerminalGroup[]; all: Saved[]; terms: TerminalView[]; q: string }) {
  const [group, setGroup] = useState<string | null>(null);
  const [view, setView] = useState<'cards' | 'list'>(() => (localStorage.getItem(VIEW_KEY) as 'cards' | 'list' | null) ?? 'cards');
  const [sort, setSort] = useState<'name' | 'recent'>('name');
  const setV = (v: 'cards' | 'list') => { setView(v); try { localStorage.setItem(VIEW_KEY, v); } catch { /* 저장 안 됨 */ } };
  const rec = recent();
  const filt = (x: Saved) => (!group || x.group.id === group) && (!q || `${x.name} ${x.target ?? ''} ${x.cwd ?? ''} ${x.group.name}`.toLowerCase().includes(q));
  const order = (a: Saved, b: Saved) => (sort === 'recent' ? (rec[b.id] ?? 0) - (rec[a.id] ?? 0) : 0) || a.name.localeCompare(b.name);
  const hosts = all.filter((x) => x.kind === 'ssh').filter(filt).sort(order);
  const locals = all.filter((x) => (x.kind ?? 'local') === 'local').filter(filt).sort(order);
  const live = terms.filter((x) => x.alive);
  const isOn = (it: Saved) => terms.some((x) => x.presetId === it.id && x.alive);

  const card = (it: Saved) => (
    <div key={it.id} className={`d2-card${isOn(it) ? ' on' : ''}`}>
      <button type="button" className="d2-card-main" onClick={() => void openSaved(it, terms)} title={t('누르면 접속')}>
        <Avatar name={it.name} kind={it.kind ?? 'local'} />
        <span className="d2-card-t"><b>{it.name}</b><span className="mono">{it.kind === 'ssh' ? it.target : home(it.cwd || it.group.cwd)}{it.command ? ` · ${it.command}` : ''}</span></span>
        {isOn(it) && <span className="d2-live" title={t('연결 중')} />}
      </button>
      <span className="d2-card-acts">
        {it.kind === 'ssh' && <button type="button" className="tm-ib" title={t('파일')} aria-label={t('파일')} onClick={() => void openSaved(it, terms, true)}>📁</button>}
        {it.kind === 'ssh' && <button type="button" className="tm-ib" title={t('총괄에게 점검 맡기기')} aria-label={t('총괄에게 점검 맡기기')} onClick={() => askLead(it)}>🩺</button>}
        <button type="button" className="tm-ib" title={t('고치기')} aria-label={t('고치기')} onClick={() => (it.kind === 'ssh' ? editHostReq.set({ item: it, kind: 'ssh' }) : editGroupReq.set(it.group.id))}>✎</button>
      </span>
    </div>
  );
  const rows = (list: Saved[]) => (
    <table className="d2-table">
      <tbody>
        {list.map((it) => (
          <tr key={it.id} className={isOn(it) ? 'on' : ''}>
            <td><button type="button" className="d2-row-main" onClick={() => void openSaved(it, terms)}><Avatar name={it.name} kind={it.kind ?? 'local'} /> <b>{it.name}</b>{isOn(it) && <span className="d2-live" />}</button></td>
            <td className="mono muted">{it.kind === 'ssh' ? it.target : home(it.cwd || it.group.cwd)}</td>
            <td className="muted">{it.group.name}</td>
            <td className="d2-row-acts">{it.kind === 'ssh' && <><button type="button" className="tm-ib" aria-label={t('파일')} onClick={() => void openSaved(it, terms, true)}>📁</button><button type="button" className="tm-ib" aria-label={t('총괄에게 점검 맡기기')} onClick={() => askLead(it)}>🩺</button></>}<button type="button" className="tm-ib" aria-label={t('고치기')} onClick={() => (it.kind === 'ssh' ? editHostReq.set({ item: it, kind: 'ssh' }) : editGroupReq.set(it.group.id))}>✎</button></td>
          </tr>
        ))}
      </tbody>
    </table>
  );

  return (
    <>
      <div className="d2-tools">
        <button type="button" className="btn primary" onClick={() => editHostReq.set({ kind: 'ssh' })}>{t('+ 새 호스트')}</button>
        <button type="button" className="btn" onClick={() => addGroupReq.set(Date.now())}>{t('+ 새 그룹')}</button>
        <span className="d2-sp" />
        <select value={sort} onChange={(e) => setSort(e.target.value as 'name' | 'recent')} aria-label={t('정렬')}><option value="name">{t('이름순')}</option><option value="recent">{t('최근 접속순')}</option></select>
        <span className="d2-seg" role="radiogroup" aria-label={t('보기')}>
          <button type="button" role="radio" aria-checked={view === 'cards'} className={view === 'cards' ? 'on' : ''} onClick={() => setV('cards')} title={t('카드')}>▦</button>
          <button type="button" role="radio" aria-checked={view === 'list'} className={view === 'list' ? 'on' : ''} onClick={() => setV('list')} title={t('목록')}>☰</button>
        </span>
      </div>

      {live.length > 0 && (
        <div className="d2-running">
          <span className="muted">{t('실행 중')}</span>
          {live.map((x) => <a key={x.id} href={`#terminal/${x.id}`} className="d2-chip"><span className="d2-live" /> {x.name}</a>)}
        </div>
      )}

      <h3 className="d2-h">{t('그룹')}{group && <button type="button" className="d2-filter" onClick={() => setGroup(null)}>{groups.find((g) => g.id === group)?.name} ×</button>}</h3>
      <div className="d2-grid">
        {groups.map((g) => {
          const items = g.items ?? [];
          const nHosts = items.filter((x) => x.kind === 'ssh').length;
          const liveN = terms.filter((x) => x.groupId === g.id && x.alive).length;
          return (
            <div key={g.id} className={`d2-card grp${group === g.id ? ' sel' : ''}`}>
              <button type="button" className="d2-card-main" onClick={() => setGroup(group === g.id ? null : g.id)} title={t('이 그룹만 보기')}>
                <span className="d2-av grp" aria-hidden="true">▦{liveN > 0 && <i className="d2-live-n" title={t('{n}개 실행 중', { n: liveN })}>{liveN}</i>}</span>
                <span className="d2-card-t"><b>{g.id === QUICK ? t('빠른 연결') : g.name}</b><span>{t('호스트 {h} · 저장 {s}', { h: nHosts, s: items.length })}</span></span>
              </button>
              <span className="d2-card-acts">
                {items.length > 0 && <button type="button" className="tm-ib" title={t('그룹 실행')} aria-label={t('그룹 실행')} onClick={() => void runGroup(g)}>▶</button>}
                <button type="button" className="tm-ib" title={t('+ 터미널')} aria-label={t('+ 터미널')} onClick={() => void openNew(g.id)}>+</button>
                <button type="button" className="tm-ib" title={t('고치기')} aria-label={t('고치기')} onClick={() => editGroupReq.set(g.id)}>✎</button>
              </span>
            </div>
          );
        })}
      </div>

      <h3 className="d2-h">{t('호스트')}</h3>
      {!hosts.length && <div className="td-empty">{q ? t('맞는 호스트가 없습니다') : t('저장된 SSH 호스트가 없습니다. 「+ 새 호스트」로 추가하거나 그룹 고치기에서 ~/.ssh/config 를 불러오세요.')}</div>}
      {hosts.length > 0 && (view === 'cards' ? <div className="d2-grid">{hosts.map(card)}</div> : rows(hosts))}

      {locals.length > 0 && <>
        <h3 className="d2-h">{t('로컬 터미널')}</h3>
        {view === 'cards' ? <div className="d2-grid">{locals.map(card)}</div> : rows(locals)}
      </>}
      <HostForm groups={groups} />
    </>
  );
}

/** 새 호스트·호스트 고치기(SSH) — 이름·주소·키·그룹·접속 뒤 명령 */
/** 호스트 추가·고치기 — 오른쪽 패널, 주소 · 일반 · SSH 포트 · 인증 칸으로 나눈다 */
function HostForm({ groups }: { groups: TerminalGroup[] }) {
  const req = useBox(editHostReq);
  const keys = useBox(sshKeys);
  const real = groups.filter((g) => g.id !== QUICK);
  const blank = { name: '', host: '', port: '22', user: '', identity: '', group: '', newGroup: '', command: '' };
  const [f, setF] = useState(blank);
  const [keyMenu, setKeyMenu] = useState(false);
  const [customKey, setCustomKey] = useState(false);
  useEffect(() => {
    if (!req) return;
    const it = req.item;
    const tg = splitTarget(it?.target ?? '');
    setF({ ...blank, name: it?.name ?? '', host: tg.host, port: tg.port || '22', user: tg.user, identity: it?.identity ?? '', group: it?.group.id ?? real[0]?.id ?? '__new', command: it?.command ?? '' });
    setKeyMenu(false);
    setCustomKey(false);
    if (sshKeys.get() === null) void loadKeys();
  }, [req]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!req) return null;
  const close = () => editHostReq.set(null);
  const target = joinTarget(f.user, f.host, f.port);
  const portOk = !f.port.trim() || (/^\d{1,5}$/.test(f.port.trim()) && +f.port > 0 && +f.port < 65536);
  // 주소 칸에 user@host:port 를 통째로 붙여 넣으면 나눠 담는다
  const setHost = (v: string) => {
    if (/[@]|:\d+$/.test(v.trim())) {
      const tg = splitTarget(v);
      setF({ ...f, host: tg.host, user: tg.user || f.user, port: tg.port || f.port });
    } else setF({ ...f, host: v });
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!target || !portOk) return;
    void act(async () => {
      let g = real.find((x) => x.id === f.group);
      if (!g) g = await api<TerminalGroup>('/api/terminal-groups', 'POST', { name: f.newGroup.trim() || t('서버'), cwd: '' });
      const item: TerminalPreset = { id: req.item && req.item.group.id === g.id ? req.item.id : '', name: f.name.trim() || f.host.trim(), kind: 'ssh', target, identity: f.identity.trim() || undefined, command: f.command.trim() || undefined };
      if (req.item && req.item.group.id !== g.id) await saveItems(req.item.group, (req.item.group.items ?? []).filter((x) => x.id !== req.item!.id));
      const cur = g.items ?? [];
      await saveItems(g, req.item && req.item.group.id === g.id ? cur.map((x) => (x.id === req.item!.id ? item : x)) : [...cur, item]);
      await refreshState();
      close();
    }, req.item ? t('호스트를 고쳤습니다') : t('호스트를 저장했습니다'));
  };
  const remove = () => {
    const it = req.item;
    if (!it || !confirm(t('「{name}」 호스트를 지울까요? 열려 있는 터미널은 그대로입니다.', { name: it.name }))) return;
    void act(async () => { await saveItems(it.group, (it.group.items ?? []).filter((x) => x.id !== it.id)); await refreshState(); close(); }, t('호스트를 지웠습니다'));
  };
  const importKey = async (file: File) => {
    setKeyMenu(false);
    const text = await file.text();
    await act(async () => {
      await api('/api/ssh-keys/import', 'POST', { name: file.name, text });
      await loadKeys();
      setF((cur) => ({ ...cur, identity: `~/.ssh/${file.name}` }));
    }, t('가져왔습니다: ~/.ssh/{name}', { name: file.name }));
  };
  const keyInfo = keys?.find((k) => `~/.ssh/${k.name}` === f.identity || k.path === f.identity);
  return (
    <div className="d2-modal d2-side" role="dialog" aria-label={req.item ? t('호스트 고치기') : t('새 호스트')} onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}>
      <form className="d2-drawer" onSubmit={submit}>
        <header className="d2-drawer-h">
          <h3>{req.item ? t('호스트 고치기') : t('새 호스트')}</h3>
          <button type="button" className="tm-ib" aria-label={t('닫기')} onClick={close}>✕</button>
        </header>
        <div className="d2-drawer-b">
          <section className="d2-fs">
            <h4>{t('주소')}</h4>
            <div className="d2-addr">
              <span className="d2-av grp" aria-hidden="true">▤</span>
              <input className="mono" autoFocus value={f.host} onChange={(e) => setHost(e.target.value)} placeholder={t('IP 또는 호스트 이름')} aria-label={t('주소')} required />
            </div>
          </section>
          <section className="d2-fs">
            <h4>{t('일반')}</h4>
            <input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder={t('이름 (비우면 주소)')} aria-label={t('이름')} />
            <select value={f.group} onChange={(e) => setF({ ...f, group: e.target.value })} aria-label={t('그룹')}>
              {real.map((g) => <option key={g.id} value={g.id}>▦ {g.name}</option>)}
              <option value="__new">{t('+ 새 그룹…')}</option>
            </select>
            {f.group === '__new' && <input value={f.newGroup} onChange={(e) => setF({ ...f, newGroup: e.target.value })} placeholder={t('새 그룹 이름 (예: 운영 서버)')} aria-label={t('새 그룹 이름')} />}
          </section>
          <section className="d2-fs">
            <div className="d2-port">
              <b>{t('SSH 포트')}</b>
              <input className={`mono${portOk ? '' : ' bad'}`} inputMode="numeric" value={f.port} onChange={(e) => setF({ ...f, port: e.target.value.replace(/\D/g, '').slice(0, 5) })} placeholder="22" aria-label={t('SSH 포트')} />
            </div>
            <hr />
            <h4>{t('인증')}</h4>
            <div className="d2-ico-in"><span aria-hidden="true">👤</span><input className="mono" value={f.user} onChange={(e) => setF({ ...f, user: e.target.value.replace(/[@\s]/g, '') })} placeholder={t('사용자 이름 (예: ec2-user)')} aria-label={t('사용자 이름')} /></div>
            {f.identity ? (
              <div className="d2-keychip">
                <span aria-hidden="true">🔑</span>
                {customKey || !keyInfo
                  ? <input className="mono" value={f.identity} onChange={(e) => setF({ ...f, identity: e.target.value })} aria-label={t('키 파일')} />
                  : <span className="d2-keychip-t"><b className="mono">{keyInfo.name}</b><small>{[keyInfo.type, keyInfo.bits].filter(Boolean).join(' ')}{keyInfo.permOk ? '' : ` · ⚠ ${t('권한')}`}</small></span>}
                <button type="button" className="tm-ib" aria-label={t('키 빼기')} title={t('키 빼기')} onClick={() => { setF({ ...f, identity: '' }); setCustomKey(false); }}>✕</button>
              </div>
            ) : (
              <div className="d2-keyadd">
                <button type="button" className="d2-link" onClick={() => setKeyMenu(!keyMenu)} aria-expanded={keyMenu}>+ {t('키 · 인증서')}</button>
                {keyMenu && (
                  <div className="d2-menu" role="menu" onMouseLeave={() => setKeyMenu(false)}>
                    {keys === null && <div className="d2-menu-note">{t('불러오는 중…')}</div>}
                    {(keys ?? []).map((k) => (
                      <button type="button" role="menuitem" key={k.name} onClick={() => { setF({ ...f, identity: `~/.ssh/${k.name}` }); setKeyMenu(false); }}>
                        <span aria-hidden="true">🔑</span><span className="d2-menu-t"><b className="mono">{k.name}</b><small>{[k.type, k.bits].filter(Boolean).join(' ') || t('키')}</small></span>
                      </button>
                    ))}
                    {!!keys?.length && <hr />}
                    <label role="menuitem" className="d2-menu-i"><span aria-hidden="true">⤒</span>{t('키 파일 가져오기 (.pem)')}<input type="file" hidden onChange={(e) => { const file = e.target.files?.[0]; if (file) void importKey(file); e.target.value = ''; }} /></label>
                    <button type="button" role="menuitem" onClick={() => { setF({ ...f, identity: '~/.ssh/' }); setCustomKey(true); setKeyMenu(false); }}><span aria-hidden="true">✎</span>{t('경로 직접 입력…')}</button>
                  </div>
                )}
              </div>
            )}
            <p className="d2-note">🔒 {t('비밀번호는 저장하지 않습니다. 비밀번호로 들어가는 서버는 접속할 때 터미널에서 입력하세요. 키를 고르지 않으면 ssh 기본 키·에이전트를 씁니다.')}</p>
          </section>
          <section className="d2-fs">
            <h4>{t('접속 뒤 명령 (선택)')}</h4>
            <input className="mono" value={f.command} onChange={(e) => setF({ ...f, command: e.target.value })} placeholder="cd /srv/app" aria-label={t('접속 뒤 명령 (선택)')} />
          </section>
          {target && <div className="d2-preview mono">ssh {f.identity ? `-i ${f.identity} ` : ''}{f.port && f.port !== '22' ? `-p ${f.port} ` : ''}{target.replace(/:\d+$/, '')}</div>}
        </div>
        <footer className="d2-form-acts">
          {req.item && <button type="button" className="btn d2-del" onClick={remove}>{t('지우기')}</button>}
          <span className="d2-sp" />
          <button type="button" className="btn" onClick={close}>{t('취소')}</button>
          <button type="submit" className="btn primary" disabled={!target || !portOk}>{t('저장')}</button>
        </footer>
      </form>
    </div>
  );
}

/* ---------- 포트 포워딩 ---------- */
function TunnelsTab({ groups, tunnels, hosts, terms }: { groups: TerminalGroup[]; tunnels: Saved[]; hosts: Saved[]; terms: TerminalView[] }) {
  const real = groups.filter((g) => g.id !== QUICK);
  const [form, setForm] = useState<{ item?: Saved; name: string; via: string; type: 'L' | 'R' | 'D'; spec: string; identity: string; group: string } | null>(null);
  const liveOf = (it: Saved) => terms.find((x) => x.presetId === it.id && x.alive);
  const toggle = (it: Saved) => void act(async () => {
    const live = liveOf(it);
    if (live) await api(`/api/terminals/${live.id}`, 'DELETE');
    else await api('/api/terminals', 'POST', { groupId: it.group.id, presetId: it.id });
    await refreshState();
  });
  const edit = (it?: Saved) => {
    const [type, ...rest] = (it?.forward ?? 'L ').split(/\s+/);
    setForm({ item: it, name: it?.name ?? '', via: it?.target ?? hosts[0]?.target ?? '', type: (type as 'L' | 'R' | 'D') || 'L', spec: rest.join(' '), identity: it?.identity ?? hosts.find((h) => h.target === (it?.target ?? hosts[0]?.target))?.identity ?? '', group: it?.group.id ?? real[0]?.id ?? '' });
  };
  const save = (e: FormEvent) => {
    e.preventDefault();
    if (!form) return;
    void act(async () => {
      const g = real.find((x) => x.id === form.group) ?? await api<TerminalGroup>('/api/terminal-groups', 'POST', { name: t('터널'), cwd: '' });
      const item: TerminalPreset = { id: form.item && form.item.group.id === g.id ? form.item.id : '', name: form.name.trim() || `${form.type} ${form.spec}`, kind: 'tunnel', target: form.via.trim(), forward: `${form.type} ${form.spec.trim()}`, identity: form.identity.trim() || undefined };
      if (form.item && form.item.group.id !== g.id) await saveItems(form.item.group, (form.item.group.items ?? []).filter((x) => x.id !== form.item!.id));
      const cur = g.items ?? [];
      await saveItems(g, form.item && form.item.group.id === g.id ? cur.map((x) => (x.id === form.item!.id ? item : x)) : [...cur, item]);
      await refreshState();
      setForm(null);
    }, t('터널을 저장했습니다'));
  };
  const remove = (it: Saved) => { if (confirm(t('「{name}」 터널을 지울까요?', { name: it.name }))) void act(async () => { await saveItems(it.group, (it.group.items ?? []).filter((x) => x.id !== it.id)); await refreshState(); }, t('터널을 지웠습니다')); };
  const EX: Record<'L' | 'R' | 'D', string> = { L: '5432:localhost:5432', R: '8080:localhost:3000', D: '1080' };
  return (
    <>
      <div className="d2-tools"><button type="button" className="btn primary" onClick={() => edit()}>{t('+ 새 터널')}</button><span className="muted">{t('켜면 이 맥과 서버 사이에 포트를 이어 둡니다. 끄면 연결을 끊습니다.')}</span></div>
      {!tunnels.length && <div className="td-empty">{t('저장된 터널이 없습니다. 예: 서버 안쪽 DB 를 이 맥의 5432 로 — 로컬(L) 5432:db.internal:5432')}</div>}
      {tunnels.length > 0 && (
        <table className="d2-table">
          <thead><tr><th>{t('이름')}</th><th>{t('포워딩')}</th><th>{t('경유')}</th><th>{t('그룹')}</th><th>{t('켜기')}</th><th /></tr></thead>
          <tbody>
            {tunnels.map((it) => {
              const on = !!liveOf(it);
              return (
                <tr key={it.id} className={on ? 'on' : ''}>
                  <td><b>⇄ {it.name}</b></td>
                  <td className="mono">{it.forward}</td>
                  <td className="mono muted">{it.target}</td>
                  <td className="muted">{it.group.name}</td>
                  <td><button type="button" role="switch" aria-checked={on} className={`d2-switch${on ? ' on' : ''}`} onClick={() => toggle(it)} title={on ? t('끄기') : t('켜기')}><span /></button></td>
                  <td className="d2-row-acts">{on && <a className="tm-ib" href={`#terminal/${liveOf(it)!.id}`} title={t('터미널 보기')}>↗</a>}<button type="button" className="tm-ib" aria-label={t('고치기')} onClick={() => edit(it)}>✎</button><button type="button" className="tm-ib" aria-label={t('지우기')} onClick={() => remove(it)}>×</button></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {form && (
        <div className="d2-modal" role="dialog" aria-label={t('터널')} onMouseDown={(e) => { if (e.target === e.currentTarget) setForm(null); }}>
          <form className="d2-form" onSubmit={save}>
            <h3>{form.item ? t('터널 고치기') : t('새 터널')}</h3>
            <label>{t('종류')}
              <select value={form.type} onChange={(e) => setForm({ ...form, type: e.target.value as 'L' | 'R' | 'D' })}>
                <option value="L">{t('로컬(L) — 서버 쪽 포트를 이 맥에서 열기')}</option>
                <option value="R">{t('원격(R) — 이 맥의 포트를 서버에서 열기')}</option>
                <option value="D">{t('SOCKS(D) — 이 맥에 프록시 열기')}</option>
              </select>
            </label>
            <label>{t('포트')}<input className="mono" autoFocus value={form.spec} onChange={(e) => setForm({ ...form, spec: e.target.value })} placeholder={EX[form.type]} required /></label>
            <label>{t('경유 호스트')}
              <input className="mono" list="d2-hosts" value={form.via} onChange={(e) => setForm({ ...form, via: e.target.value, identity: hosts.find((h) => h.target === e.target.value)?.identity ?? form.identity })} placeholder="ec2-user@bastion" required />
              <datalist id="d2-hosts">{hosts.map((h) => <option key={h.id} value={h.target}>{h.name}</option>)}</datalist>
            </label>
            <label>{t('이름')}<input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder={t('예: 운영 DB')} /></label>
            <label>{t('그룹')}
              <select value={form.group} onChange={(e) => setForm({ ...form, group: e.target.value })}>{real.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}{!real.length && <option value="">{t('(새 그룹 「터널」)')}</option>}</select>
            </label>
            <div className="d2-form-acts"><span className="d2-sp" /><button type="button" className="btn" onClick={() => setForm(null)}>{t('취소')}</button><button type="submit" className="btn primary" disabled={!form.spec.trim() || !form.via.trim()}>{t('저장')}</button></div>
          </form>
        </div>
      )}
    </>
  );
}

/* ---------- 명령 조각(전체 편집) ---------- */
function SnippetsTab({ snap, groups }: { snap: StateSnapshot; groups: TerminalGroup[] }) {
  const saved = snap.terminals?.snippets ?? [];
  const [rows, setRows] = useState<Partial<TerminalSnippet>[]>(saved);
  const key = useMemo(() => JSON.stringify(saved), [saved]);
  useEffect(() => { setRows(saved); }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  const dirty = JSON.stringify(rows) !== JSON.stringify(saved);
  const set = (i: number, p: Partial<TerminalSnippet>) => setRows((l) => l.map((x, j) => (j === i ? { ...x, ...p } : x)));
  const save = () => void act(async () => { await api('/api/terminal-snippets', 'PUT', { items: rows.filter((r) => r.command?.trim()) }); await refreshState(); }, t('명령 조각을 저장했습니다'));
  return (
    <>
      <div className="d2-tools">
        <button type="button" className="btn" onClick={() => setRows((l) => [...l, { name: '', command: '', groupId: null, run: true }])}>{t('+ 조각 추가')}</button>
        <span className="muted">{t('터미널 위 「⌘ 조각」에서 눌러 넣습니다. 중괄호로 감싼 부분은 넣을 때 물어봅니다.')}</span>
        <span className="d2-sp" />
        {dirty && <button type="button" className="btn" onClick={() => setRows(saved)}>{t('되돌리기')}</button>}
        <button type="button" className="btn primary" disabled={!dirty} onClick={save}>{t('저장')}</button>
      </div>
      {!rows.length && <div className="td-empty">{t('자주 쓰는 명령을 저장해 두고 눌러서 넣으세요')}</div>}
      {rows.length > 0 && (
        <table className="d2-table d2-snips">
          <thead><tr><th>{t('이름')}</th><th>{t('명령')}</th><th>{t('쓰는 곳')}</th><th>{t('바로 실행')}</th><th title={t('입력을 기다리는 명령은 실행 패널 대신 터미널에서')}>{t('터미널에서')}</th><th /></tr></thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={r.id ?? `n${i}`}>
                <td><input value={r.name ?? ''} onChange={(e) => set(i, { name: e.target.value })} placeholder={t('이름')} /></td>
                <td><input className="mono" value={r.command ?? ''} onChange={(e) => set(i, { command: e.target.value })} placeholder="docker compose logs -f {service}" /></td>
                <td><select value={r.groupId ?? ''} onChange={(e) => set(i, { groupId: e.target.value || null })}><option value="">{t('모든 그룹')}</option>{groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}</select></td>
                <td><input type="checkbox" checked={r.run !== false} onChange={(e) => set(i, { run: e.target.checked })} aria-label={t('바로 실행')} /></td>
                <td><input type="checkbox" checked={r.runIn === 'terminal'} onChange={(e) => set(i, { runIn: e.target.checked ? 'terminal' : undefined })} aria-label={t('터미널에서 실행')} /></td>
                <td><button type="button" className="tm-ib" aria-label={t('지우기')} onClick={() => setRows((l) => l.filter((_, j) => j !== i))}>×</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

