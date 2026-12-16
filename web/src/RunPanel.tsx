/**
 * 실행 패널 — 스크립트·명령 조각을 단축키(또는 목록)로 실행하면, 지금 보는 화면 위 오른쪽 아래(휴대폰은 아래 시트)에 뜨는 카드.
 * 머리: 상태 점 · 이름 · 실행 중 0:12 / 차례 기다림 / ✓ 0:42 / ✕ 코드 3 · 실시간 출력(ANSI 색, 최근 줄 ↔ 전체, 자동 스크롤·멈춤)
 * 버튼: ■ 멈춤 · ⤢ 크게 · 📋 복사 · 터미널에서 열기 · ↻ 다시 실행 · × 닫기. 성공은 몇 초 뒤 칩으로 접히고(설정), 실패는 펼친 채.
 * 「최근 실행」: 서버에 남은 기록(재시작 뒤에도) — 누르면 출력 다시 보기.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ScriptRunView, StateSnapshot } from '../../shared/types.ts';
import { ansiSpans, lastErrorLine, stripAnsi } from './ansi.ts';
import { copyWithToast } from './copy.ts';
import { t } from './i18n.ts';
import { act, api, box, clock, go, onLive, refreshState, snapshot, toast, useBox } from './store.ts';
import { sendTo } from './termTools.tsx';
import { desktop, popMode } from './desktop.ts';
import { clampSize, fitGeo, ResizeHandles, startMove, type Geo } from './Resizable.tsx';

/* ---------- 설정(이 기기) ---------- */
export interface RunPrefs { collapseSec: number; fromList: boolean; /** 맥 앱 실행 패널 창: 성공 뒤(collapseSec 초 후) 작게 접기 · 탭 닫기 · 그대로 */ popDone?: 'shrink' | 'close' | 'keep'; /** 사용자가 끌어 정한 카드 너비·높이(px) · 없으면 너비는 화면 폭의 48%(640~960), 높이는 내용대로 */ width?: number | null; height?: number | null; /** 패널(쌓인 카드 묶음) 위치: 화면 오른쪽·아래에서의 거리 · 없으면 16·16 */ right?: number | null; bottom?: number | null }
const PREF_KEY = 'hl.runpanel';
export const runPrefs = box<RunPrefs>((() => { try { return { collapseSec: 5, fromList: false, ...(JSON.parse(localStorage.getItem(PREF_KEY) ?? '{}') as Partial<RunPrefs>) }; } catch { return { collapseSec: 5, fromList: false }; } })());
/** 크기 초기화(기본 너비·내용 높이) */
export const resetRunSize = (): void => { setRunPrefs({ width: null, height: null, right: null, bottom: null }); document.querySelectorAll<HTMLElement>('.rp').forEach((el) => { el.style.removeProperty('--rp-w'); el.style.removeProperty('--rp-h'); el.style.removeProperty('right'); el.style.removeProperty('bottom'); el.classList.remove('sized'); }); };

/** 카드 하나의 지오메트리: 위치·너비는 패널(묶음), 높이는 그 카드 */
function cardGeo(card: HTMLElement): Geo {
  const rp = card.closest<HTMLElement>('.rp')!;
  const r = rp.getBoundingClientRect();
  return { right: Math.round(window.innerWidth - r.right), bottom: Math.round(window.innerHeight - r.bottom), w: Math.round(r.width), h: Math.round(card.getBoundingClientRect().height) };
}
function applyGeo(card: HTMLElement, g: Geo, size: boolean): void {
  const rp = card.closest<HTMLElement>('.rp')!;
  rp.style.right = `${g.right}px`; rp.style.bottom = `${g.bottom}px`;
  if (size) { rp.style.setProperty('--rp-w', `${g.w}px`); rp.style.setProperty('--rp-h', `${g.h}px`); rp.classList.add('sized'); }
}
export function setRunPrefs(p: Partial<RunPrefs>): void { const n = { ...runPrefs.get(), ...p }; runPrefs.set(n); try { localStorage.setItem(PREF_KEY, JSON.stringify(n)); } catch { /* 저장 안 됨 */ } }

/* ---------- 열린 카드 ---------- */
interface Card { id: number; name: string; again: (() => void) | null; chip: boolean; big: boolean }
const cards = box<Card[]>([]);
const recentOpen = box(false);
export const openRun = (id: number, name: string, again: (() => void) | null = null): void => {
  // 맥 앱 메인 창: 실행 패널은 독립 OS 창(창 하나에 탭) · 실행 패널 창 안이나 브라우저는 여기(앱 안)
  if (desktop && !popMode) { void desktop.popRun(id, name); return; }
  const big = popMode?.kind === 'runs';
  cards.set((l) => (l.some((c) => c.id === id) ? l.map((c) => (c.id === id ? { ...c, chip: false } : c)) : [...l, { id, name, again, chip: false, big }].slice(-12)));
  activeTab.set(id);
};
/** 실행 패널 창(탭): 지금 보이는 실행 */
export const activeTab = box<number | null>(null);
const patch = (id: number, p: Partial<Card>) => cards.set((l) => l.map((c) => (c.id === id ? { ...c, ...p } : c)));
const close = (id: number) => cards.set((l) => l.filter((c) => c.id !== id));

/** 터미널 탭에서 열기(같은 폴더 · 명령) — 대화형 명령이나 「터미널에서 실행」 설정, 패널의 「터미널에서 열기」 */
export async function openInTerminal(o: { cwd: string; command?: string; name: string; groupId?: string | null }): Promise<void> {
  const groups = snapshot.get()?.terminals?.groups ?? [];
  const g = groups.find((x) => x.id === o.groupId) ?? groups.find((x) => x.cwd === o.cwd) ?? groups[0];
  if (!g) { toast(t('터미널 그룹이 없습니다 · 터미널 화면에서 그룹을 먼저 만드세요'), 'crit'); return; }
  const tv = await act(() => api<{ id: string }>('/api/terminals', 'POST', { groupId: g.id, name: o.name.slice(0, 60) }));
  if (!tv) return;
  await refreshState();
  const q = `'${o.cwd.replace(/'/g, `'\\''`)}'`;
  await sendTo(tv.id, `cd ${q}${o.command ? ` && ${o.command}` : ''}\r`).catch(() => {});
  go(`#terminal/${tv.id}`);
}

type RunAnswer = { run_id: number } | { terminal: { cwd: string; command: string; name: string; groupId: string | null } };
/** 스크립트 실행(패널) */
export async function runScriptPanel(id: string, name: string): Promise<void> {
  const r = await act(() => api<RunAnswer>(`/api/scripts/${id}/run`, 'POST', {}));
  if (!r) return;
  if ('terminal' in r) { toast(t('「{name}」 은 입력을 기다리는 명령이라 터미널에서 엽니다', { name }), 'info'); await openInTerminal(r.terminal); return; }
  openRun(r.run_id, name, () => void runScriptPanel(id, name));
}
/** 명령 조각 실행(패널) */
export async function runSnippetPanel(id: string, name: string, values?: Record<string, string>): Promise<void> {
  const r = await act(() => api<RunAnswer>(`/api/snippets/${id}/run`, 'POST', { values }));
  if (!r) return;
  if ('terminal' in r) { toast(t('「{name}」 은 입력을 기다리는 명령이라 터미널에서 엽니다', { name }), 'info'); await openInTerminal(r.terminal); return; }
  openRun(r.run_id, name, () => void runSnippetPanel(id, name, values));
}

const mmss = (ms: number) => { const s = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const FG = ['#3b3b3b', '#d1453b', '#2f9e44', '#c99400', '#3b6fd6', '#b04fc2', '#1b9aaa', '#c9c9c9', '#7a7a7a', '#ff6b61', '#51cf66', '#fcc419', '#5c8dff', '#e599f7', '#3bc9db', '#ffffff'];

/** ANSI 색을 입힌 출력 */
function AnsiText({ text }: { text: string }) {
  const spans = useMemo(() => ansiSpans(text), [text]);
  return <>{spans.map((s, i) => (s.fg == null && s.bg == null && !s.bold && !s.dim && !s.underline ? s.text : <span key={i} style={{ color: s.fg != null ? FG[s.fg] : undefined, background: s.bg != null ? FG[s.bg] : undefined, fontWeight: s.bold ? 700 : undefined, opacity: s.dim ? 0.7 : undefined, textDecoration: s.underline ? 'underline' : undefined }}>{s.text}</span>))}</>;
}

export function RunCard({ c, onDone }: { c: Card; onDone?: (ok: boolean) => void }) {
  const [run, setRun] = useState<ScriptRunView | null>(null);
  const [out, setOut] = useState('');
  const [full, setFull] = useState(false);
  const [stick, setStick] = useState(true);
  const now = useBox(clock);
  const prefs = useBox(runPrefs);
  const pre = useRef<HTMLPreElement>(null);
  const cardEl = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let alive = true;
    const load = () => api<ScriptRunView>(`/api/script-runs/${c.id}`).then((r) => { if (!alive) return; setRun(r); if (r.finished_at || !out) setOut(r.output ?? ''); }).catch(() => {});
    void load();
    const off = onLive((e) => {
      if (e.type === 'script_out' && e.runId === c.id) setOut((o) => o + e.chunk);
      if (e.type === 'state') void load();
    });
    return () => { alive = false; off(); };
  }, [c.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const done = !!run?.finished_at;
  const ok = done && run!.exit_code === 0;
  const fail = done && !ok;
  // 성공은 몇 초 뒤 칩으로 접힘(0 이면 안 접음)
  useEffect(() => { if (done) onDone?.(ok); }, [done]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (ok && prefs.collapseSec > 0 && !c.big) { const tm = setTimeout(() => patch(c.id, { chip: true }), prefs.collapseSec * 1000); return () => clearTimeout(tm); } return undefined; }, [ok, prefs.collapseSec, c.id, c.big]);
  useEffect(() => { if (stick && pre.current) pre.current.scrollTop = pre.current.scrollHeight; }, [out, stick, full, c.big]);
  const started = run ? Date.parse(run.started_at) : now;
  const took = mmss((done ? Date.parse(run!.finished_at!) : now) - started);
  const name = run?.name ?? c.name;
  const shown = full || c.big ? out : out.split('\n').slice(-8).join('\n');
  const errLine = fail ? lastErrorLine(out) : null;
  // 다시 실행: 연 곳에서 준 것, 없으면(최근 실행·알림으로 연 것) 기록의 항목으로
  const again = c.again ?? (run ? () => (run.script_id.startsWith('snippet:') ? void runSnippetPanel(run.script_id.slice(8), name) : void runScriptPanel(run.script_id, name)) : null);
  const status = !run ? t('시작 중…') : run.waiting ? t('차례 기다림(무거운 명령)') : !done ? t('실행 중 {t}', { t: took }) : ok ? t('성공 · {t}', { t: took }) : run.exit_code === 130 ? t('멈춤 · {t}', { t: took }) : t('실패 · 코드 {code} · {t}', { code: String(run.exit_code), t: took });
  if (c.chip) return <button type="button" className={`rp-chip ${ok ? 'ok' : fail ? 'bad' : 'run'}`} onClick={() => patch(c.id, { chip: false })} title={t('펼치기')}>{ok ? '✓' : fail ? '✕' : '●'} {name} <span className="mono">{took}</span></button>;
  return (
    <div ref={cardEl} className={`rp-card ${ok ? 'ok' : fail ? 'bad' : 'run'}${c.big ? ' big' : ''}`} role="status" aria-live="polite">
      {!c.big && <ResizeHandles geo={() => cardGeo(cardEl.current!)} apply={(g) => applyGeo(cardEl.current!, g, true)} onSave={(g) => setRunPrefs({ width: g.w, height: g.h, right: g.right, bottom: g.bottom })} onReset={resetRunSize} />}
      <div className="rp-h" onPointerDown={(e) => { if (!c.big) startMove(e, () => cardGeo(cardEl.current!), (g) => applyGeo(cardEl.current!, g, false), (g) => setRunPrefs({ right: g.right, bottom: g.bottom })); }}
        onDoubleClick={(e) => { if (!(e.target as HTMLElement).closest('button')) resetRunSize(); }} title={c.big ? undefined : t('끌어서 옮기기 · 두 번 누르면 기본 위치·크기')}>
        <span className={`rp-dot ${ok ? 'ok' : fail ? 'bad' : run?.waiting ? 'wait' : 'run'}`} aria-hidden="true">{ok ? '✓' : fail ? '✕' : ''}</span>
        <b className="rp-name" title={run?.command}>▶ {name}</b>
        <span className="rp-st">{status}</span>
        <span className="rp-btns">
          {!done && <button type="button" title={t('멈춤')} aria-label={t('멈춤')} onClick={() => void act(() => api(`/api/script-runs/${c.id}/stop`, 'POST', {}))}>■</button>}
          <button type="button" title={c.big ? t('작게') : t('크게 보기')} aria-label={t('크게 보기')} onClick={() => patch(c.id, { big: !c.big })}>⤢</button>
          <button type="button" title={t('출력 복사')} aria-label={t('출력 복사')} onClick={() => void copyWithToast(stripAnsi(out))}>📋</button>
          {run && <button type="button" title={t('터미널에서 열기(같은 폴더)')} aria-label={t('터미널에서 열기')} onClick={() => void openInTerminal({ cwd: run.cwd, name })}><span className="mono" style={{ fontSize: 11 }}>&gt;_</span></button>}
          {done && again && <button type="button" title={t('다시 실행')} aria-label={t('다시 실행')} onClick={() => { close(c.id); again(); }}>↻</button>}
          <button type="button" title={t('닫기')} aria-label={t('닫기')} onClick={() => close(c.id)}>×</button>
        </span>
      </div>
      {errLine && <div className="rp-err mono" title={errLine}>{errLine}</div>}
      <pre ref={pre} className={`rp-out mono${full || c.big ? ' full' : ''}`} onScroll={(e) => { const el = e.currentTarget; setStick(el.scrollHeight - el.scrollTop - el.clientHeight < 24); }}>
        {shown ? <AnsiText text={shown} /> : <span className="muted">{run?.waiting ? t('무거운 명령 자리가 나면 시작합니다') : t('출력 기다리는 중…')}</span>}
      </pre>
      <div className="rp-f">
        {!c.big && <button type="button" className="rp-link" onClick={() => setFull((v) => !v)}>{full ? t('최근 줄만') : t('전체 출력')}</button>}
        {!stick && <button type="button" className="rp-link" onClick={() => setStick(true)}>↓ {t('맨 아래로')}</button>}
        <span className="rp-cwd mono muted" title={run?.cwd}>{run?.cwd}</span>
      </div>
    </div>
  );
}

/** 최근 실행 목록 */
function Recent() {
  const [list, setList] = useState<ScriptRunView[] | null>(null);
  const load = () => api<ScriptRunView[]>('/api/script-runs?limit=30').then(setList).catch(() => setList([]));
  useEffect(() => { void load(); const off = onLive((e) => { if (e.type === 'state') void load(); }); return off; }, []);
  return (
    <div className="rp-recent">
      <div className="rp-h"><b>{t('최근 실행')}</b><span className="rp-btns"><button type="button" aria-label={t('닫기')} onClick={() => recentOpen.set(false)}>×</button></span></div>
      {!list ? <div className="muted small">{t('불러오는 중…')}</div> : !list.length ? <div className="muted small">{t('아직 실행 기록이 없습니다')}</div> : (
        <ul>{list.map((r) => {
          const ok = r.finished_at && r.exit_code === 0;
          const took = r.finished_at ? mmss(Date.parse(r.finished_at) - Date.parse(r.started_at)) : '…';
          return <li key={r.id}><button type="button" onClick={() => { openRun(r.id, r.name ?? r.command); recentOpen.set(false); }}>
            <span className={`rp-dot ${!r.finished_at ? 'run' : ok ? 'ok' : 'bad'}`}>{!r.finished_at ? '' : ok ? '✓' : '✕'}</span>
            <span className="rp-rn">{r.name ?? r.command}</span>
            <span className="muted small">{r.kind === 'snippet' ? t('조각') : t('스크립트')} · {new Date(r.started_at).toLocaleString([], { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })} · {took}{r.finished_at && !ok ? ` · ${t('코드 {code}', { code: String(r.exit_code) })}` : ''}</span>
          </button></li>;
        })}</ul>
      )}
    </div>
  );
}

/** 앱에 한 번: 오른쪽 아래(휴대폰은 아래 시트) 카드 쌓기 · 칩 묶음 · 최근 실행 */
export function RunPanel({ snap }: { snap: StateSnapshot }) {
  const list = useBox(cards);
  const rec = useBox(recentOpen);
  // 알림의 #run-<id> 로 들어오면 그 실행을 연다
  useEffect(() => {
    const f = () => { const m = location.hash.match(/^#run-(\d+)$/); if (m) { openRun(Number(m[1]), t('실행')); go('#now'); } };
    f(); addEventListener('hashchange', f); return () => removeEventListener('hashchange', f);
  }, []);
  void snap;
  const prefs0 = useBox(runPrefs);
  // 창이 줄면 저장값을 화면 안으로(보일 때만 맞춤 · 저장값은 그대로)
  const [, setTick] = useState(0);
  useEffect(() => { const f = () => setTick((n) => n + 1); addEventListener('resize', f); return () => removeEventListener('resize', f); }, []);
  const fit = clampSize(prefs0.width ?? null, prefs0.height ?? null);
  const prefs = { ...prefs0, width: fit.w, height: fit.h };
  // 위치는 화면 안으로(창이 줄었을 때)
  const pos = prefs0.right != null || prefs0.bottom != null ? fitGeo({ right: prefs0.right ?? 16, bottom: prefs0.bottom ?? 16, w: Math.min(fit.w ?? Math.max(640, Math.min(960, window.innerWidth * 0.48)), window.innerWidth * 0.9), h: Math.min(fit.h ?? 120, window.innerHeight * 0.85) }, window.innerWidth, window.innerHeight) : null;
  if (!list.length && !rec) return null;
  const chips = list.filter((c) => c.chip);
  const open = list.filter((c) => !c.chip);
  return (
    <div className={`rp${prefs.height ? ' sized' : ''}`} aria-label={t('실행 패널')} style={{ ...(prefs.width ? { '--rp-w': `${prefs.width}px` } : {}), ...(prefs.height ? { '--rp-h': `${prefs.height}px` } : {}), ...(pos ? { right: pos.right, bottom: pos.bottom } : {}) } as React.CSSProperties}>
      {rec && <Recent />}
      {open.map((c) => <RunCard key={c.id} c={c} />)}
      <div className="rp-chips">
        {chips.map((c) => <RunCard key={c.id} c={c} />)}
        <button type="button" className="rp-chip ghost" onClick={() => recentOpen.set(!rec)} title={t('최근 실행')}>🕘 {t('최근')}</button>
        {list.length > 0 && <button type="button" className="rp-chip ghost" onClick={() => cards.set([])} title={t('모두 닫기')}>×</button>}
      </div>
    </div>
  );
}
/** 단축키 등에서 「최근 실행」 열기 */
export const toggleRecent = (): void => recentOpen.set(!recentOpen.get());


/** 실행 패널 창(맥 앱 독립 OS 창) — 실행 여러 개는 창 하나에 탭으로(창이 너무 많아지지 않게) */
export function RunsWindow() {
  const list = useBox(cards);
  const act0 = useBox(activeTab);
  const prefs = useBox(runPrefs);
  const [onTop, setOnTop] = useState(false);
  const [doneOk, setDoneOk] = useState<Set<number>>(new Set());
  const [small, setSmall] = useState(false);
  useEffect(() => {
    if (!desktop) return;
    void desktop.popReady().then((rs) => rs.forEach((r) => openRun(r.id, r.name)));
    void desktop.popState().then((s) => setOnTop(s.onTop));
    return desktop.onRun((r) => { openRun(r.id, r.name); if (small) { setSmall(false); void desktop!.popShrink(false); } });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // 성공 뒤: 작게 접기(모두 성공이면) · 탭 닫기 · 그대로
  useEffect(() => {
    if (!desktop || !list.length || prefs.collapseSec <= 0 || (prefs.popDone ?? 'shrink') === 'keep') return;
    const allOk = list.every((c) => doneOk.has(c.id));
    const tm = setTimeout(() => {
      if ((prefs.popDone ?? 'shrink') === 'close') {
        const left = list.filter((c) => !doneOk.has(c.id));
        cards.set(left);
        if (!left.length) void desktop!.popClose();
      } else if (allOk && !small) { setSmall(true); void desktop!.popShrink(true); }
    }, prefs.collapseSec * 1000);
    return () => clearTimeout(tm);
  }, [doneOk, list.length, prefs.collapseSec, prefs.popDone]); // eslint-disable-line react-hooks/exhaustive-deps
  const cur = list.find((c) => c.id === act0) ?? list[list.length - 1];
  const closeTab = (id: number) => { const left = list.filter((c) => c.id !== id); cards.set(left); if (!left.length) void desktop?.popClose(); };
  return (
    <div className="pop-win pop-runs">
      <div className="pop-h" onDoubleClick={() => { if (small) { setSmall(false); void desktop?.popShrink(false); } }}>
        <div className="pop-tabs">
          {list.map((c) => (
            <span key={c.id} className={`pop-tab${cur?.id === c.id ? ' on' : ''}`}>
              <button type="button" onClick={() => { activeTab.set(c.id); if (small) { setSmall(false); void desktop?.popShrink(false); } }}>{doneOk.has(c.id) ? '✓ ' : ''}{c.name}</button>
              <button type="button" className="pop-tab-x" aria-label={t('닫기')} onClick={() => closeTab(c.id)}>×</button>
            </span>
          ))}
          {!list.length && <span className="muted small">{t('실행 기다리는 중…')}</span>}
        </div>
        <span className="pop-btns">
          <button type="button" className={onTop ? 'on' : ''} title={onTop ? t('모든 앱 위에 항상 표시 끄기') : t('모든 앱 위에 항상 표시')} onClick={() => void desktop?.popTop(!onTop).then(setOnTop)}>📌</button>
          <button type="button" title={t('최근 실행')} onClick={toggleRecent}>🕘</button>
          <button type="button" title={t('창 닫기')} onClick={() => void desktop?.popClose()}>×</button>
        </span>
      </div>
      <div className="pop-body">
        {useBox(recentOpen) && <Recent />}
        {cur && <RunCard key={cur.id} c={{ ...cur, big: true }} onDone={(ok) => setDoneOk((s) => { const n = new Set(s); if (ok) n.add(cur.id); return n; })} />}
      </div>
    </div>
  );
}
