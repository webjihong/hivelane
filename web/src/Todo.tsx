/**
 * 할 일 — 한 목록: 내가 볼 것 → 하는 중 → 보낼 것 → 새 소식 → 끝남. 예전 「지금 볼 것」이 보이던 것(질문·승인·제안·실패·새 답변·일하는 팀·열린 PR·업데이트)을 모두 품는다.
 * 누르면 제자리에서 펼쳐져 원문·처리·팀 단계·기록이 보인다. #now/12 로 들어오면 그 항목을 펼친다.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { StateSnapshot, TeamView, TodoDetail, TodoList, TodoView } from '../../shared/types.ts';
import { onWait, waitText } from './chan.ts';
import { t } from './i18n.ts';
import { ago, NeedCards, NewsRows, useNow, WorkRow } from './Now.tsx';
import { PrRow } from './Prs.tsx';
import { quoteDomId } from './quotes.ts';
import { act, api, go, refreshState, toast } from './store.ts';
import { normTodos, nowText, STATE_LABEL, useTodos } from './todos.tsx';
import { UpdateBanner } from './Update.tsx';

const AT_TEAM = ['doing', 'sent', 'check'];
const post = (id: number, what: string, body: unknown = {}, ok?: string) => act(async () => { const r = await api<{ to?: string }>(`/api/todos/${id}/${what}`, 'POST', body); await refreshState(); return r; }, ok);
const WHO: Record<string, string> = { 사용자: t('나'), 총괄: t('총괄'), 엔진: t('자동@할 일 기록'), 팀: t('팀') };
const WHAT: Record<string, string> = {
  만듦: t('만듦@할 일'), '자동 기록': t('자동 기록'), '팀에 보냄': t('팀에 보냄'), '추가 지시': t('추가 지시'), 고침: t('고침@할 일'), '내용 고침': t('내용 고침'), '순서 바꿈': t('순서 바꿈'), '지금 보내라고 함': t('지금 보내라고 함'), '바꾸라고 함': t('바꾸라고 함'), 답함: t('답함'),
  확인함: t('확인함'), 합침: t('합침'), '팀 제안 거절': t('팀 제안 거절'), '실패 보고': t('실패 보고'), '팀 완료 보고': t('팀 완료 보고'), '보낼 것으로 되돌림': t('보낼 것으로 되돌림'), '장부에서 옮김': t('장부에서 옮김'), '다른 조직에 전달': t('다른 조직에 전달'), '회신 받음': t('회신 받음'), '실패 회신': t('실패 회신'),
  '자동으로 보내지 않음': t('자동으로 보내지 않음'), '자동으로 보냄': t('자동으로 보냄'), '팀이 받음': t('팀이 받음'), '계획에 안 넣음': t('팀이 계획에 안 넣음'), '지난 결과': t('지난 결과'), '개발 반영': t('개발 반영'), '운영 반영': t('운영 반영'),
  '보낼 것': STATE_LABEL.ready, 보냄: STATE_LABEL.sent, '하는 중': STATE_LABEL.doing, '확인 중': STATE_LABEL.check, '답 필요': STATE_LABEL.ask, 끝남: STATE_LABEL.done, 취소: STATE_LABEL.cancelled,
};

/** 총괄 대화의 그 메시지로 */
function toChat(id: number): void {
  go('#po');
  let n = 0;
  const look = () => {
    const el = document.getElementById(quoteDomId(`#c${id}`));
    if (el) { el.scrollIntoView({ block: 'center' }); el.classList.add('q-flash'); setTimeout(() => el.classList.remove('q-flash'), 1600); } else if (++n < 20) setTimeout(look, 100); else toast(t('오래된 메시지라 지금 보이는 대화에는 없습니다'));
  };
  setTimeout(look, 60);
}

type Look = 'sent' | 'doing' | 'check' | 'ship' | 'done' | 'cancelled';
const LOOK: Record<Look, { cls: string; ch?: string; name: string; what: string }> = {
  sent: { cls: 'next', name: STATE_LABEL.sent, what: t('팀에 보냈고, 팀이 아직 시작하지 않음') },
  doing: { cls: 'run', name: STATE_LABEL.doing, what: t('만드는 중. 찬 만큼 진행됨') },
  check: { cls: 'check', ch: '⋯', name: STATE_LABEL.check, what: t('팀이 끝냈다고 했고, 확인할 것이 남음') },
  ship: { cls: 'ship', ch: '↑', name: t('운영 배포 대기'), what: t('개발 확인까지 끝나고 운영 배포만 남음') },
  done: { cls: 'done', ch: '✓', name: STATE_LABEL.done, what: t('모두 끝남@할 일') },
  cancelled: { cls: 'off', ch: '✕', name: STATE_LABEL.cancelled, what: t('하지 않기로 함') },
};
const Dot = ({ k, pct }: { k: Look; pct?: number }) => <span className={`tq-ck ${LOOK[k].cls}`} style={pct === undefined ? undefined : { ['--p' as string]: `${pct}%` }} aria-hidden="true">{LOOK[k].ch}</span>;
function Check({ x, pct }: { x: TodoView; pct: number }) {
  const k: Look = x.state === 'check' ? (x.prod_left ? 'ship' : 'check') : x.state === 'ready' || x.state === 'ask' ? 'sent' : x.state;
  return <span role="img" aria-label={LOOK[k].name} title={`${LOOK[k].name} — ${LOOK[k].what}`}><Dot k={k} pct={k === 'doing' ? pct : undefined} /></span>;
}
/** 표시가 무엇을 뜻하는지(누르면 펼침 — 휴대폰에서도 보이게) */
export function Legend() {
  return (
    <dl id="tq-legend" className="tq-legend">
      {(Object.keys(LOOK) as Look[]).map((k) => <div key={k}><dt><Dot k={k} pct={k === 'doing' ? 40 : undefined} /><b>{LOOK[k].name}</b></dt><dd>{LOOK[k].what}</dd></div>)}
      <div><dt><span className="tq-tag dev">{t('개발@할 일')}</span></dt><dd>{t('PR 이 병합됐거나 개발 서버에 올라감')}</dd></div>
      <div><dt><span className="tq-tag prod">{t('운영')}</span></dt><dd>{t('운영에 올라감')}</dd></div>
    </dl>
  );
}
const Marks = ({ x }: { x: TodoView }) => <>{x.urgent && <span className="tq-tag urgent">{t('급함')}</span>}{x.kind === 'defect' && <span className="tq-tag self">{t('결함')}</span>}{x.prod_at ? <span className="tq-tag prod">{t('운영')}</span> : x.dev_at ? <span className="tq-tag dev">{t('개발@할 일')}</span> : null}</>;

/** 그 팀이 멈춘 이유(기다림·멈춤·대기열)와 하는 일 */
function teamNow(tm: TeamView | undefined): { held: string | null; busy: string | null } | null {
  if (!tm) return null;
  return { held: onWait(tm) ? t('다른 팀 기다림: {what}', { what: waitText(tm) }) : tm.state === 'paused' ? tm.paused_reason ?? t('멈춤') : tm.state === 'queued' ? t('대기열') : null, busy: tm.busy_note ?? null };
}

/** 적어서 보내는 칸(바꾸기·답하기·제목 고치기) */
function Write({ label, init = '', send, close }: { label: string; init?: string; send: (v: string) => Promise<unknown>; close: () => void }) {
  const [v, setV] = useState(init);
  const [busy, setBusy] = useState(false);
  const go1 = async () => { if (!v.trim() || busy) return; setBusy(true); const r = await send(v.trim()); setBusy(false); if (r !== undefined) close(); };
  return (
    <div className="tq-write">
      <textarea autoFocus rows={2} value={v} placeholder={label} aria-label={label} onChange={(e) => setV(e.target.value)} onKeyDown={(e) => { if (e.key === 'Escape') close(); if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void go1(); }} />
      <div className="tq-acts"><button type="button" className="btn primary" disabled={busy || !v.trim()} onClick={() => void go1()}>{t('보내기')}</button><button type="button" className="btn" onClick={close}>{t('닫기')}</button></div>
    </div>
  );
}

function Opened({ x, tm, now, move }: { x: TodoView; tm: TeamView | undefined; now: number; move?: (d: 'top' | 'up' | 'down') => void }) {
  const [d, setD] = useState<TodoDetail | null>(null);
  const [mode, setMode] = useState<'change' | 'title' | 'cancel' | null>(null);
  useEffect(() => { let on = true; void api<TodoDetail>(`/api/todos/${x.id}`).then((v) => { if (on) setD(v); }).catch(() => {}); return () => { on = false; }; }, [x.id, x.updated_at]);
  const closed = x.state === 'done' || x.state === 'cancelled';
  const hm = (iso: string) => new Date(iso).toLocaleString([], { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  return (
    <div className="tq-open">
      {x.gone && <div className="muted">{t('지시 원문을 완전 삭제해 내용도 지웠습니다.')}</div>}
      {d?.sources.map((s) => (
        <div key={`${s.src}${s.id}`} className="tq-quote">{s.body} {s.src === 'chat' ? <button type="button" className="tq-link" onClick={() => toChat(s.id)}>{t('대화에서 보기 ›')}</button> : <a className="tq-link" href={`#team-${s.team_id}`}>{t('팀 채널에서 보기 ›')}</a>}</div>
      ))}
      <dl>
        {x.how && <><dt>{t('처리')}</dt><dd>{x.how}</dd></>}
        {x.why && <><dt>{t('이유')}</dt><dd>{x.why}</dd></>}
        {x.result && <><dt>{t('결과')}</dt><dd>{x.result}</dd></>}
        {!!d?.steps.length && <><dt>{t('팀 단계')}</dt><dd className="tq-steps">{d.steps.map((s, i) => <span key={i} className={s.done ? 'd' : s.now ? 'n' : ''}>{s.done ? '✓ ' : ''}{s.text}{s.now ? ` (${t('지금')})` : ''}</span>)}</dd></>}
        {x.prs.length > 0 && <><dt>PR</dt><dd>{x.prs.map((p) => <a key={p.url} className="tq-link" href={p.url} target="_blank" rel="noreferrer">{p.label}{p.state === 'MERGED' ? ` · ${t('병합됨')}` : p.state === 'OPEN' ? ` · ${t('열림')}` : ''} </a>)}</dd></>}
        {!!d?.log.length && <><dt>{t('기록')}</dt><dd className="muted tq-log">{d.log.map((l, i) => <span key={i}>{hm(l.at)} {WHO[l.by] ?? l.by} · {WHAT[l.what] ?? l.what}{l.note && l.note !== l.what && !WHAT[l.note] ? ` · ${l.note}` : ''}</span>)}</dd></>}
      </dl>
      {tm && !closed && <div className="nw-rows"><WorkRow tm={tm} now={now} /></div>}
      {mode === 'change' && <Write label={t('어떻게 바꿀지 적어 주세요. 총괄에게 새 지시로 갑니다')} close={() => setMode(null)} send={(text) => post(x.id, 'change', { text }, t('총괄에게 보냈습니다'))} />}
      {mode === 'title' && <Write label={t('제목')} init={x.title} close={() => setMode(null)} send={(title) => post(x.id, 'edit', { title }, t('고쳤습니다'))} />}
      {mode === 'cancel' && <div className="tq-write"><span>{x.sent_at && AT_TEAM.includes(x.state) ? t('취소할까요? 하던 팀을 멈추라고 총괄에게 알립니다.') : t('취소할까요? 기록은 남습니다.')}</span><div className="tq-acts"><button type="button" className="btn danger" onClick={() => void post(x.id, 'cancel', {}, t('취소했습니다'))}>{t('네, 취소')}</button><button type="button" className="btn" onClick={() => setMode(null)}>{t('닫기')}</button></div></div>}
      {!mode && (
        <div className="tq-acts wrap">
          {x.team_id && <a className="btn" href={`#team-${x.team_id}`}>{t('팀 채널 열기')}</a>}
          {!x.gone && <button type="button" className="btn" onClick={() => setMode('change')}>{closed ? t('이어서 지시') : t('내용 바꾸기')}</button>}
          {!x.gone && <button type="button" className="btn" onClick={() => setMode('title')}>{t('제목 고치기')}</button>}
          {move && <><button type="button" className="btn" onClick={() => move('top')}>{t('맨 위로')}</button><button type="button" className="btn" aria-label={t('위로')} onClick={() => move('up')}>↑</button><button type="button" className="btn" aria-label={t('아래로')} onClick={() => move('down')}>↓</button></>}
          {x.state === 'ready' && <button type="button" className="btn" onClick={() => void post(x.id, 'edit', { hold: !x.hold })}>{x.hold ? t('자동으로 보내기') : t('자동으로 보내지 않기')}</button>}
          {!closed && <button type="button" className="btn" onClick={() => void post(x.id, 'edit', { state: 'done' }, t('끝남으로 바꿨습니다'))}>{t('끝남으로')}</button>}
          {closed && <button type="button" className="btn" onClick={() => void post(x.id, 'edit', { state: 'ready' }, t('보낼 것으로 되돌렸습니다'))}>{t('다시 할 일로')}</button>}
          {!closed && <button type="button" className="btn" onClick={() => setMode('cancel')}>{t('취소')}</button>}
        </div>
      )}
    </div>
  );
}

/** 앞 n개만 보이고 「n개 더 보기」 */
function Short<T>({ xs, n, row }: { xs: T[]; n: number; row: (x: T, i: number) => ReactNode }) {
  const [all, setAll] = useState(false);
  const cut = !all && xs.length > n + 1;
  return <>{(cut ? xs.slice(0, n) : xs).map(row)}{cut && <button type="button" className="tq-more" onClick={() => setAll(true)}>{t('{n}개 더 보기', { n: xs.length - n })}</button>}</>;
}
function Fold({ head, right, open0 = false, children }: { head: ReactNode; right?: ReactNode; open0?: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(open0);
  useEffect(() => { if (open0) setOpen(true); }, [open0]);
  return <><button type="button" className="tq-fold" aria-expanded={open} onClick={() => setOpen(!open)}>{head}<span className="muted">{right}{open ? ' ▾' : ' ›'}</span></button>{open && children}</>;
}

export function Todo(p: { snap: StateSnapshot; focus: number[] }) { return <TodoBody {...p} list={useTodos(p.snap)} />; }
export function TodoBody({ snap, focus, list }: { snap: StateSnapshot; focus: number[]; list: TodoList | null }) {
  const d = useNow(snap);
  const { now } = d;
  const [open, setOpen] = useState<Set<number>>(new Set(focus));
  const [q, setQ] = useState('');
  const [found, setFound] = useState<{ q: string; list: TodoList } | null>(null);
  const [who, setWho] = useState<'all' | 'order' | 'self'>('all');
  const [team, setTeam] = useState('');
  const [write, setWrite] = useState<number | null>(null);
  const [drag, setDrag] = useState<number | null>(null);
  const [help, setHelp] = useState(false);
  const [far, setFar] = useState<TodoView[]>([]);
  const went = useRef('');
  const fkey = focus.join(',');
  const counts = Object.values(snap.todosByOrg ?? {})[0];
  const rev = counts?.rev;
  const auto = counts?.auto;

  // 링크로 들어온 항목: 펼치고 그 자리로. 오래전에 끝나 목록에 없으면 따로 받아 맨 위에
  useEffect(() => {
    if (!list || !fkey || went.current === fkey) return;
    went.current = fkey;
    setOpen((s) => new Set([...s, ...focus]));
    const miss = focus.filter((id) => !list.items.some((x) => x.id === id));
    if (miss.length) void Promise.all(miss.map((id) => api<TodoDetail>(`/api/todos/${id}`).then((r) => r.item).catch(() => null))).then((xs) => { const ok = xs.filter((x): x is TodoView => !!x); setFar(ok); if (!ok.length) toast(t('없거나 다른 조직의 할 일입니다')); });
    setTimeout(() => document.getElementById(`todo-${focus[0]}`)?.scrollIntoView({ block: 'center' }), 80);
  }, [fkey, list]);
  // 찾기: 끝난 것까지 서버에서
  useEffect(() => {
    const v = q.trim();
    if (!v) { setFound(null); return; }
    const h = setTimeout(() => void act(async () => setFound({ q: v, list: normTodos(await api(`/api/todos?q=${encodeURIComponent(v)}`)) })), 200);
    return () => clearTimeout(h);
  }, [q, rev]);

  const base = (q.trim() ? found?.list : list)?.items ?? [];
  const pass = (x: TodoView) => (who === 'all' || (who === 'self' ? x.kind === 'self' : x.kind !== 'self')) && (!team || x.team_id === team);
  const items = base.filter(pass);
  const filtered = !!q.trim() || who !== 'all' || !!team;
  const asks = items.filter((x) => x.state === 'ask');
  const self = items.filter((x) => x.kind === 'self' && !x.ack && x.state !== 'cancelled' && x.state !== 'ask');
  const run = ['doing', 'sent'].flatMap((s) => items.filter((x) => x.state === s));
  const check = items.filter((x) => x.state === 'check' && !x.prod_left);
  const ship = items.filter((x) => x.state === 'check' && x.prod_left);
  const ready = items.filter((x) => x.state === 'ready');
  const done = items.filter((x) => x.state === 'done' && !(x.kind === 'self' && !x.ack));
  const off = items.filter((x) => x.state === 'cancelled');
  // 맨 위 숫자는 거르거나 찾아도 늘 전체
  const every = list?.items ?? [];
  const all = { me: every.filter((x) => x.state === 'ask' || (x.kind === 'self' && !x.ack && x.state !== 'cancelled')).length, run: every.filter((x) => x.state === 'doing' || x.state === 'sent').length, check: every.filter((x) => x.state === 'check' && !x.prod_left).length, ship: every.filter((x) => x.state === 'check' && x.prod_left).length, ready: every.filter((x) => x.state === 'ready').length };
  const total = every.length;
  const teamOf = (x: TodoView) => snap.teams.find((m) => m.id === x.team_id);
  const loose = filtered ? [] : d.working.filter((m) => !run.some((x) => x.team_id === m.id));
  const mine = d.needs.length + d.proposals.length;
  const teams = [...new Map((list?.items ?? []).filter((x) => x.team_id && x.team_name).map((x) => [x.team_id!, x.team_name!])).entries()];
  const running = d.working.filter((m) => m.state === 'running').length;
  const see = (id: string) => document.getElementById(id)?.scrollIntoView({ behavior: 'smooth' });
  const flip = (id: number) => setOpen((s) => { const n = new Set(s); if (!n.delete(id)) n.add(id); return n; });
  const reorder = (ids: number[]) => act(async () => { await api('/api/todos/order', 'PUT', { ids }); await refreshState(); });
  const move = (id: number, to: 'top' | 'up' | 'down') => {
    const ids = ready.map((x) => x.id); const i = ids.indexOf(id); const j = to === 'top' ? 0 : to === 'up' ? i - 1 : i + 1;
    if (j < 0 || j >= ids.length || i === j) return;
    ids.splice(i, 1); ids.splice(j, 0, id); void reorder(ids);
  };
  const drop = (target: number) => { if (drag != null && drag !== target) { const ids = ready.map((x) => x.id); const to = ids.indexOf(target); ids.splice(ids.indexOf(drag), 1); ids.splice(to, 0, drag); void reorder(ids); } setDrag(null); };

  /** 한 줄 + 펼침 */
  const line = (x: TodoView, o: { lead?: ReactNode; meta: ReactNode; right?: ReactNode; wrap?: boolean; ready?: boolean }) => (
    <div key={x.id} id={`todo-${x.id}`} className={`tq-item${drag === x.id ? ' drag' : ''}`} {...(o.ready ? { draggable: !filtered && !open.has(x.id), onDragStart: () => setDrag(x.id), onDragOver: (e: React.DragEvent) => e.preventDefault(), onDrop: () => drop(x.id), onDragEnd: () => setDrag(null) } : {})}>
      <div className={`tq-row${o.wrap ? ' wrap' : ''}`}>
        {o.lead}
        <button type="button" className="tq-main" aria-expanded={open.has(x.id)} onClick={() => flip(x.id)}><span className="tq-t"><span className="tq-id">#{x.id}</span> {x.title}</span><span className="tq-m">{o.meta}</span></button>
        <Marks x={x} />
        {o.right}
      </div>
      {write === x.id && <div className="tq-open"><Write label={x.state === 'ask' ? t('답을 적어 주세요') : t('어떻게 바꿀지 적어 주세요. 총괄에게 새 지시로 갑니다')} close={() => setWrite(null)} send={(text) => post(x.id, x.state === 'ask' ? 'answer' : 'change', { text }, t('총괄에게 보냈습니다'))} /></div>}
      {open.has(x.id) && <Opened x={x} tm={teamOf(x)} now={now} move={o.ready && !filtered ? (w) => move(x.id, w) : undefined} />}
    </div>
  );
  const src = (x: TodoView) => (x.kind === 'self' ? ` · ${t('스스로 정함')}` : x.auto ? ` · ${t('자동 기록')}` : '');
  const askRow = (x: TodoView) => line(x, { wrap: true, meta: <><span className="tq-tag ask">{t('답 필요')}</span> {[x.team_name, x.why, ago(x.updated_at, now)].filter(Boolean).join(' · ')}</>, right: <span className="tq-acts">{x.options.map((o, i) => <button key={o} type="button" className={`btn${i === 0 ? ' primary' : ''}`} onClick={() => void post(x.id, 'answer', { text: o }, t('답을 보냈습니다'))}>{o}</button>)}<button type="button" className="btn" onClick={() => setWrite(x.id)}>{t('직접 답하기')}</button></span> });
  const selfRow = (x: TodoView) => line(x, { wrap: true, meta: <><span className="tq-tag self">{x.by === '총괄' ? t('총괄이 정함') : t('팀이 정함')}</span> {[x.why, x.team_name].filter(Boolean).join(' · ')}</>, right: <span className="tq-acts"><button type="button" className="btn primary" onClick={() => void act(async () => { await api('/api/todos/ack', 'POST', { ids: [x.id] }); await refreshState(); })}>{t('확인')}</button><button type="button" className="btn" onClick={() => setWrite(x.id)}>{t('바꾸기')}</button></span> });
  const runRow = (x: TodoView) => { const tm = teamOf(x); const left = x.state === 'doing' ? tm?.progress?.remaining_min : null; return line(x, { lead: <Check x={x} pct={x.steps ? Math.round((x.steps.done / x.steps.total) * 100) : tm?.progress?.pct ?? 30} />, meta: `${[nowText(x, teamNow(tm)), x.team_name].filter(Boolean).join(' · ')}${src(x)}`, right: left != null ? <span className="tq-when">{t('약 {n}분 남음', { n: left })}</span> : null }); };
  const readyRow = (x: TodoView, i: number) => line(x, { ready: true, lead: <><span className="tq-grip" title={t('끌어서 순서 바꾸기')} aria-hidden="true">⋮⋮</span><span className="tq-num">{i + 1}</span></>, meta: `${[x.team_name, x.proposal ? t('팀 제안 승인 기다림') : x.why, x.hold ? t('자동으로 안 보냄') : auto && x.team_id && !x.why ? t('하던 일이 끝나면 보냄') : ''].filter(Boolean).join(' · ') || t('총괄이 팀을 정함')}${src(x)}`, right: x.proposal ? <a className="btn" href="#po">{t('승인하러 가기')}</a> : <button type="button" className="btn tq-send" onClick={() => void post(x.id, 'send').then((r) => { if (r) toast(r.to === 'team' ? t('팀에 보냈습니다') : t('총괄에게 보냈습니다'), 'good'); })}><span className="full">{t('지금 보내기')}</span><span className="brief">{t('보내기')}</span></button> });
  const doneRow = (x: TodoView) => line(x, { lead: <Check x={x} pct={100} />, meta: `${[x.team_name, x.state === 'cancelled' ? x.why : x.result].filter(Boolean).join(' · ')}${src(x)}`, right: <span className="tq-when">{ago(x.done_at, now)}</span> });

  // 끝남: 오늘·어제·지난 7일·그전
  const day0 = new Date(now).setHours(0, 0, 0, 0);
  const at = (x: TodoView) => Date.parse(x.done_at ?? x.updated_at);
  const groups: [string, TodoView[]][] = [[t('오늘'), done.filter((x) => at(x) >= day0)], [t('어제'), done.filter((x) => at(x) < day0 && at(x) >= day0 - 86_400_000)], [t('지난 7일'), done.filter((x) => at(x) < day0 - 86_400_000 && at(x) >= day0 - 7 * 86_400_000)], [t('그전'), done.filter((x) => at(x) < day0 - 7 * 86_400_000)], [t('취소@할 일'), off]];
  const has = (xs: TodoView[]) => xs.some((x) => focus.includes(x.id));
  const big = total > 10;
  const nothing = !!list && !items.length && !mine && !loose.length;

  return (
    <div className="tq">
      <header className="tq-h">
        <h1>{t('할 일')}</h1>
        <span className="tq-sum">
          <button type="button" onClick={() => see('nw-need')}>{t('볼 것')} <b>{mine + all.me}</b></button><button type="button" onClick={() => see('nw-work')}>{t('하는 중')} <b>{all.run}</b></button>{all.check > 0 && <button type="button" onClick={() => see('tq-check')}>{t('확인 중')} <b>{all.check}</b></button>}{all.ship > 0 && <button type="button" onClick={() => see('tq-ship')}>{t('운영 배포 대기')} <b>{all.ship}</b></button>}<button type="button" onClick={() => see('tq-ready')}>{t('보낼 것')} <b>{all.ready}</b></button>
          <button type="button" onClick={() => see('nw-work')}>{t('일하는 팀')} <b>{running}</b></button><button type="button" onClick={() => go('prs')}>{t('열린 PR')} <b>{d.openPrs.length}</b></button>{d.news > 0 && <button type="button" onClick={() => see('nw-news')}>{t('새 소식')} <b>{d.news}</b></button>}
        </span>
        {total > 0 && <button type="button" className="tq-link tq-help" aria-expanded={help} aria-controls="tq-legend" onClick={() => setHelp(!help)}>{t('표시 뜻')} {help ? '▾' : '›'}</button>}
      </header>
      {help && <Legend />}
      <UpdateBanner snap={snap} />
      {(big || filtered) && (
        <div className="tq-tools">
          <input type="search" value={q} placeholder={t('찾기 — 끝난 것까지')} aria-label={t('할 일 찾기')} onChange={(e) => setQ(e.target.value)} />
          <div className="tq-chips">
            {([['all', t('전체@할 일')], ['order', t('내 지시')], ['self', t('스스로 정한 것')]] as const).map(([k, l]) => <button key={k} type="button" className={`tq-chip${who === k ? ' on' : ''}`} aria-pressed={who === k} onClick={() => setWho(k)}>{l}</button>)}
            {teams.length > 1 && <select className={`tq-chip${team ? ' on' : ''}`} aria-label={t('팀으로 거르기')} value={team} onChange={(e) => setTeam(e.target.value)}><option value="">{t('팀')}</option>{teams.map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select>}
          </div>
        </div>
      )}
      {far.length > 0 && <section className="tq-sec"><h2>{t('찾은 항목')}</h2><div className="tq-list">{far.map(doneRow)}</div></section>}
      {(mine > 0 || asks.length > 0 || self.length > 0) && (
        <section id="nw-need" className="tq-sec me">
          <h2>{t('내가 볼 것')} <span className="n">{(filtered ? 0 : mine) + asks.length + self.length}</span>{self.length > 1 && <button type="button" className="tq-link r" onClick={() => void act(async () => { await api('/api/todos/ack', 'POST', { ids: self.map((x) => x.id) }); await refreshState(); }, t('모두 확인했습니다'))}>{t('정한 것 모두 확인')}</button>}</h2>
          {!filtered && mine > 0 && <div className="nw-list"><NeedCards needs={d.needs} proposals={d.proposals} snap={snap} /></div>}
          {asks.length + self.length > 0 && <div className="tq-list"><Short xs={[...asks, ...self]} n={big && !filtered ? Math.max(3, asks.length) : 50} row={(x) => (x.state === 'ask' ? askRow(x) : selfRow(x))} /></div>}
        </section>
      )}
      {(run.length > 0 || loose.length > 0) && (
        <section id="nw-work" className="tq-sec">
          <h2>{t('하는 중')} <span className="n">{run.length}</span></h2>
          {run.length > 0 && <div className="tq-list"><Short xs={run} n={big && !filtered && !has(run) ? 5 : 100} row={runRow} /></div>}
          {loose.length > 0 && <><h3 className="tq-sub">{t('할 일 없이 일하는 팀')}</h3><div className="nw-rows">{loose.map((m) => <WorkRow key={m.id} tm={m} now={now} />)}</div></>}
        </section>
      )}
      {([['tq-check', t('확인 중'), check, null], ['tq-ship', t('운영 배포 대기'), ship, t('개발은 끝났고 운영 배포만 남았습니다')]] as const).map(([id, name, xs, note]) => xs.length > 0 && (
        <section key={id} id={id} className="tq-sec">
          <h2><span className="nm">{name}</span> <span className="n">{xs.length}</span>{note && <span className="tq-why">{note}</span>}</h2>
          <div className="tq-list"><Short xs={xs} n={big && !filtered && !has(xs) ? 5 : 200} row={runRow} /></div>
        </section>
      ))}
      {ready.length > 0 && (
        <section id="tq-ready" className="tq-sec">
          <h2>{t('보낼 것')} <span className="n">{ready.length}</span>{auto !== undefined && <button type="button" className="tq-link r" aria-pressed={auto} title={t('팀이 하던 일을 끝내면 다음 할 일을 순서대로 보냅니다')} onClick={() => void act(async () => { await api('/api/todos/auto', 'PUT', { on: !auto }); await refreshState(); }, auto ? t('이제 저절로 보내지 않습니다') : t('하던 일이 끝나면 저절로 보냅니다'))}>{auto ? t('자동 보내기 켬') : t('자동 보내기 끔')}</button>}</h2>
          <div className="tq-list"><Short xs={ready} n={big && !filtered && !has(ready) ? 5 : 200} row={readyRow} /></div>
        </section>
      )}
      {nothing && <div className="nw-empty">{filtered ? t('맞는 할 일이 없습니다.') : t('지금 할 일이 없습니다. 총괄에게 지시하면 여기에 모입니다.')}</div>}
      {!filtered && (d.unread.length > 0 || d.lastPo || d.freshPrs.length > 0) && (
        <section id="nw-news" className="tq-sec">
          <h2>{t('새 소식')} <span className="n">{d.news}</span>{d.news > 0 && <button type="button" className="tq-link r" onClick={() => void d.allRead()}>{t('모두 읽음으로')}</button>}</h2>
          <div className="nw-rows"><NewsRows n={d} snap={snap} now={now} /></div>
        </section>
      )}
      {!filtered && d.openPrs.length > 0 && <section className="tq-sec"><div className="tq-list"><Fold head={<b>{t('열린 PR')} {d.openPrs.length}</b>}><div className="pr-list tq-prs">{d.openPrs.map((p) => <PrRow key={p.url} pr={p} snap={snap} />)}</div></Fold></div></section>}
      {(done.length > 0 || off.length > 0) && (
        <section className="tq-sec">
          <h2>{t('끝남@할 일')} <span className="n">{filtered ? done.length : list?.done_total ?? done.length}</span></h2>
          <div className="tq-list">
            {groups.filter(([, xs]) => xs.length).map(([name, xs]) => <Fold key={name} open0={has(xs) || !!q.trim()} head={<><span className={`tq-ck ${xs === off ? 'off' : 'done'}`} aria-hidden="true">{xs === off ? '✕' : '✓'}</span><b>{t('{name} {n}개', { name, n: xs.length })}</b></>}><Short xs={xs} n={50} row={doneRow} /></Fold>)}
            {!filtered && list?.more && <div className="tq-note muted">{t('더 오래된 것은 찾기로 볼 수 있습니다.')}</div>}
          </div>
        </section>
      )}
      {!filtered && !!list?.unmade.n && (
        <section className="tq-sec">
          <div className="tq-list">
            <Fold head={<b>{t('할 일로 안 만든 메시지 {n}', { n: list.unmade.n })}</b>} right={t('질문·잡담')}>
              <Short xs={list.unmade.items} n={20} row={(m) => (
                <div key={m.id} className="tq-row wrap"><div className="tq-main"><span className="tq-body">{m.body}</span><span className="tq-m">{ago(m.at, now)} · <button type="button" className="tq-link" onClick={() => toChat(m.id)}>{t('대화에서 보기 ›')}</button></span></div>
                  <span className="tq-acts"><button type="button" className="btn" onClick={() => void act(async () => { await api('/api/todos', 'POST', { msg_id: m.id }); await refreshState(); }, t('「보낼 것」에 넣었습니다'))}>{t('할 일로 만들기')}</button></span></div>
              )} />
            </Fold>
          </div>
        </section>
      )}
    </div>
  );
}
