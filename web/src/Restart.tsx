/**
 * 서버 재시작(맥·휴대폰) — 띠(필요·예약됨·재시작 중·결과) · 확인 화면(#restart) · 설정 맨 아래 한 줄.
 * 서버가 내려간 동안에는 상태를 받을 수 없으므로 화면이 /api/health 를 직접 살피며 「다시 연결됨」을 알린다.
 */
import { useEffect, useRef, useState } from 'react';
import type { CheckLevel, RestartBrief, RestartBusy, RestartBy, RestartOpView, RestartView, RestartVersion } from '../../shared/restart.ts';
import type { StateSnapshot } from '../../shared/types.ts';
import { API_VERSION } from '../../shared/apiVersion.ts';
import { needsRestart, serverApi } from './compat.ts';
import { locale, t } from './i18n.ts';
import { act, api, refreshState, route, useBox } from './store.ts';

const SEEN = 'hl-restart-seen';
/** 결과 띠를 보여 줄 시간(성공은 짧게, 되돌림·실패는 닫을 때까지) */
const GOOD_MS = 5 * 60_000;

export const verText = (v: { sha?: string | null; version?: string } | null | undefined): string => (v?.sha ? v.sha.slice(0, 7) : v?.version ? `v${v.version}` : '—');
/** 서버가 보낸 것이 이 모양이 아니면(옛 서버) null */
export function briefOf(snap: Pick<StateSnapshot, 'restart'> | null | undefined): RestartBrief | null {
  const r = snap?.restart as RestartBrief | undefined;
  return r && typeof r === 'object' && typeof r.supported === 'boolean' && !!r.running && !!r.target ? r : null;
}
const when = (iso: string): string => new Date(iso).toLocaleString(locale(), { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const byText = (b: RestartBy): string => (b.from === 'auto' ? t('새 버전 자동 적용') : `${b.from === 'remote' ? t('원격') : t('맥')}${b.device ? ` · ${b.device}` : ''}`);
const KIND: Record<RestartBusy['kind'], () => string> = {
  team: () => t('팀'), lead: () => t('총괄'), background: () => t('뒤에서 도는 작업'), script: () => t('실행 패널'), terminal: () => t('터미널'), login: () => t('로그인 창'), browser: () => t('브라우저 창'),
};
const busyLine = (xs: RestartBusy[]): string => xs.slice(0, 3).map((b) => `${KIND[b.kind]?.() ?? b.kind} 「${b.name}」`).join(' · ') + (xs.length > 3 ? ` ${t('외 {n}개', { n: xs.length - 3 })}` : '');

function resultLine(o: RestartOpView): { tone: 'good' | 'warn' | 'crit'; text: string } {
  if (o.phase === 'done') return { tone: 'good', text: t('다시 연결됨 · 지금 {v}', { v: verText(o.result ?? o.to) }) };
  if (o.phase === 'rolled-back') return { tone: 'crit', text: t('새 서버가 뜨지 않아 직전 판 {v} 로 되돌렸습니다', { v: verText(o.result ?? o.from) }) };
  if (o.phase === 'failed') return { tone: 'crit', text: t('재시작과 되돌리기를 확인하지 못했습니다. 맥에서 서버를 확인하세요.') };
  return { tone: 'warn', text: t('재시작 결과를 확인하지 못했습니다. 서버는 돌고 있습니다.') };
}

/** 재시작하는 동안 서버를 살핀다: 내려감 → 다시 뜸(커밋) */
function useWatch(op: RestartOpView | null): { down: boolean; up: string | null } {
  const [s, set] = useState<{ down: boolean; up: string | null }>({ down: false, up: null });
  const boot = useRef<string | null>(null);
  const id = op?.id ?? null;
  useEffect(() => {
    boot.current = null;
    set({ down: false, up: null });
    if (!id) return;
    let off = false;
    const look = async () => {
      try {
        const r = await fetch('/api/health', { cache: 'no-store', signal: AbortSignal.timeout(4000) });
        const h = (await r.json()) as { ok?: boolean; boot?: string; sha?: string | null; version?: string; ready?: boolean };
        if (off || !h.ok || !h.boot) return;
        boot.current ??= h.boot;
        const next = { down: false, up: h.boot !== boot.current || h.ready === false ? verText(h) : null };
        set((p) => { if (p.down || p.up !== next.up) void refreshState().catch(() => {}); return p.up && !next.up ? { ...next, up: p.up } : next; });
      } catch { if (!off) set((p) => ({ ...p, down: true })); }
    };
    void look();
    const tm = setInterval(() => void look(), 1500);
    return () => { off = true; clearInterval(tm); };
  }, [id]);
  return s;
}

const cancel = () => act(async () => { await api('/api/restart', 'DELETE'); await refreshState(); }, t('재시작 예약을 취소했습니다'));
const hold = (on: boolean) => act(async () => { await api('/api/restart/hold', 'POST', { on }); await refreshState(); });

/** 맨 위 띠 */
export function RestartBar({ snap }: { snap: StateSnapshot | null }) {
  const r = briefOf(snap);
  const w = useWatch(r?.op ?? null);
  const here = useBox(route).name === 'restart';
  const [seen, setSeen] = useState(() => { try { return localStorage.getItem(SEEN); } catch { return null; } });
  if (!snap) return null;
  if (r?.op) {
    const back = r.op.phase === 'rolling-back';
    const text = w.down ? (back ? t('직전 판으로 되돌리는 중…') : t('재시작 중… 서버가 다시 뜨기를 기다립니다'))
      : back ? t('새 서버가 뜨지 않아 직전 판으로 되돌리는 중…') : w.up || r.op.phase === 'confirmed' ? t('다시 연결됨 · {v} · 잠시 지켜보는 중', { v: w.up ?? verText(r.op.result ?? r.op.to) }) : t('재시작 중…');
    return <div className={`restart-bar rs-run${back ? ' crit' : ''}`} role="status" aria-live="polite"><span className="upd-spin" aria-hidden="true" /> <b>{text}</b><span className="muted">{verText(r.op.from)} → {verText(r.op.to)}</span></div>;
  }
  const last = r?.last;
  const at = last?.finishedAt ? Date.parse(last.finishedAt) : 0;
  if (last && seen !== last.id && Date.now() - at < (last.phase === 'done' ? GOOD_MS : 7 * 86_400_000)) {
    const x = resultLine(last);
    const close = () => { try { localStorage.setItem(SEEN, last.id); } catch { /* 저장 안 됨 */ } setSeen(last.id); };
    return <div className={`restart-bar rs-${x.tone}`} role="status"><b>{x.tone === 'good' ? '✓' : '⚠'} {x.text}</b>{x.tone !== 'good' && !here && <a href="#restart">{t('자세히')}</a>}<button type="button" className="link-btn" onClick={close}>{t('닫기')}</button></div>;
  }
  if (r?.plan) {
    const n = r.plan.busy.length;
    return (
      <div className="restart-bar" role="status">
        <b>↻ {t('재시작 예약됨')}</b>
        <span>{r.plan.checking ? t('점검하는 중…') : n ? t('기다리는 중: {what}', { what: busyLine(r.plan.busy) }) : t('쉬는 틈을 확인하는 중…')}{r.plan.hold ? ` · ${t('새 턴 멈춤')}` : ''}</span>
        <span className="rs-acts">{!here && <a className="btn sm" href="#restart">{t('자세히')}</a>}<button type="button" className="btn sm" onClick={() => void cancel()}>{t('예약 취소')}</button></span>
      </div>
    );
  }
  const old = needsRestart(snap);
  if (!old && !r?.stale) return null;
  return (
    <div className="restart-bar" role="status" title={t('화면 데이터 버전 {web} · 서버 {server}', { web: API_VERSION, server: serverApi(snap) })}>
      <b>↻ {t('서버 재시작 필요')}</b>
      <span>{old ? t('화면이 서버보다 새 버전입니다 — 새 화면 기능이 일부 안 보일 수 있습니다. 서버를 다시 시작하면 맞춰집니다.') : t('받아 둔 새 코드가 있습니다: {a} → {b}', { a: diffText(r!.running, r!.target), b: diffText(r!.target, r!.running) })}</span>
      {r && !here && <span className="rs-acts"><a className="btn sm" href="#restart">{t('재시작…')}</a></span>}
    </div>
  );
}
const diffText = (v: RestartVersion, other: RestartVersion): string => (v.version !== other.version ? `v${v.version}${v.sha ? ` (${v.sha.slice(0, 7)})` : ''}` : verText(v));

/** 설정 맨 아래 한 줄 */
export function RestartRow({ snap }: { snap: StateSnapshot }) {
  const r = briefOf(snap);
  if (!r) return null;
  return <div className="note-sample upd-row"><span>{t('서버 커밋')} <code>{verText(r.running)}</code></span>{r.onFallback && <b className="crit-t"> · {t('되돌린 직전 판')}</b>}{r.stale && <span className="upd-new"> · {t('받아 둔 새 코드 {v}', { v: verText(r.target) })}</span>} · <a href="#restart">{t('서버 재시작…')}</a></div>;
}

const MARK: Record<CheckLevel, string> = { ok: '✓', warn: '!', bad: '✕' };

/** 확인 화면 */
export function RestartPage({ snap }: { snap: StateSnapshot }) {
  const b = briefOf(snap);
  const [v, setV] = useState<RestartView | null>(null);
  const [sure, setSure] = useState(false);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const live = !!b?.op;
  const load = () => api<RestartView>('/api/restart').then((x) => { setV(x); setErr(null); }).catch((e: unknown) => setErr(e instanceof Error ? e.message : String(e)));
  // 열면 바로 점검한다(재시작은 하지 않는다)
  useEffect(() => {
    if (!b?.supported || live || b.plan) { void load(); return; }
    api<RestartView>('/api/restart/check', 'POST').then(setV).catch(() => void load());
  }, [b?.supported, live, b?.target.sha, b?.target.version]);
  useEffect(() => { const tm = setInterval(() => void load(), v?.check?.state === 'running' ? 1000 : 4000); return () => clearInterval(tm); }, [v?.check?.state]);
  // 두 번 누르기 실수를 막는다: 확인 단추는 잠시 뒤에 눌린다
  useEffect(() => { setReady(false); if (!sure) return; const tm = setTimeout(() => setReady(true), 700); return () => clearTimeout(tm); }, [sure]);

  if (!b) return <section className="super-page"><h2>↻ {t('서버 재시작')}</h2><p>{t('지금 서버는 여기서 재시작할 수 없는 옛 판입니다. 맥에서 한 번 재시작하면 다음부터 휴대폰에서도 할 수 있습니다.')}</p></section>;
  const c = v?.check ?? null;
  const send = async (body: Record<string, unknown>, ok: string) => { setBusy(true); await act(async () => { await api('/api/restart', 'POST', body); await refreshState(); await load(); }, ok); setBusy(false); setSure(false); };
  const cuts = v?.busy ?? [];
  const waits = cuts.filter((x) => x.wait);
  const can = b.supported && !live && c?.state === 'ok' && !busy;
  return (
    <section className="super-page rs-page">
      <h2>↻ {t('서버 재시작')}</h2>
      {!b.supported && <p className="super-limit">{b.why}</p>}
      {err && !live && <p className="muted small">{err}</p>}
      <div className="rs-ver"><div><small>{t('지금 서버')}</small><b>{verText(b.running)}</b><small>v{b.running.version}{b.onFallback ? ` · ${t('되돌린 직전 판')}` : ''}</small></div><span aria-hidden="true">→</span><div><small>{t('재시작 뒤')}</small><b>{verText(b.target)}</b><small>v{b.target.version}</small></div></div>

      <h3>{t('들어가는 변경')}</h3>
      {!b.stale ? <p className="muted">{t('없음 — 같은 코드로 다시 시작합니다')}</p>
        : c?.changes.commits.length ? <ul className="rs-list">{c.changes.commits.map((x) => <li key={x.sha}>{x.title}</li>)}{c.changes.more > 0 && <li className="muted">{t('외 {n}개', { n: c.changes.more })}</li>}</ul>
          : c?.changes.notes ? <pre className="rs-notes">{c.changes.notes}</pre> : <p className="muted">{c?.state === 'running' ? t('읽는 중…') : t('변경 목록이 없습니다')}</p>}
      {!!c?.db.length && <p className="super-limit">{t('DB 구조가 바뀝니다({n}건): {names}. 바꾸기 직전에 자동으로 백업합니다.', { n: c.db.length, names: c.db.join(', ') })}</p>}

      <h3>{t('재시작 전 점검')}</h3>
      <ul className="rs-checks">
        {c?.items.map((i) => <li key={i.key} className={i.level}><i aria-hidden="true">{MARK[i.level]}</i><div><b>{i.title}</b> <span>{i.text}</span></div></li>)}
        {c?.state === 'running' && <li><i className="upd-spin" aria-hidden="true" /><div>{c.step ?? t('점검하는 중…')}</div></li>}
      </ul>
      {c?.state === 'bad' && <p className="crit-t"><b>{t('점검에 걸려 재시작하지 않습니다.')}</b></p>}
      {b.supported && !live && c && c.state !== 'running' && <button type="button" className="link-btn rs-again" onClick={() => void act(async () => setV(await api<RestartView>('/api/restart/check', 'POST')))}>{t('다시 점검')}</button>}

      <h3>{t('지금 재시작하면 끊기는 것')}</h3>
      {cuts.length ? <ul className="rs-cuts">{cuts.map((x, i) => <li key={i}><b>{KIND[x.kind]?.() ?? x.kind} · {x.name}</b><small>{x.note}</small></li>)}</ul> : <p className="muted">{t('없음')}</p>}

      {b.plan ? (
        <div className="super-sure" style={{ borderColor: 'var(--warn)' }}>
          <b>{t('쉬는 틈에 재시작하도록 예약돼 있습니다')}</b>
          <p className="small muted">{byText(b.plan.by)} · {when(b.plan.at)}</p>
          <p>{b.plan.busy.length ? t('기다리는 중: {what}', { what: busyLine(b.plan.busy) }) : t('쉬는 틈을 확인하는 중…')}</p>
          {b.plan.hold
            ? <><p>{t('새 턴을 멈추고 지금 턴이 끝나기를 기다립니다. {t} 까지 끝나지 않으면 다시 움직입니다.', { t: b.plan.holdUntil ? when(b.plan.holdUntil) : '' })}</p><button type="button" className="btn super-go" onClick={() => void hold(false)}>{t('새 턴 다시 시작')}</button></>
            : b.plan.busy.length > 0 && <><button type="button" className="btn super-go" onClick={() => void hold(true)}>{t('새 턴을 멈추고 기다리기')}</button><p className="small muted">{t('계속 틈이 안 날 때: 지금 턴은 끝까지 가고, 새 지시는 받아 두었다가 재시작 뒤에 처리합니다.')}</p></>}
          <button type="button" className="btn super-go" onClick={() => void cancel()}>{t('예약 취소')}</button>
        </div>
      ) : !live && !sure && (
        <button type="button" className="btn primary super-go" disabled={!can} onClick={() => void send({ mode: 'idle' }, t('쉬는 틈에 재시작하도록 예약했습니다'))}>{waits.length ? t('쉬는 틈에 재시작') : t('쉬는 틈에 재시작 · 지금 비어 있음')}</button>
      )}
      {!live && (!sure ? <button type="button" className="btn super-go" disabled={!can} onClick={() => setSure(true)}>{t('지금 재시작')}…</button> : (
        <div className="super-sure" role="alertdialog" aria-label={t('한 번 더 확인')}>
          <b>{t('지금 재시작할까요?')}</b>
          <p>{cuts.length ? t('위의 {n}개가 끊깁니다.', { n: cuts.length }) : t('끊기는 일이 없습니다.')} {t('보통 10~30초 동안 접속이 끊깁니다. 새 서버가 안 뜨면 직전 판으로 저절로 돌아옵니다.')}</p>
          <button className="btn super-go" type="button" onClick={() => setSure(false)}>{t('취소')}</button>
          <button className="btn danger super-go" type="button" disabled={!ready || !can} onClick={() => void send({ mode: 'now', confirm: true }, t('재시작을 시작했습니다'))}>{t('네, 지금 재시작합니다')}</button>
        </div>
      ))}

      {!!v?.history.length && <><h3>{t('지난 재시작')}</h3><ul className="rs-cuts">{v.history.map((o) => { const x = resultLine(o); return <li key={o.id} className={x.tone}><b>{when(o.at)} · {verText(o.from)} → {verText(o.to)}</b><small>{byText(o.by)} · {o.phase === 'done' ? t('성공') : x.text}{o.result?.dbFrom ? ` · ${t('DB 도 백업으로 되돌림')}` : ''}</small>{o.result?.error && o.phase !== 'done' && <code>{o.result.error}</code>}</li>; })}</ul></>}
    </section>
  );
}
