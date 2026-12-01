/**
 * 터미널 도구: 열린 칸 목록(동시 입력·명령 조각이 쓴다) · 출력 검색(⌘F) · 출력 저장 · 명령 조각 · SSH 파일 창.
 */
import type { Terminal } from '@xterm/xterm';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { StateSnapshot, TerminalSnippet, TerminalView } from '../../shared/types.ts';
import { locale, t } from './i18n.ts';
import { act, api, box, refreshState, toast, useBox } from './store.ts';

/* ---------- 열린 칸 목록 ---------- */
export interface PaneHandle { send(data: string): void; term: Terminal; openSearch(): void }
export const panes = new Map<string, PaneHandle>();
/** 동시 입력: 켜져 있으면 targets 칸 모두에 같은 입력 */
export const broadcast = box<{ on: boolean; targets: string[] }>({ on: false, targets: [] });

/** 한 칸에 입력(그 칸이 화면에 없으면 서버로) */
export async function sendTo(id: string, data: string): Promise<void> {
  const p = panes.get(id);
  if (p) { p.send(data); return; }
  await api(`/api/terminals/${id}/input`, 'POST', { data });
}
/** 입력 보내기: 동시 입력이 켜져 있고 from 이 대상이면 대상 모두에 */
export function fanOut(from: string, data: string): void {
  const b = broadcast.get();
  const ids = b.on && b.targets.includes(from) ? b.targets : [from];
  for (const id of ids) void sendTo(id, data).catch(() => {});
}

/** 칸의 모든 출력(스크롤 위까지) */
export function paneText(term: Terminal): string {
  const buf = term.buffer.active;
  const out: string[] = [];
  for (let i = 0; i < buf.length; i++) out.push(buf.getLine(i)?.translateToString(true) ?? '');
  while (out.length && !out[out.length - 1]) out.pop();
  return out.join('\n');
}
export function saveText(name: string, text: string): void {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
  a.download = `${name.replace(/[^\w가-힣.-]+/g, '_')}-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '')}.txt`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/* ---------- 출력 검색(⌘F) ---------- */
export function SearchBar({ term, onClose }: { term: Terminal; onClose: () => void }) {
  const [q, setQ] = useState('');
  const [info, setInfo] = useState('');
  const pos = useRef<{ row: number; col: number }>({ row: -1, col: -1 });
  const find = (dir: 1 | -1) => {
    if (!q) return;
    const buf = term.buffer.active;
    const needle = q.toLowerCase();
    const total = buf.length;
    let hits = 0;
    for (let i = 0; i < total; i++) hits += (buf.getLine(i)?.translateToString(true).toLowerCase().split(needle).length ?? 1) - 1;
    if (!hits) { setInfo(t('없음')); term.clearSelection(); return; }
    let { row, col } = pos.current;
    if (row < 0) { row = dir === 1 ? Math.max(0, buf.viewportY) : buf.viewportY + term.rows; col = dir === 1 ? -1 : Infinity; }
    for (let step = 0; step <= total; step++) {
      const line = buf.getLine(row)?.translateToString(true).toLowerCase() ?? '';
      const at = dir === 1 ? line.indexOf(needle, col + 1) : line.lastIndexOf(needle, col === Infinity ? undefined : col - 1);
      if (at >= 0) {
        pos.current = { row, col: at };
        term.select(at, row, q.length);
        term.scrollToLine(Math.max(0, row - Math.floor(term.rows / 2)));
        setInfo(t('{n}곳', { n: hits }));
        return;
      }
      row = (row + dir + total) % total;
      col = dir === 1 ? -1 : Infinity;
    }
  };
  return (
    <div className="tm-search" onMouseDown={(e) => e.stopPropagation()}>
      <input autoFocus value={q} placeholder={t('출력에서 찾기')} aria-label={t('출력에서 찾기')}
        onChange={(e) => { setQ(e.target.value); pos.current = { row: -1, col: -1 }; setInfo(''); }}
        onKeyDown={(e) => { if (e.key === 'Enter') find(e.shiftKey ? -1 : 1); else if (e.key === 'Escape') { term.clearSelection(); onClose(); term.focus(); } }} />
      <span className="tm-search-n">{info}</span>
      <button type="button" className="tm-ib" title={t('이전 (Shift+Enter)')} aria-label={t('이전')} onClick={() => find(-1)}>↑</button>
      <button type="button" className="tm-ib" title={t('다음 (Enter)')} aria-label={t('다음')} onClick={() => find(1)}>↓</button>
      <button type="button" className="tm-ib" title={t('닫기 (Esc)')} aria-label={t('닫기')} onClick={() => { term.clearSelection(); onClose(); term.focus(); }}>×</button>
    </div>
  );
}

/* ---------- 명령 조각 ---------- */
const VAR = /\{([\w가-힣.-]+)\}/g;
function vars(cmd: string): string[] { return [...new Set([...cmd.matchAll(VAR)].map((m) => m[1]!))]; }

export function SnippetsPanel({ snap, groupId, focusId, onClose }: { snap: StateSnapshot; groupId: string; focusId: string; onClose: () => void }) {
  const all = snap.terminals?.snippets ?? [];
  const groupName = snap.terminals?.groups.find((g) => g.id === groupId)?.name ?? '';
  const [q, setQ] = useState('');
  const [edit, setEdit] = useState<Partial<TerminalSnippet> | null>(null);
  const [fill, setFill] = useState<{ s: TerminalSnippet; values: Record<string, string> } | null>(null);
  const bc = useBox(broadcast);
  const list = all.filter((s) => (s.groupId === null || s.groupId === groupId) && (!q || `${s.name} ${s.command}`.toLowerCase().includes(q.toLowerCase())));
  const targets = bc.on && bc.targets.length ? bc.targets : [focusId];

  const send = (s: TerminalSnippet, values: Record<string, string> = {}) => {
    const cmd = s.command.replace(VAR, (_, k: string) => values[k] ?? '');
    for (const id of targets) void sendTo(id, cmd + (s.run ? '\r' : '')).catch((e) => toast(e instanceof Error ? e.message : String(e), 'crit'));
    toast(s.run ? t('「{name}」 실행 — 터미널 {n}개', { name: s.name, n: targets.length }) : t('「{name}」 입력 — Enter 로 실행', { name: s.name }), 'good');
    onClose();
  };
  const use = (s: TerminalSnippet) => { const v = vars(s.command); if (v.length) setFill({ s, values: Object.fromEntries(v.map((k) => [k, ''])) }); else send(s); };
  const saveAll = (items: Partial<TerminalSnippet>[]) => act(async () => { await api('/api/terminal-snippets', 'PUT', { items }); await refreshState(); });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!edit?.command?.trim()) return;
    const items = edit.id ? all.map((s) => (s.id === edit.id ? { ...s, ...edit } : s)) : [...all, { ...edit, run: edit.run ?? true }];
    void saveAll(items).then(() => setEdit(null));
  };

  return (
    <div className="tm-pop" role="dialog" aria-label={t('명령 조각')} onMouseDown={(e) => e.stopPropagation()}>
      <div className="tm-pop-h">
        <b>{t('명령 조각')}</b>
        {bc.on && <span className="tm-pill">{t('동시 입력 {n}칸', { n: targets.length })}</span>}
        <button type="button" className="tm-ib" aria-label={t('닫기')} onClick={onClose}>×</button>
      </div>
      {fill ? (
        <form className="tm-pop-body" onSubmit={(e) => { e.preventDefault(); send(fill.s, fill.values); }}>
          <div className="tm-pop-cmd mono">{fill.s.command}</div>
          {Object.keys(fill.values).map((k, i) => (
            <label key={k} className="tm-pop-f">{k}<input autoFocus={i === 0} value={fill.values[k]} onChange={(e) => setFill({ ...fill, values: { ...fill.values, [k]: e.target.value } })} /></label>
          ))}
          <div className="tm-pop-acts"><button type="submit" className="btn primary">{fill.s.run ? t('실행') : t('입력')}</button><button type="button" className="btn" onClick={() => setFill(null)}>{t('취소')}</button></div>
        </form>
      ) : edit ? (
        <form className="tm-pop-body" onSubmit={submit}>
          <label className="tm-pop-f">{t('이름')}<input value={edit.name ?? ''} onChange={(e) => setEdit({ ...edit, name: e.target.value })} placeholder={t('예: 로그 보기')} /></label>
          <label className="tm-pop-f">{t('명령')}<textarea className="mono" rows={3} autoFocus value={edit.command ?? ''} onChange={(e) => setEdit({ ...edit, command: e.target.value })} placeholder={t('예: tail -f logs/api.log — 바꿀 부분을 중괄호로 감싸면(예: 중괄호 안에 file) 넣을 때 물어봅니다')} /></label>
          <div className="tm-pop-row">
            <label><input type="radio" checked={(edit.groupId ?? null) !== null} onChange={() => setEdit({ ...edit, groupId: groupId })} /> {t('이 그룹({name})', { name: groupName })}</label>
            <label><input type="radio" checked={(edit.groupId ?? null) === null} onChange={() => setEdit({ ...edit, groupId: null })} /> {t('모든 그룹')}</label>
          </div>
          <label className="tm-pop-row"><input type="checkbox" checked={edit.run ?? true} onChange={(e) => setEdit({ ...edit, run: e.target.checked })} /> {t('누르면 바로 실행(끄면 입력만)')}</label>
          <div className="tm-pop-acts"><button type="submit" className="btn primary" disabled={!edit.command?.trim()}>{t('저장')}</button><button type="button" className="btn" onClick={() => setEdit(null)}>{t('취소')}</button></div>
        </form>
      ) : (
        <div className="tm-pop-body">
          <input className="tm-pop-q" placeholder={t('찾기')} value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
          {!list.length && <div className="tm-pop-empty">{all.length ? t('맞는 조각이 없습니다') : t('자주 쓰는 명령을 저장해 두고 눌러서 넣으세요')}</div>}
          <ul className="tm-pop-list">
            {list.map((s) => (
              <li key={s.id}>
                <button type="button" className="tm-snip" onClick={() => use(s)} title={s.run ? t('누르면 실행') : t('누르면 입력만')}>
                  <span className="tm-snip-n">{s.run ? '▶' : '⌨'} {s.name}{s.groupId === null && <span className="tm-snip-g">{t('전체')}</span>}</span>
                  <span className="tm-snip-c mono">{s.command}</span>
                </button>
                <span className="tm-snip-acts">
                  <button type="button" className="tm-ib" aria-label={t('고치기')} onClick={() => setEdit(s)}>✎</button>
                  <button type="button" className="tm-ib" aria-label={t('지우기')} onClick={() => { if (confirm(t('「{name}」 조각을 지울까요?', { name: s.name }))) void saveAll(all.filter((x) => x.id !== s.id)); }}>×</button>
                </span>
              </li>
            ))}
          </ul>
          <div className="tm-pop-acts"><button type="button" className="btn" onClick={() => setEdit({ groupId, run: true })}>{t('+ 조각 추가')}</button></div>
        </div>
      )}
    </div>
  );
}

/* ---------- SSH 파일 창 ---------- */
type Entry = { name: string; dir: boolean; size: number | null; mtime: number | null };
const fmtSize = (n: number | null) => (n == null ? '' : n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1073741824).toFixed(1)} GB`);

export function FilePanel({ term, onClose }: { term: TerminalView; onClose: () => void }) {
  const [path, setPath] = useState('');
  const [cwd, setCwd] = useState('');
  const [items, setItems] = useState<Entry[] | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [over, setOver] = useState(false);
  const load = async (p: string) => {
    setBusy(true); setErr('');
    try {
      const r = await api<{ path: string; entries: Entry[] }>(`/api/terminals/${term.id}/files?path=${encodeURIComponent(p)}`);
      setCwd(r.path); setPath(r.path); setItems(r.entries);
    } catch (e) { setErr(e instanceof Error ? e.message : String(e)); } finally { setBusy(false); }
  };
  useEffect(() => { void load(''); }, [term.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const join = (name: string) => `${cwd.replace(/\/$/, '')}/${name}`;
  const up = () => { const p = cwd.replace(/\/[^/]+\/?$/, '') || '/'; void load(p); };
  const upload = async (files: FileList | File[]) => {
    for (const f of [...files]) {
      if (f.size > 50 * 1024 * 1024) { toast(t('50MB 넘는 파일은 터미널에서 scp 로 올려 주세요: {name}', { name: f.name }), 'crit'); continue; }
      const base64 = await new Promise<string>((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1] ?? ''); r.onerror = () => rej(r.error); r.readAsDataURL(f); });
      const ok = await act(() => api(`/api/terminals/${term.id}/files/upload`, 'POST', { dir: cwd, name: f.name, base64 }), t('올렸습니다: {name}', { name: f.name }));
      if (ok === undefined) break;
    }
    void load(cwd);
  };
  return (
    <aside className={`tm-files${over ? ' over' : ''}`} aria-label={t('파일')}
      onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setOver(true); } }} onDragLeave={() => setOver(false)}
      onDrop={(e) => { if (e.dataTransfer.files.length) { e.preventDefault(); setOver(false); void upload(e.dataTransfer.files); } }}>
      <div className="tm-files-h">
        <b>{t('파일')}</b><span className="tm-files-t mono" title={term.target ?? ''}>{term.target}</span>
        <button type="button" className="tm-ib" aria-label={t('닫기')} onClick={onClose}>×</button>
      </div>
      <form className="tm-files-path" onSubmit={(e) => { e.preventDefault(); void load(path); }}>
        <button type="button" className="tm-ib" title={t('위 폴더')} aria-label={t('위 폴더')} onClick={up} disabled={!cwd || cwd === '/'}>↑</button>
        <input className="mono" value={path} onChange={(e) => setPath(e.target.value)} aria-label={t('경로')} />
        <button type="button" className="tm-ib" title={t('새로고침')} aria-label={t('새로고침')} onClick={() => void load(cwd)}>↻</button>
      </form>
      {err && <div className="tm-files-err">{err}</div>}
      <ul className="tm-files-list">
        {busy && !items && <li className="tm-files-empty">{t('불러오는 중…')}</li>}
        {items?.length === 0 && <li className="tm-files-empty">{t('빈 폴더')}</li>}
        {items?.map((e) => (
          <li key={e.name} className={e.dir ? 'dir' : ''}>
            {e.dir
              ? <button type="button" className="tm-files-name" onClick={() => void load(join(e.name))}>📁 {e.name}</button>
              : <a className="tm-files-name" href={`/api/terminals/${term.id}/files/download?path=${encodeURIComponent(join(e.name))}`} download={e.name} title={t('받기')}>📄 {e.name}</a>}
            <span className="tm-files-meta">{e.dir ? '' : fmtSize(e.size)}{e.mtime ? ` · ${new Date(e.mtime).toLocaleDateString(locale(), { month: 'numeric', day: 'numeric' })}` : ''}</span>
          </li>
        ))}
      </ul>
      <div className="tm-files-foot">
        <label className="btn">{t('올리기')}<input type="file" multiple hidden onChange={(e) => { if (e.target.files) void upload(e.target.files); e.target.value = ''; }} /></label>
        <span className="tm-hint">{t('파일을 여기로 끌어 놓아도 올라갑니다 · 이름을 누르면 받습니다')}</span>
      </div>
      {over && <div className="tm-files-drop">{t('{dir} 에 올리기', { dir: cwd })}</div>}
    </aside>
  );
}
