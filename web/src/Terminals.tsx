/**
 * 터미널 — 맨 왼쪽 아이콘 줄의 「터미널」.
 * 왼쪽: 그룹(이름 + 시작 폴더) 목록과 그 안의 터미널 · 오른쪽: 고른 터미널(xterm.js ↔ 서버 셸, WebSocket).
 * 터미널은 서버가 들고 있어 화면을 닫았다 열어도 이어진다(최근 출력부터 다시 그린다).
 */
import { FitAddon } from '@xterm/addon-fit';
import { decodeOsc52 } from './osc52.ts';
import { copyText } from './copy.ts';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { useEffect, useRef, useState, type FormEvent, type ReactElement } from 'react';
import type { StateSnapshot, TerminalGroup, TerminalView } from '../../shared/types.ts';
import { t } from './i18n.ts';
import { act, api, box, go, refreshState, snapshot, toast, useBox } from './store.ts';
import { dropAt, leaves, prune, removeLeaf, rowOf, showIn, sideAt, type LayoutNode, type Side } from './termLayout.ts';
import { TermDashboard } from './TermDashboard.tsx';

import { onShortcut } from './shortcuts.ts';
import { closeFloat, floats, floatTerm, focusFloat } from './termFloat.ts';
import { poppedTerms } from './desktop.ts';
import { broadcast, FilePanel, fanOut, KeysPanel, loadKeys, panes, paneText, saveText, SearchBar, SnippetsPanel, sshKeys } from './termTools.tsx';

const LAST = 'hl.term.last';
export function lastTerminalHash(): string {
  try { const id = localStorage.getItem(LAST); return id ? `#terminal/${id}` : '#terminal'; } catch { return '#terminal'; }
}
const home = (p: string) => p.replace(/^\/Users\/[^/]+/, '~');

/** 터미널 종류 표시: SSH 🔐 · 터널 ⇄ (로컬은 표시 없음) */
function KindIcon({ kind }: { kind?: TerminalView['kind'] }) {
  if (kind === 'ssh') return <span className="tm-kind" title="SSH">🔐</span>;
  if (kind === 'tunnel') return <span className="tm-kind" title={t('터널')}>⇄</span>;
  return null;
}

/* ---------- 이름 바꾸기(그 자리에서) — 맥 앱(Electron)은 브라우저 prompt 창을 띄우지 못해 입력칸으로 바꾼다 ---------- */
type RenameTarget = { kind: 'term' | 'group'; id: string; where: 'side' | 'tab' | 'cell' };
const renaming = box<RenameTarget | null>(null);
/** 대시보드의 「고치기」 → 왼쪽 목록에서 그 그룹 편집 열기 */
export const editGroupReq = box<string | null>(null);
/** 대시보드의 「+ 새 그룹」 → 왼쪽 목록에서 새 그룹 양식 열기(값은 누른 시각) */
export const addGroupReq = box<number | null>(null);
/** 대시보드의 「📁 파일」 → 그 터미널을 열면서 파일 창도 열기 */
export const openFilesReq = box<string | null>(null);
const isRenaming = (r: RenameTarget | null, kind: RenameTarget['kind'], id: string, where: RenameTarget['where']) => !!r && r.kind === kind && r.id === id && r.where === where;
function saveName(kind: RenameTarget['kind'], id: string, name: string): void {
  void act(async () => { await api(kind === 'term' ? `/api/terminals/${id}` : `/api/terminal-groups/${id}`, 'PUT', { name }); await refreshState(); });
}
/** 이름 입력칸: Enter·바깥 누르기 = 저장, Esc = 취소 */
function NameEdit({ value, onSave, className }: { value: string; onSave: (v: string) => void; className?: string }) {
  const done = useRef(false);
  const finish = (v: string | null) => {
    if (done.current) return;
    done.current = true;
    renaming.set(null);
    if (v != null && v.trim() && v.trim() !== value) onSave(v.trim());
  };
  return (
    <input className={`tm-rename ${className ?? ''}`} defaultValue={value} maxLength={60} autoFocus aria-label={t('이름 바꾸기')}
      onFocus={(e) => e.currentTarget.select()} onClick={(e) => e.stopPropagation()} onMouseDown={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Enter') finish(e.currentTarget.value); else if (e.key === 'Escape') finish(null); }}
      onBlur={(e) => finish(e.currentTarget.value)} />
  );
}

/** 새 터미널을 만들고 그 화면으로 간다 */
export async function openNew(groupId: string): Promise<void> {
  const v = await act(() => api<TerminalView>('/api/terminals', 'POST', { groupId }));
  if (!v) return;
  await refreshState();
  go(`#terminal/${v.id}`);
}

type Item = { id?: string; name: string; kind: 'local' | 'ssh' | 'tunnel'; cwd: string; command: string; target: string; identity: string; forward: string };
const blankItem = (): Item => ({ name: '', kind: 'local', cwd: '', command: '', target: '', identity: '', forward: '' });

/** 그룹 실행: 저장된 터미널을 모두 열고(이미 돌고 있는 것은 건너뜀) 열린 것들을 나눠 보여 준다 */
export async function runGroup(g: TerminalGroup): Promise<void> {
  const r = await act(() => api<{ opened: TerminalView[]; skipped: number }>(`/api/terminal-groups/${g.id}/run`, 'POST', {}));
  if (!r) return;
  await refreshState();
  if (!r.opened.length) { toast(t('저장된 터미널이 모두 이미 열려 있습니다')); return; }
  const [first] = r.opened;
  // 연 터미널들을 옆으로 나란히(이미 열려 있던 저장 터미널도 같이)
  const ids = [...(snapshot.get()?.terminals?.terminals ?? []).filter((v) => v.groupId === g.id && v.alive && v.presetId).map((v) => v.id)];
  setGroupLayout(g.id, rowOf(ids.length ? ids : r.opened.map((v) => v.id)));
  toast(t('{n}개 터미널을 열었습니다', { n: r.opened.length }), 'good');
  go(`#terminal/${first!.id}`);
}

function GroupForm({ snap, group, onDone }: { snap: StateSnapshot; group?: TerminalGroup; onDone: () => void }) {
  const projects = snap.projects.filter((p) => p.path);
  const [name, setName] = useState(group?.name ?? '');
  const [cwd, setCwd] = useState(group?.cwd ?? '');
  const [items, setItems] = useState<Item[]>(() => (group?.items ?? []).map((x) => ({ id: x.id, name: x.name, kind: x.kind ?? 'local', cwd: x.cwd ?? '', command: x.command ?? '', target: x.target ?? '', identity: x.identity ?? '', forward: x.forward ?? '' })));
  const open = group ? (snap.terminals?.terminals ?? []).filter((v) => v.groupId === group.id && v.alive) : [];
  const keys = useBox(sshKeys);
  useEffect(() => { if (sshKeys.get() === null) void loadKeys(); }, []);
  const pick = (path: string) => {
    setCwd(path);
    const p = projects.find((x) => x.path === path);
    if (p && !name.trim()) setName(p.name);
  };
  const setItem = (i: number, patch: Partial<Item>) => setItems((l) => l.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  /** 지금 열린 터미널(아직 목록에 없는 것)을 저장 목록에 넣는다 — 이름·폴더만, 시작 명령은 직접 적는다 */
  const fromOpen = () => setItems((l) => {
    const have = new Set(l.map((x) => x.id).filter(Boolean));
    const base = group?.cwd ?? '';
    const add = open.filter((v) => !v.presetId || !have.has(v.presetId)).map((v): Item => ({ ...blankItem(), name: v.name, kind: v.kind ?? 'local', target: v.target ?? '', forward: v.forward ?? '', cwd: v.kind && v.kind !== 'local' ? '' : v.cwd === base ? '' : v.cwd.startsWith(`${base}/`) ? v.cwd.slice(base.length + 1) : v.cwd }));
    return [...l, ...add];
  });
  /** ~/.ssh/config 의 서버를 SSH 항목으로(이미 있는 별칭은 건너뜀) */
  const fromSshConfig = () => void act(async () => {
    const hosts = await api<{ alias: string; hostname?: string; user?: string; port?: number }[]>('/api/terminals/ssh-config');
    if (!hosts.length) { toast(t('~/.ssh/config 에 서버(Host)가 없습니다')); return; }
    setItems((l) => {
      const have = new Set(l.filter((x) => x.kind !== 'local').map((x) => x.target));
      return [...l, ...hosts.filter((h) => !have.has(h.alias)).map((h): Item => ({ ...blankItem(), kind: 'ssh', name: h.alias, target: h.alias }))];
    });
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const list = items.filter((x) => x.name.trim() || x.command.trim() || x.target.trim()).map((x) => ({ ...x, name: x.name.trim() || x.target.trim() || x.command.trim().split(/\s+/)[0]! }));
    void act(async () => {
      if (group) await api(`/api/terminal-groups/${group.id}`, 'PUT', { name, cwd, items: list });
      else {
        const g = await api<TerminalGroup>('/api/terminal-groups', 'POST', { name, cwd });
        if (list.length) { const saved = await api<TerminalGroup>(`/api/terminal-groups/${g.id}`, 'PUT', { items: list }); await runGroup(saved); }
        else await openNew(g.id); // 그룹을 만들면 첫 터미널도 바로 연다
      }
      await refreshState();
      onDone();
    }, group ? t('그룹을 저장했습니다') : undefined);
  };
  return (
    <form className="tm-form" onSubmit={submit}>
      <label>{t('그룹 이름')}<input value={name} onChange={(e) => setName(e.target.value)} placeholder={t('예: 로컬 서버')} maxLength={60} autoFocus /></label>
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

      <datalist id="hl-ssh-keys">{(keys ?? []).map((k) => <option key={k.name} value={`~/.ssh/${k.name}`}>{k.type ?? ''}</option>)}</datalist>
      <div className="tm-items">
        <div className="tm-items-h">{t('저장된 터미널')} <span className="tm-hint">{t('「그룹 실행 ▶」을 누르면 모두 열고 시작 명령을 실행합니다')}</span></div>
        {items.map((x, i) => (
          <div key={x.id ?? `n${i}`} className={`tm-item-row k-${x.kind}`}>
            <select value={x.kind} onChange={(e) => setItem(i, { kind: e.target.value as Item['kind'] })} aria-label={t('종류')}>
              <option value="local">{t('로컬')}</option><option value="ssh">SSH</option><option value="tunnel">{t('터널')}</option>
            </select>
            <input value={x.name} onChange={(e) => setItem(i, { name: e.target.value })} placeholder={t('이름 (예: api)')} maxLength={60} aria-label={t('이름')} />
            {x.kind === 'local'
              ? <input className="mono" value={x.cwd} onChange={(e) => setItem(i, { cwd: e.target.value })} placeholder={t('하위 폴더 (선택)')} aria-label={t('폴더')} />
              : <input className="mono" value={x.target} onChange={(e) => setItem(i, { target: e.target.value })} placeholder={t('user@host:22 또는 별칭')} aria-label={t('접속 대상')} />}
            {x.kind === 'tunnel'
              ? <input className="mono wide" value={x.forward} onChange={(e) => setItem(i, { forward: e.target.value })} placeholder={t('포워딩 (예: L 5432:localhost:5432 · D 1080)')} aria-label={t('포워딩')} />
              : <input className="mono wide" value={x.command} onChange={(e) => setItem(i, { command: e.target.value })} placeholder={x.kind === 'ssh' ? t('접속 뒤 명령 (선택, 예: cd /srv/app)') : t('시작 명령 (예: npm run dev)')} aria-label={t('시작 명령')} />}
            {x.kind !== 'local' && <input className="mono wide" list="hl-ssh-keys" value={x.identity} onChange={(e) => setItem(i, { identity: e.target.value })} placeholder={t('키 파일 (선택, 예: ~/.ssh/id_ed25519)')} aria-label={t('키 파일')} />}
            <button type="button" className="tm-x on" title={t('빼기')} aria-label={t('빼기')} onClick={() => setItems((l) => l.filter((_, j) => j !== i))}>×</button>
          </div>
        ))}
        <div className="tm-form-acts">
          <button type="button" className="btn" disabled={items.length >= 20} onClick={() => setItems((l) => [...l, blankItem()])}>{t('+ 추가')}</button>
          <button type="button" className="btn" disabled={items.length >= 20} onClick={fromSshConfig}>{t('~/.ssh/config 불러오기')}</button>
          {open.length > 0 && <button type="button" className="btn" onClick={fromOpen}>{t('지금 열린 터미널 불러오기 ({n})', { n: open.length })}</button>}
        </div>
      </div>

      <div className="tm-form-acts">
        <button type="submit" className="btn primary" disabled={!name.trim()}>{group ? t('저장') : items.length ? t('만들고 그룹 실행') : t('만들고 터미널 열기')}</button>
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
  const ren = useBox(renaming);
  const editReq = useBox(editGroupReq);
  useEffect(() => { if (editReq) { setEditing(editReq); setAdding(false); editGroupReq.set(null); } }, [editReq]);
  const addReq = useBox(addGroupReq);
  useEffect(() => { if (addReq) { setAdding(true); setEditing(null); addGroupReq.set(null); } }, [addReq]);
  const renameTerm = (v: TerminalView) => renaming.set({ kind: 'term', id: v.id, where: 'side' });
  const renameGroup = (g: TerminalGroup) => renaming.set({ kind: 'group', id: g.id, where: 'side' });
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
        <a href="#terminal" className={`sb-now${!cur ? ' on' : ''}`}>
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><rect x="3" y="3" width="7" height="9" rx="1.5" /><rect x="14" y="3" width="7" height="5" rx="1.5" /><rect x="14" y="12" width="7" height="9" rx="1.5" /><rect x="3" y="16" width="7" height="5" rx="1.5" /></svg>
          {t('대시보드')}
          {(tv?.terminals.filter((x) => x.alive).length ?? 0) > 0 && <span className="sb-now-n">{tv!.terminals.filter((x) => x.alive).length}</span>}
        </a>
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
                {isRenaming(ren, 'group', g.id, 'side')
                  ? <NameEdit value={g.name} onSave={(n) => saveName('group', g.id, n)} className="tm-rename-g" />
                  : <button type="button" className="tm-fold" aria-expanded={!folded[g.id]} onClick={() => fold(g.id)} onDoubleClick={() => renameGroup(g)} title={t('두 번 누르면 이름 바꾸기')}>{folded[g.id] ? '▸' : '▾'} <span className="tm-gname">{g.name}</span></button>}
                <button type="button" className="sb-add tm-hov" title={t('그룹 이름 바꾸기')} aria-label={t('그룹 이름 바꾸기')} onClick={() => renameGroup(g)}>✎</button>
                {(g.items?.length ?? 0) > 0 && <button type="button" className="sb-add tm-run" title={t('그룹 실행 — 저장된 터미널 {n}개 열기', { n: g.items!.length })} aria-label={t('그룹 실행')} onClick={() => void runGroup(g)}>▶</button>}
                <button type="button" className="sb-add" title={t('이 그룹에 터미널 열기')} aria-label={t('이 그룹에 터미널 열기')} onClick={() => void openNew(g.id)}>+</button>
                <button type="button" className="sb-add" title={t('그룹 고치기')} aria-label={t('그룹 고치기')} onClick={() => { setEditing(editing === g.id ? null : g.id); setAdding(false); }}>⋯</button>
              </div>
              <div className="tm-cwd mono" title={g.cwd}>{home(g.cwd)}{(g.items?.length ?? 0) > 0 && <span className="tm-saved"> · {t('저장 {n}', { n: g.items!.length })}</span>}</div>
              {editing === g.id && (
                <div className="tm-panel">
                  <GroupForm snap={snap} group={g} onDone={() => setEditing(null)} />
                  <button type="button" className="link-btn tm-del" onClick={() => removeGroup(g, terms.length)}>{t('그룹 지우기')}</button>
                </div>
              )}
              {!folded[g.id] && terms.map((v) => (
                <div key={v.id} className={`sb-item tm-item${cur === v.id ? ' on' : ''}${v.alive ? '' : ' dim'}`}>
                  <span className={`tm-dot${v.alive ? ' live' : ''}`} aria-hidden="true" />
                  <KindIcon kind={v.kind} />
                  {isRenaming(ren, 'term', v.id, 'side')
                    ? <NameEdit value={v.name} onSave={(n) => saveName('term', v.id, n)} />
                    : <a href={`#terminal/${v.id}`} className="sb-name" onDoubleClick={(e) => { e.preventDefault(); renameTerm(v); }} title={t('두 번 누르면 이름 바꾸기')}>{v.name}</a>}
                  {!v.alive && <span className="sb-note t-muted">{t('끝남')}</span>}
                  <button type="button" className="tm-x tm-float-btn" title={t('띄우기(떠 있는 창 · 다른 화면에서도 보임)')} aria-label={t('띄우기')} onClick={() => floatTerm(v.id)}>⧉</button>
                  <button type="button" className="tm-x" title={t('이름 바꾸기')} aria-label={t('이름 바꾸기')} onClick={() => renameTerm(v)}>✎</button>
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

/** 고른 글 복사 + 「내용이 복사되었습니다」(빈칸만이면 안 함) */
function copied(text: string): void {
  if (!text.trim()) return;
  void copyText(text).then((r) => { if (r !== 'empty') toast(r === 'ok' ? t('내용이 복사되었습니다') : t('복사하지 못했습니다'), r === 'ok' ? 'good' : 'crit'); });
}

/** 터미널 한 개(xterm.js) — 서버 셸에 WebSocket 으로 붙는다 */
export function TermPane({ id }: { id: string }) {
  const host = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<'connecting' | 'open' | 'closed' | 'exited'>('connecting');
  const [retry, setRetry] = useState(0);
  /** 끊긴 뒤 저절로 다시 붙기(서버 재시작 등) — 몇 번째 시도인지(붙으면 0) */
  const tries = useRef(0);
  const [xterm, setXterm] = useState<Terminal | null>(null);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const term = new Terminal({
      cursorBlink: true, fontSize: 13, lineHeight: 1.15, scrollback: 5000, allowProposedApi: false,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, "D2Coding", monospace',
      theme: { background: '#14191d', foreground: '#dde3e8', cursor: '#f2b33d', selectionBackground: '#3a4a55' },
      // tmux 마우스 모드(휠 스크롤용)에서도 ⌥ 끌기는 이 화면에서 직접 고르기(⌘C·바로 복사)
      macOptionClickForcesSelection: true,
      rightClickSelectsWord: false,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);
    try { fit.fit(); } catch { /* 숨겨진 상태 */ }
    const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/terminals/ws?id=${encodeURIComponent(id)}`);
    let exited = false;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const send = (m: unknown) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m)); };
    const sendSize = () => { try { fit.fit(); } catch { /* 무시 */ } send({ t: 'r', c: term.cols, r: term.rows }); };
    ws.onopen = () => { tries.current = 0; setState('open'); sendSize(); term.focus(); };
    ws.onmessage = (ev) => {
      let m: { t: string; d?: string; code?: number; m?: string };
      try { m = JSON.parse(String(ev.data)); } catch { return; }
      if (m.t === 'o' && m.d) term.write(m.d);
      else if (m.t === 'e') { exited = true; setState('exited'); term.write(`\r\n\x1b[33m${m.m ?? ''}\x1b[0m\r\n`); }
      else if (m.t === 'x') { exited = true; setState('exited'); term.write(`\r\n\x1b[2m[${t('프로세스가 끝났습니다 (코드 {code})', { code: m.code ?? 0 })}]\x1b[0m\r\n`); }
    };
    ws.onclose = () => {
      if (exited || disposed) return;
      setState('closed');
      // 1·2·4초 … 최대 5초 간격으로 다시 붙는다(터미널 세션은 서버 tmux 에 그대로 있음)
      const wait = Math.min(5000, 1000 * 2 ** Math.min(tries.current, 3));
      tries.current += 1;
      timer = setTimeout(() => setRetry((n) => n + 1), wait);
    };
    // 입력: 동시 입력이 켜져 있으면 대상 칸 모두에(termTools.fanOut)
    const dataSub = term.onData((d) => fanOut(id, d));
    panes.set(id, { send: (d) => send({ t: 'i', d }), term, openSearch: () => setSearching(true) });
    // ⌘F(맥)·Ctrl+Shift+F: 출력 검색
    term.attachCustomKeyEventHandler((e) => {
      if (e.type === 'keydown' && e.key.toLowerCase() === 'f' && (e.metaKey || (e.ctrlKey && e.shiftKey))) { e.preventDefault(); setSearching(true); return false; }
      // ⌘C: 고른 글이 있으면 복사(없으면 그대로 — 셸에 안 감)
      if (e.type === 'keydown' && e.metaKey && e.key.toLowerCase() === 'c' && term.hasSelection()) { e.preventDefault(); copied(term.getSelection()); return false; }
      return true;
    });
    setXterm(term);
    // 드래그(또는 두 번 눌러 단어)로 고르면 바로 복사 + 「내용이 복사되었습니다」
    const onMouseUp = () => { if (term.hasSelection()) copied(term.getSelection()); };
    el.addEventListener('mouseup', onMouseUp);
    // tmux(마우스 모드)에서 끌거나 두 번 눌러 고른 글: tmux 가 OSC 52 로 보낸다 → 클립보드 + 같은 안내
    const osc = term.parser.registerOscHandler(52, (data) => { const text = decodeOsc52(data); if (text) copied(text); return true; });
    // 오른쪽 클릭: 고른 글이 있으면 복사, 없으면 클립보드 붙여넣기(tmux 메뉴 대신)
    const onContext = (e: MouseEvent) => {
      e.preventDefault();
      if (term.hasSelection() && term.getSelection().trim()) { copied(term.getSelection()); term.clearSelection(); return; }
      void navigator.clipboard?.readText().then((v) => { if (v) term.paste(v); }).catch(() => toast(t('붙여넣지 못했습니다 — ⌘V 를 쓰세요'), 'crit'));
    };
    el.addEventListener('contextmenu', onContext, true);
    const ro = new ResizeObserver(() => sendSize());
    ro.observe(el);
    try { localStorage.setItem(LAST, id); } catch { /* 저장 안 됨 */ }
    return () => { disposed = true; if (timer) clearTimeout(timer); el.removeEventListener('mouseup', onMouseUp); el.removeEventListener('contextmenu', onContext, true); osc.dispose(); ro.disconnect(); dataSub.dispose(); ws.close(); if (panes.get(id)?.term === term) panes.delete(id); setXterm(null); term.dispose(); };
  }, [id, retry]);

  return (
    <div className="tm-pane">
      {state === 'closed' && <div className="tm-banner">{t('연결이 끊겼습니다 — 다시 연결하는 중…')} <button type="button" className="link-btn" onClick={() => { tries.current = 0; setState('connecting'); setRetry((n) => n + 1); }}>{t('지금 다시 연결')}</button></div>}
      {searching && xterm && <SearchBar term={xterm} onClose={() => setSearching(false)} />}
      <div ref={host} className="tm-xterm" />
    </div>
  );
}

/* ---------- 화면 배치(그룹마다, 기기마다 저장) — 탭을 끌어 칸의 왼쪽·오른쪽·위·아래·가운데에 놓는다 ---------- */
type GroupLayout = { root: LayoutNode | null };
const LAYOUT = 'hl.term.layout';
function loadLayouts(): Record<string, GroupLayout> { try { return JSON.parse(localStorage.getItem(LAYOUT) ?? '{}') as Record<string, GroupLayout>; } catch { return {}; } }
function saveLayouts(s: Record<string, GroupLayout>): void { try { localStorage.setItem(LAYOUT, JSON.stringify(s)); } catch { /* 저장 안 됨 */ } }
function setGroupLayout(groupId: string, root: LayoutNode | null): void { const all = loadLayouts(); all[groupId] = { root }; saveLayouts(all); }

const SIDE_LABEL: Record<Side, string> = { left: t('왼쪽에 붙이기'), right: t('오른쪽에 붙이기'), top: t('위에 붙이기'), bottom: t('아래에 붙이기'), center: t('이 칸과 바꾸기') };
const DRAG_TYPE = 'application/x-hivelane-term';

/** 끄는 동안 마우스 옆에 따라다니는 이름표 */
function dragGhost(e: DragEvent, name: string): void {
  const el = document.createElement('div');
  el.className = 'tm-ghost';
  el.textContent = name;
  document.body.appendChild(el);
  e.dataTransfer?.setDragImage(el, 14, 14);
  setTimeout(() => el.remove(), 0);
}

/** 오른쪽 본문: 위쪽 탭 줄 + 칸 배치 */
export function TermMain({ snap, id }: { snap: StateSnapshot; id?: string }) {
  const tv = snap.terminals;
  const v = id ? tv?.terminals.find((x) => x.id === id) : undefined;
  const g = v ? tv?.groups.find((x) => x.id === v.groupId) : undefined;
  const [layouts, setLayouts] = useState(loadLayouts);
  const [drag, setDrag] = useState<string | null>(null);
  const [hover, setHover] = useState<{ id: string; side: Side } | null>(null);
  const [mobile, setMobile] = useState(() => matchMedia('(max-width: 760px)').matches);
  const bc = useBox(broadcast);
  const fl = useBox(floats);
  const pp = useBox(poppedTerms);
  const [snipOpen, setSnipOpen] = useState(false);
  const [filesFor, setFilesFor] = useState<string | null>(null);
  const filesReq = useBox(openFilesReq);
  useEffect(() => { if (filesReq && filesReq === id) { setFilesFor(filesReq); openFilesReq.set(null); } }, [filesReq, id]);
  useEffect(() => { const q = matchMedia('(max-width: 760px)'); const h = () => setMobile(q.matches); q.addEventListener('change', h); return () => q.removeEventListener('change', h); }, []);
  useEffect(() => { const f = () => setLayouts(loadLayouts()); addEventListener('storage', f); return () => removeEventListener('storage', f); }, []);

  // 떠 있는 터미널을 목록에서 열면 그 창으로 포커스
  useEffect(() => { if (v && (fl.some((f) => f.id === v.id) || pp.has(v.id))) focusFloat(v.id); }, [v?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const groupTerms = v ? (tv?.terminals ?? []).filter((x) => x.groupId === v.groupId) : [];
  const byId = new Map(groupTerms.map((x) => [x.id, x]));
  const saved = v ? layouts[v.groupId]?.root ?? null : null;
  const root = v ? showIn(prune(saved, new Set(byId.keys())), v.id, v.id) : null;
  // 정리·보여 주기로 바뀐 배치는 저장해 둔다
  useEffect(() => {
    if (!v || !root || JSON.stringify(root) === JSON.stringify(saved)) return;
    setGroupLayout(v.groupId, root);
    setLayouts(loadLayouts());
  }, [v?.groupId, JSON.stringify(root)]); // eslint-disable-line react-hooks/exhaustive-deps
  const commit = (next: LayoutNode | null, focus?: string) => {
    if (!v) return;
    setGroupLayout(v.groupId, next);
    setLayouts(loadLayouts());
    if (focus && focus !== v.id) go(`#terminal/${focus}`);
  };

  const ren = useBox(renaming);
  const close = (x: TerminalView) => {
    if (x.alive && !confirm(t('「{name}」 터미널을 닫을까요? 실행 중인 프로그램도 함께 끝납니다.', { name: x.name }))) return;
    void act(async () => {
      await api(`/api/terminals/${x.id}`, 'DELETE');
      const rest = leaves(removeLeaf(root, x.id));
      commit(removeLeaf(root, x.id));
      await refreshState();
      if (x.id === v?.id) go(rest[0] ? `#terminal/${rest[0]}` : groupTerms.find((y) => y.id !== x.id) ? `#terminal/${groupTerms.find((y) => y.id !== x.id)!.id}` : '#terminal');
    });
  };
  /** 같은 그룹에 새 터미널을 열어 지금 칸의 오른쪽·아래에 붙인다 */
  const addSplit = (side: 'right' | 'bottom') => {
    if (!g || !v) return;
    void act(async () => {
      const nv = await api<TerminalView>('/api/terminals', 'POST', { groupId: g.id });
      await refreshState();
      commit(dropAt(root, v.id, nv.id, side), nv.id);
    });
  };

  // 단축키(설정 › 단축키): 새 터미널·나누기·탭/그룹 이동·닫기·검색·명령 조각
  useEffect(() => {
    if (!v || !g) return;
    const groups = [...(tv?.groups ?? [])];
    const tabs = groupTerms.map((x) => x.id);
    const stepTab = (d: number) => { const i = tabs.indexOf(v.id); const n = tabs[(i + d + tabs.length) % tabs.length]; if (n && n !== v.id) go(`#terminal/${n}`); };
    const stepGroup = (d: number) => {
      const gi = groups.findIndex((x) => x.id === g.id);
      for (let k = 1; k <= groups.length; k++) {
        const ng = groups[(gi + d * k + groups.length * k) % groups.length];
        const first = (tv?.terminals ?? []).find((x) => x.groupId === ng?.id);
        if (first) { go(`#terminal/${first.id}`); return; }
      }
    };
    const offs = [
      onShortcut('term.new', () => void act(async () => { const nv = await api<TerminalView>('/api/terminals', 'POST', { groupId: g.id }); await refreshState(); go(`#terminal/${nv.id}`); })),
      onShortcut('term.splitRight', () => addSplit('right')),
      onShortcut('term.splitDown', () => addSplit('bottom')),
      onShortcut('term.next', () => stepTab(1)),
      onShortcut('term.prev', () => stepTab(-1)),
      onShortcut('term.nextGroup', () => stepGroup(1)),
      onShortcut('term.prevGroup', () => stepGroup(-1)),
      onShortcut('term.close', () => close(v)),
      onShortcut('term.search', () => panes.get(v.id)?.openSearch()),
      onShortcut('term.snippets', () => setSnipOpen((x) => !x)),
    ];
    return () => offs.forEach((f) => f());
  }); // 매번 새로 등록(지금 칸·배치가 바뀌어도 최신으로)

  /* 끌기: 탭이나 칸 머리를 잡아 다른 칸에 놓는다 */
  const startDrag = (e: React.DragEvent, x: TerminalView) => {
    e.dataTransfer.setData(DRAG_TYPE, x.id);
    e.dataTransfer.setData('text/plain', x.name);
    e.dataTransfer.effectAllowed = 'move';
    dragGhost(e.nativeEvent, x.name);
    setTimeout(() => setDrag(x.id), 0); // 바로 바꾸면 끌기가 시작되기 전에 화면이 바뀌어 취소된다
  };
  const endDrag = () => { setDrag(null); setHover(null); };
  const over = (e: React.DragEvent, target: string) => {
    if (!drag) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const side = sideAt(e.clientX - r.left, e.clientY - r.top, r.width, r.height);
    if (hover?.id !== target || hover.side !== side) setHover({ id: target, side });
  };
  const drop = (e: React.DragEvent, target: string) => {
    e.preventDefault();
    const moving = e.dataTransfer.getData(DRAG_TYPE) || drag;
    const side = hover?.id === target ? hover.side : 'center';
    endDrag();
    if (!moving || moving === target) return;
    commit(dropAt(root, target, moving, side), moving);
  };

  // 동시 입력 대상 = 지금 화면에 보이는 칸들 ★훅은 아래 조기 반환보다 먼저(대시보드↔터미널 오갈 때 훅 개수가 달라지면 React #300)
  const shownKey = leaves(root).join(',');
  useEffect(() => { const cur = broadcast.get(); if (cur.targets.join(',') !== shownKey) broadcast.set({ ...cur, targets: shownKey ? shownKey.split(',') : [] }); }, [shownKey]);
  if (!v && !id) return <TermDashboard snap={snap} />;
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

  const shown = new Set(leaves(root));
  const multi = shown.size > 1;
  const sshOn = v.kind === 'ssh' || v.kind === 'tunnel';
  const filesTerm = filesFor ? byId.get(filesFor) : undefined;
  const saveOut = () => { const p = panes.get(v.id); if (p) saveText(v.name, paneText(p.term)); };
  const cell = (pid: string) => {
    const p = byId.get(pid);
    if (!p) return null;
    const hi = hover?.id === pid ? hover.side : null;
    return (
      <section key={pid} className={`tm-cell${pid === v.id && multi ? ' act' : ''}${drag === pid ? ' tm-moving' : ''}${bc.on && multi ? ' bc' : ''}`} onMouseDown={() => { if (pid !== v.id) go(`#terminal/${pid}`); }}>
        {multi && (
          <div className="tm-cell-h" draggable onDragStart={(e) => startDrag(e, p)} onDragEnd={endDrag} title={t('끌어서 다른 칸 옆으로 옮기기')}>
            <span className="tm-grip" aria-hidden="true">⠿</span>
            <span className={`tm-dot${p.alive ? ' live' : ''}`} aria-hidden="true" />
            <KindIcon kind={p.kind} />
            {isRenaming(ren, 'term', pid, 'cell')
              ? <NameEdit value={p.name} onSave={(n) => saveName('term', pid, n)} />
              : <span className="tm-cell-name" onDoubleClick={() => renaming.set({ kind: 'term', id: pid, where: 'cell' })} title={t('두 번 누르면 이름 바꾸기')}>{p.name}</span>}
            <button type="button" className="tm-ib" title={t('이 칸 빼기(터미널은 그대로)')} aria-label={t('이 칸 빼기(터미널은 그대로)')} onMouseDown={(e) => e.stopPropagation()} onClick={() => commit(removeLeaf(root, pid), pid === v.id ? leaves(removeLeaf(root, pid))[0] : undefined)}>×</button>
          </div>
        )}
        {fl.some((f) => f.id === pid) || pp.has(pid) ? (
          <div className="tm-floated">
            <span>⧉ {t('떠 있는 창에서 보는 중')}</span>
            <button type="button" className="btn" onClick={() => focusFloat(pid)}>{t('창으로 가기')}</button>
            <button type="button" className="btn" onClick={() => closeFloat(pid)}>{t('여기로 다시 붙이기')}</button>
          </div>
        ) : <TermPane id={pid} />}
        {drag && drag !== pid && (
          <div className="tm-drop" onDragOver={(e) => over(e, pid)} onDragLeave={() => setHover((h) => (h?.id === pid ? null : h))} onDrop={(e) => drop(e, pid)}>
            {hi && <div className={`tm-drop-hi s-${hi}`}><span>{SIDE_LABEL[hi]}</span></div>}
          </div>
        )}
        {drag === pid && <div className="tm-moving-label">{t('옮기는 중…')}</div>}
      </section>
    );
  };
  const render = (n: LayoutNode): ReactElement | null => (n.t === 'leaf' ? cell(n.id) : (
    <div key={`s-${leaves(n).join('-')}`} className={`tm-split tm-${n.dir}`}>{n.kids.map((k) => render(k))}</div>
  ));

  return (
    <div className={`tm-main${drag ? ' is-drag' : ''}`}>
      <header className="tm-tabs-bar">
        <a href="#terminal" className="tm-back">{t('← 목록')}</a>
        <span className="tm-gtag mono" title={v.cwd}>{g?.name}</span>
        <div className="tm-tabs" role="tablist" aria-label={t('터미널 탭')}>
          {groupTerms.map((x) => (
            <div key={x.id} role="tab" aria-selected={x.id === v.id} className={`tm-tab${x.id === v.id ? ' on' : ''}${shown.has(x.id) ? ' shown' : ''}${drag === x.id ? ' dragging' : ''}`}
              draggable={!isRenaming(ren, 'term', x.id, 'tab')} onDragStart={(e) => startDrag(e, x)} onDragEnd={endDrag} onClick={() => go(`#terminal/${x.id}`)} onDoubleClick={() => renaming.set({ kind: 'term', id: x.id, where: 'tab' })}
              title={!shown.has(x.id) ? t('누르면 지금 칸에 보여 줍니다 · 칸 가장자리로 끌어 놓으면 그쪽에 붙습니다 · 두 번 누르면 이름 바꾸기')
                : multi ? t('화면에 보이는 탭 — 다른 칸 가장자리로 끌어 놓으면 그쪽으로 옮깁니다 · 두 번 누르면 이름 바꾸기')
                : t('화면에 보이는 탭 — 칸이 하나뿐이라 옮길 곳이 없습니다. 화면을 나누려면 다른 탭을 이 칸 가장자리로 끌어 오세요 · 두 번 누르면 이름 바꾸기')}>
              <span className={`tm-dot${x.alive ? ' live' : ''}`} aria-hidden="true" />
              <KindIcon kind={x.kind} />
              {isRenaming(ren, 'term', x.id, 'tab') ? <NameEdit value={x.name} onSave={(n) => saveName('term', x.id, n)} /> : <span className="tm-tab-name">{x.name}</span>}
              <button type="button" className="tm-tab-x" title={t('터미널 닫기')} aria-label={t('터미널 닫기')} onClick={(e) => { e.stopPropagation(); close(x); }}>×</button>
            </div>
          ))}
          {g && <button type="button" className="tm-tab-add" title={t('+ 새 터미널')} aria-label={t('+ 새 터미널')} onClick={() => void openNew(g.id)}>+</button>}
        </div>
        <span className="tm-acts">
          {g && <button type="button" className={`tm-tool${snipOpen ? ' on' : ''}`} title={t('명령 조각 — 자주 쓰는 명령을 눌러서 넣기')} onClick={() => setSnipOpen(!snipOpen)}>⌘ {t('조각')}</button>}
          {multi && !mobile && <button type="button" className={`tm-tool${bc.on ? ' hot' : ''}`} aria-pressed={bc.on} title={t('동시 입력 — 켜면 보이는 칸 모두에 같은 키가 들어갑니다')} onClick={() => broadcast.set({ ...bc, on: !bc.on })}>⇶ {bc.on ? t('동시 입력 켜짐') : t('동시 입력')}</button>}
          {sshOn && <button type="button" className={`tm-tool${filesFor ? ' on' : ''}`} title={t('파일 — 이 서버의 파일을 보고 받고 올리기')} onClick={() => setFilesFor(filesFor ? null : v.id)}>📁 {t('파일')}</button>}
          <button type="button" className="tm-ib" title={t('출력 찾기 (⌘F)')} aria-label={t('출력 찾기 (⌘F)')} onClick={() => panes.get(v.id)?.openSearch()}>🔍</button>
          <button type="button" className="tm-ib" title={t('출력 저장(.txt)')} aria-label={t('출력 저장(.txt)')} onClick={saveOut}>⤓</button>
          {g && !mobile && <button type="button" className="tm-ib" title={t('옆으로 나누기')} aria-label={t('옆으로 나누기')} onClick={() => addSplit('right')}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M12 4v16" /></svg>
          </button>}
          {g && !mobile && <button type="button" className="tm-ib" title={t('아래로 나누기')} aria-label={t('아래로 나누기')} onClick={() => addSplit('bottom')}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M3 12h18" /></svg>
          </button>}
        </span>
      </header>
      {snipOpen && g && <SnippetsPanel snap={snap} groupId={g.id} focusId={v.id} onClose={() => setSnipOpen(false)} />}
      {bc.on && multi && <div className="tm-bc-bar">{t('동시 입력 중 — 보이는 {n}칸 모두에 같은 키가 들어갑니다', { n: shown.size })} <button type="button" className="link-btn" onClick={() => broadcast.set({ ...bc, on: false })}>{t('끄기')}</button></div>}
      {drag && <div className="tm-drag-hint">{shown.has(drag) && shown.size === 1
        ? t('이 탭은 이미 유일한 칸에 보이고 있어 옮길 곳이 없습니다. 화면을 나누려면 다른 탭을 이 칸 가장자리로 끌어 오세요')
        : t('놓을 칸의 왼쪽·오른쪽·위·아래 가장자리에 놓으면 그쪽에 붙고, 가운데에 놓으면 그 칸과 바뀝니다')}</div>}
      <div className="tm-body">
        <div className="tm-panes">{mobile ? cell(v.id) : root && render(root)}</div>
        {filesTerm && (filesTerm.kind === 'ssh' || filesTerm.kind === 'tunnel') && <FilePanel key={filesTerm.id} term={filesTerm} onClose={() => setFilesFor(null)} />}
      </div>
    </div>
  );
}
