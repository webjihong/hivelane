/**
 * 터미널 — 맨 왼쪽 아이콘 줄의 「터미널」.
 * 왼쪽: 그룹(이름 + 시작 폴더) 목록과 그 안의 터미널 · 오른쪽: 고른 터미널(xterm.js ↔ 서버 셸, WebSocket).
 * 터미널은 서버가 들고 있어 화면을 닫았다 열어도 이어진다(최근 출력부터 다시 그린다).
 */
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { StateSnapshot, TerminalGroup, TerminalView } from '../../shared/types.ts';
import { t } from './i18n.ts';
import { act, api, go, refreshState } from './store.ts';

const LAST = 'hl.term.last';
export function lastTerminalHash(): string {
  try { const id = localStorage.getItem(LAST); return id ? `#terminal/${id}` : '#terminal'; } catch { return '#terminal'; }
}
const home = (p: string) => p.replace(/^\/Users\/[^/]+/, '~');

/** 새 터미널을 만들고 그 화면으로 간다 */
async function openNew(groupId: string): Promise<void> {
  const v = await act(() => api<TerminalView>('/api/terminals', 'POST', { groupId }));
  if (!v) return;
  await refreshState();
  go(`#terminal/${v.id}`);
}

function GroupForm({ snap, group, onDone }: { snap: StateSnapshot; group?: TerminalGroup; onDone: () => void }) {
  const projects = snap.projects.filter((p) => p.path);
  const [name, setName] = useState(group?.name ?? '');
  const [cwd, setCwd] = useState(group?.cwd ?? '');
  const pick = (path: string) => {
    setCwd(path);
    const p = projects.find((x) => x.path === path);
    if (p && !name.trim()) setName(p.name);
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void act(async () => {
      if (group) await api(`/api/terminal-groups/${group.id}`, 'PUT', { name, cwd });
      else {
        const g = await api<TerminalGroup>('/api/terminal-groups', 'POST', { name, cwd });
        await openNew(g.id); // 그룹을 만들면 첫 터미널도 바로 연다
      }
      await refreshState();
      onDone();
    }, group ? t('그룹을 고쳤습니다') : undefined);
  };
  return (
    <form className="tm-form" onSubmit={submit}>
      <label>{t('그룹 이름')}<input value={name} onChange={(e) => setName(e.target.value)} placeholder={t('예: 쇼핑몰 API')} maxLength={60} autoFocus /></label>
      {projects.length > 0 && (
        <label>{t('프로젝트에서 고르기')}
          <select value={projects.some((p) => p.path === cwd) ? cwd : ''} onChange={(e) => pick(e.target.value)}>
            <option value="">{t('— 고르지 않음 —')}</option>
            {projects.map((p) => <option key={p.id} value={p.path}>{p.name}</option>)}
          </select>
        </label>
      )}
      <label>{t('시작 폴더')}<input className="mono" value={cwd} onChange={(e) => setCwd(e.target.value)} placeholder="~/Desktop/jobs/my-app" /></label>
      <p className="tm-hint">{t('이 그룹에서 여는 터미널은 이 폴더에서 시작합니다. 비우면 홈 폴더.')}</p>
      <div className="tm-form-acts">
        <button type="submit" className="btn primary" disabled={!name.trim()}>{group ? t('저장') : t('만들고 터미널 열기')}</button>
        <button type="button" className="btn" onClick={onDone}>{t('취소')}</button>
      </div>
    </form>
  );
}

/** 왼쪽 목록(사이드바 자리) */
export function TermSidebar({ snap, cur }: { snap: StateSnapshot; cur?: string }) {
  const tv = snap.terminals;
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [folded, setFolded] = useState<Record<string, boolean>>(() => { try { return JSON.parse(localStorage.getItem('hl.term.fold') ?? '{}') as Record<string, boolean>; } catch { return {}; } });
  const fold = (id: string) => setFolded((f) => { const n = { ...f, [id]: !f[id] }; try { localStorage.setItem('hl.term.fold', JSON.stringify(n)); } catch { /* 저장 안 됨 */ } return n; });
  const close = (v: TerminalView) => {
    if (v.alive && !confirm(t('「{name}」 터미널을 닫을까요? 실행 중인 프로그램도 함께 끝납니다.', { name: v.name }))) return;
    void act(async () => { await api(`/api/terminals/${v.id}`, 'DELETE'); await refreshState(); if (cur === v.id) go('#terminal'); });
  };
  const removeGroup = (g: TerminalGroup, n: number) => {
    if (!confirm(n ? t('「{name}」 그룹과 열린 터미널 {n}개를 닫을까요?', { name: g.name, n }) : t('「{name}」 그룹을 지울까요?', { name: g.name }))) return;
    void act(async () => { await api(`/api/terminal-groups/${g.id}`, 'DELETE'); await refreshState(); }, t('그룹을 지웠습니다'));
  };

  return (
    <nav className="sb tm-sb" aria-label={t('터미널')}>
      <div className="sb-top">
        <span className="sb-logo">{t('터미널')}</span>
        <button type="button" className="sb-icon" title={t('그룹 추가')} aria-label={t('그룹 추가')} onClick={() => { setAdding(true); setEditing(null); }}>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
        </button>
      </div>
      <div className="sb-scroll">
        {!tv && <div className="sb-empty">{t('서버를 새 버전으로 다시 시작하면 쓸 수 있습니다.')}</div>}
        {tv?.unavailable && <div className="tm-warn">{t('터미널 모듈(node-pty)을 불러오지 못했습니다.')} <span className="mono">{tv.unavailable}</span></div>}
        {adding && <div className="tm-panel"><GroupForm snap={snap} onDone={() => setAdding(false)} /></div>}
        {tv && tv.groups.length === 0 && !adding && (
          <div className="tm-start">
            <p>{t('그룹을 만들면 그 폴더에서 시작하는 터미널을 여러 개 묶어 쓸 수 있습니다.')}</p>
            <button type="button" className="sb-clean" onClick={() => setAdding(true)}>{t('+ 첫 그룹 만들기')}</button>
          </div>
        )}
        {tv?.groups.map((g) => {
          const terms = tv.terminals.filter((v) => v.groupId === g.id);
          return (
            <div key={g.id} className="tm-group">
              <div className="sb-h tm-gh">
                <button type="button" className="tm-fold" aria-expanded={!folded[g.id]} onClick={() => fold(g.id)}>{folded[g.id] ? '▸' : '▾'} <span className="tm-gname">{g.name}</span></button>
                <button type="button" className="sb-add" title={t('이 그룹에 터미널 열기')} aria-label={t('이 그룹에 터미널 열기')} onClick={() => void openNew(g.id)}>+</button>
                <button type="button" className="sb-add" title={t('그룹 고치기')} aria-label={t('그룹 고치기')} onClick={() => { setEditing(editing === g.id ? null : g.id); setAdding(false); }}>⋯</button>
              </div>
              <div className="tm-cwd mono" title={g.cwd}>{home(g.cwd)}</div>
              {editing === g.id && (
                <div className="tm-panel">
                  <GroupForm snap={snap} group={g} onDone={() => setEditing(null)} />
                  <button type="button" className="link-btn tm-del" onClick={() => removeGroup(g, terms.length)}>{t('그룹 지우기')}</button>
                </div>
              )}
              {!folded[g.id] && terms.map((v) => (
                <div key={v.id} className={`sb-item tm-item${cur === v.id ? ' on' : ''}${v.alive ? '' : ' dim'}`}>
                  <span className={`tm-dot${v.alive ? ' live' : ''}`} aria-hidden="true" />
                  <a href={`#terminal/${v.id}`} className="sb-name">{v.name}</a>
                  {!v.alive && <span className="sb-note t-muted">{t('끝남')}</span>}
                  <button type="button" className="tm-x" title={t('터미널 닫기')} aria-label={t('터미널 닫기')} onClick={() => close(v)}>×</button>
                </div>
              ))}
              {!folded[g.id] && terms.length === 0 && <button type="button" className="sb-more" onClick={() => void openNew(g.id)}>{t('+ 터미널 열기')}</button>}
            </div>
          );
        })}
      </div>
      {tv && !tv.persistent && !tv.unavailable && (
        <div className="tm-foot">{t('tmux 를 설치하면 서버가 다시 시작해도 터미널이 그대로 남습니다.')} <span className="mono">brew install tmux</span></div>
      )}
      {tv?.persistent && <div className="tm-foot ok">{t('tmux 로 실행 중 — 서버가 다시 시작해도 터미널이 남습니다.')}</div>}
    </nav>
  );
}

/** 터미널 한 개(xterm.js) — 서버 셸에 WebSocket 으로 붙는다 */
function TermPane({ id }: { id: string }) {
  const host = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<'connecting' | 'open' | 'closed' | 'exited'>('connecting');
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const term = new Terminal({
      cursorBlink: true, fontSize: 13, lineHeight: 1.15, scrollback: 5000, allowProposedApi: false,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, "D2Coding", monospace',
      theme: { background: '#14191d', foreground: '#dde3e8', cursor: '#f2b33d', selectionBackground: '#3a4a55' },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);
    try { fit.fit(); } catch { /* 숨겨진 상태 */ }
    const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/terminals/ws?id=${encodeURIComponent(id)}`);
    let exited = false;
    const send = (m: unknown) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m)); };
    const sendSize = () => { try { fit.fit(); } catch { /* 무시 */ } send({ t: 'r', c: term.cols, r: term.rows }); };
    ws.onopen = () => { setState('open'); sendSize(); term.focus(); };
    ws.onmessage = (ev) => {
      let m: { t: string; d?: string; code?: number };
      try { m = JSON.parse(String(ev.data)); } catch { return; }
      if (m.t === 'o' && m.d) term.write(m.d);
      else if (m.t === 'x') { exited = true; setState('exited'); term.write(`\r\n\x1b[2m[${t('프로세스가 끝났습니다 (코드 {code})', { code: m.code ?? 0 })}]\x1b[0m\r\n`); }
    };
    ws.onclose = () => { if (!exited) setState('closed'); };
    const dataSub = term.onData((d) => send({ t: 'i', d }));
    const ro = new ResizeObserver(() => sendSize());
    ro.observe(el);
    try { localStorage.setItem(LAST, id); } catch { /* 저장 안 됨 */ }
    return () => { ro.disconnect(); dataSub.dispose(); ws.close(); term.dispose(); };
  }, [id, retry]);

  return (
    <div className="tm-pane">
      {state === 'closed' && <div className="tm-banner">{t('연결이 끊겼습니다.')} <button type="button" className="link-btn" onClick={() => { setState('connecting'); setRetry((n) => n + 1); }}>{t('다시 연결')}</button></div>}
      <div ref={host} className="tm-xterm" />
    </div>
  );
}

/* ---------- 화면 나누기(좌우·상하) — 기기마다 저장 ---------- */
type Split = { dir: 'row' | 'col'; ids: string[] };
const SPLIT = 'hl.term.split';
const MAX_PANES = 4;
function loadSplits(): Record<string, Split> { try { return JSON.parse(localStorage.getItem(SPLIT) ?? '{}') as Record<string, Split>; } catch { return {}; } }
function saveSplits(s: Record<string, Split>): void { try { localStorage.setItem(SPLIT, JSON.stringify(s)); } catch { /* 저장 안 됨 */ } }

/** 오른쪽 본문: 고른 터미널(나눴으면 옆·아래에 다른 터미널들) */
export function TermMain({ snap, id }: { snap: StateSnapshot; id?: string }) {
  const tv = snap.terminals;
  const v = id ? tv?.terminals.find((x) => x.id === id) : undefined;
  const g = v ? tv?.groups.find((x) => x.id === v.groupId) : undefined;
  const [splits, setSplits] = useState(loadSplits);
  const [active, setActive] = useState<string | null>(null);
  const byId = new Map((tv?.terminals ?? []).map((x) => [x.id, x]));
  const split: Split = (id && splits[id]) || { dir: 'row', ids: [] };
  const panes = v ? [v, ...split.ids.filter((x) => x !== v.id).map((x) => byId.get(x)).filter((x): x is TerminalView => !!x)] : [];
  const setSplit = (next: Split) => { if (!id) return; const all = { ...splits, [id]: next }; if (!next.ids.length) delete all[id]; setSplits(all); saveSplits(all); };

  const rename = (x: TerminalView) => {
    const n = prompt(t('터미널 이름'), x.name);
    if (n && n.trim() && n !== x.name) void act(async () => { await api(`/api/terminals/${x.id}`, 'PUT', { name: n }); await refreshState(); });
  };
  /** 같은 그룹에 새 터미널을 열어 옆(row)·아래(col)에 붙인다 */
  const addSplit = (dir: 'row' | 'col') => {
    if (!g || panes.length >= MAX_PANES) return;
    void act(async () => {
      const nv = await api<TerminalView>('/api/terminals', 'POST', { groupId: g.id });
      await refreshState();
      setSplit({ dir, ids: [...split.ids.filter((x) => byId.has(x)), nv.id] });
      setActive(nv.id);
    });
  };
  const unsplit = (pid: string) => setSplit({ ...split, ids: split.ids.filter((x) => x !== pid) });

  if (!v) {
    return (
      <div className="tm-empty">
        <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M7 9l3 3-3 3M12 15h5" /></svg>
        <h2>{id ? t('이 터미널은 닫혔습니다') : t('터미널')}</h2>
        <p>{id ? t('서버가 다시 시작했거나 누군가 닫았습니다. 왼쪽에서 다른 터미널을 고르거나 새로 여세요.') : t('왼쪽에서 그룹의 터미널을 고르거나 「+」로 새로 여세요. 그룹마다 시작 폴더가 정해져 있습니다.')}</p>
        {tv && tv.groups.length > 0 && !id && <div className="tm-quick">{tv.groups.map((gr) => <button key={gr.id} type="button" className="btn" onClick={() => void openNew(gr.id)}>{t('{name}에서 열기', { name: gr.name })}</button>)}</div>}
      </div>
    );
  }
  const multi = panes.length > 1;
  return (
    <div className="tm-main">
      <header className="tm-head">
        <a href="#terminal" className="tm-back">{t('← 목록')}</a>
        <button type="button" className="tm-title" title={t('이름 바꾸기')} onClick={() => rename(v)}>{v.name}</button>
        <span className="tm-meta mono" title={v.cwd}>{g?.name ? `${g.name} · ` : ''}{home(v.cwd)}</span>
        {!v.alive && <span className="tm-meta">{t('끝남')}</span>}
        <span className="tm-acts">
          {g && <button type="button" className="tm-ib tm-split" title={t('옆으로 나누기')} aria-label={t('옆으로 나누기')} disabled={panes.length >= MAX_PANES} onClick={() => addSplit('row')}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M12 4v16" /></svg>
          </button>}
          {g && <button type="button" className="tm-ib tm-split" title={t('아래로 나누기')} aria-label={t('아래로 나누기')} disabled={panes.length >= MAX_PANES} onClick={() => addSplit('col')}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M3 12h18" /></svg>
          </button>}
          {multi && <button type="button" className="tm-ib tm-split" title={t('나누기 방향 바꾸기')} aria-label={t('나누기 방향 바꾸기')} onClick={() => setSplit({ ...split, dir: split.dir === 'row' ? 'col' : 'row' })}>⇄</button>}
          {g && <button type="button" className="btn small" onClick={() => void openNew(g.id)}>{t('+ 새 터미널')}</button>}
        </span>
      </header>
      <div className={`tm-panes tm-${split.dir}${multi ? ' multi' : ''}`}>
        {panes.map((p) => (
          <section key={p.id} className={`tm-cell${multi && active === p.id ? ' act' : ''}`} onMouseDown={() => setActive(p.id)}>
            {multi && (
              <div className="tm-cell-h">
                <span className={`tm-dot${p.alive ? ' live' : ''}`} aria-hidden="true" />
                <button type="button" className="tm-cell-name" title={t('이름 바꾸기')} onClick={() => rename(p)}>{p.name}</button>
                {p.id !== v.id && <a className="tm-ib" href={`#terminal/${p.id}`} title={t('이 터미널만 크게')} aria-label={t('이 터미널만 크게')}>⤢</a>}
                {p.id !== v.id && <button type="button" className="tm-ib" title={t('나누기에서 빼기(터미널은 그대로)')} aria-label={t('나누기에서 빼기(터미널은 그대로)')} onClick={() => unsplit(p.id)}>×</button>}
              </div>
            )}
            <TermPane id={p.id} />
          </section>
        ))}
      </div>
    </div>
  );
}
