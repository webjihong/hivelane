/**
 * 할 일 — 내가 정할 것 → 주제별 진행(누르면 그 주제의 할 일) → 보내는 순서 → 새 소식 → 끝남. 예전 「지금 볼 것」이 보이던 것(질문·승인·제안·실패·새 답변·일하는 팀·열린 PR·업데이트)을 모두 품는다.
 * 할 일을 누르면 제자리에서 펼쳐져 원문·처리·팀 단계·기록이 보인다. #now/12 로 들어오면 그 항목을 펼친다.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { StateSnapshot, TeamView, TodoDetail, TodoList, TodoView } from '../../shared/types.ts';
import { onWait, waitText } from './chan.ts';
import { t } from './i18n.ts';
import { ago, NeedCards, NewsRows, useNow, WorkRow } from './Now.tsx';
import { PrRow } from './Prs.tsx';
import { quoteDomId } from './quotes.ts';
import { act, api, currentOrg, go, refreshState, toast, useBox } from './store.ts';
import { normTodos, nowText, SHIP_LABEL, STATE_LABEL, useTodos } from './todos.tsx';
import { countsOf, loadOpen, loadTab, saveOpen, saveTab, STAGES, stageOf, TAB_STAGES, tabOf, topicsOf, type Stage, type Tab, type Topic } from './topics.ts';
import { UpdateBanner } from './Update.tsx';

const AT_TEAM = ['doing', 'sent', 'check'];
const post = (id: number, what: string, body: unknown = {}, ok?: string) => act(async () => { const r = await api<{ to?: string }>(`/api/todos/${id}/${what}`, 'POST', body); await refreshState(); return r; }, ok);
const WHO: Record<string, string> = { 사용자: t('나'), 총괄: t('총괄'), 엔진: t('자동@할 일 기록'), 팀: t('팀') };
const WHAT: Record<string, string> = {
  만듦: t('만듦@할 일'), '자동 기록': t('자동 기록'), '팀에 보냄': t('팀에 보냄'), '추가 지시': t('추가 지시'), 고침: t('고침@할 일'), '내용 고침': t('내용 고침'), '순서 바꿈': t('순서 바꿈'), '지금 보내라고 함': t('지금 보내라고 함'), '바꾸라고 함': t('바꾸라고 함'), 답함: t('답함'),
  확인함: t('확인함'), 합침: t('합침'), '팀 제안 거절': t('팀 제안 거절'), '실패 보고': t('실패 보고'), '팀 완료 보고': t('팀 완료 보고'), '보낼 것으로 되돌림': t('시작 전으로 되돌림'), '장부에서 옮김': t('장부에서 옮김'), '다른 조직에 전달': t('다른 조직에 전달'), '회신 받음': t('회신 받음'), '실패 회신': t('실패 회신'),
  '자동으로 보내지 않음': t('자동으로 보내지 않음'), '자동으로 보냄': t('자동으로 보냄'), '팀이 받음': t('팀이 받음'), '계획에 안 넣음': t('팀이 계획에 안 넣음'), '지난 결과': t('지난 결과'), '개발 반영': t('개발 반영'), '운영 반영': t('운영 반영'),
  '보낼 것': STATE_LABEL.ready, 보냄: t('팀에 보냄'), '하는 중': STATE_LABEL.doing, '확인 중': STATE_LABEL.check, '답 필요': STATE_LABEL.ask, 끝남: STATE_LABEL.done, 취소: STATE_LABEL.cancelled,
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

const STAGE: Record<Stage, { name: string; what: string }> = {
  ready: { name: STATE_LABEL.ready, what: t('아직 팀에 보내지 않음. 보내는 순서대로 갑니다') },
  make: { name: STATE_LABEL.doing, what: t('팀에 보냈거나 팀이 만들고 있음') },
  check: { name: STATE_LABEL.check, what: t('팀이 끝냈다고 했고, 확인할 것이 남음') },
  ship: { name: SHIP_LABEL, what: t('개발 확인까지 끝나고 운영 배포를 기다림') },
};
const TABS: [Tab, string][] = [['work', t('대기·진행')], ['ship', SHIP_LABEL]];
/** 4칸 단계 표시 */
const Steps = ({ s, note }: { s: Stage; note?: string }) => <span className={`tq-st ${s}`}><span className="tq-cells" aria-hidden="true">{STAGES.map((k, i) => <i key={k} className={i <= STAGES.indexOf(s) ? 'on' : ''} />)}</span><b>{STAGE[s].name}{note && <span className="muted"> · {note}</span>}</b></span>;
const Ck = ({ off }: { off: boolean }) => <span className={`tq-ck ${off ? 'off' : 'done'}`} role="img" aria-label={off ? STATE_LABEL.cancelled : STATE_LABEL.done}>{off ? '✕' : '✓'}</span>;
/** 표시가 무엇을 뜻하는지(누르면 펼침 — 휴대폰에서도 보이게) */
export function Legend() {
  return (
    <dl id="tq-legend" className="tq-legend">
      {STAGES.map((k) => <div key={k}><dt><Steps s={k} /></dt><dd>{STAGE[k].what}</dd></div>)}
      <div><dt><Ck off={false} /><b>{STATE_LABEL.done}</b></dt><dd>{t('모두 끝남@할 일')}</dd></div>
      <div><dt><Ck off /><b>{STATE_LABEL.cancelled}</b></dt><dd>{t('하지 않기로 함')}</dd></div>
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

function Opened({ x, tm, now, move, send }: { x: TodoView; tm: TeamView | undefined; now: number; move?: (d: 'top' | 'up' | 'down') => void; send?: () => void }) {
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
          {send && <button type="button" className="btn primary" onClick={send}>{t('지금 보내기')}</button>}
          {x.proposal && <a className="btn primary" href="#po">{t('승인하러 가기')}</a>}
          {x.team_id && <a className="btn" href={`#team-${x.team_id}`}>{t('팀 채널 열기')}</a>}
          {!x.gone && <button type="button" className="btn" onClick={() => setMode('change')}>{closed ? t('이어서 지시') : t('내용 바꾸기')}</button>}
          {!x.gone && <button type="button" className="btn" onClick={() => setMode('title')}>{t('제목 고치기')}</button>}
          {move && <><button type="button" className="btn" onClick={() => move('top')}>{t('맨 위로')}</button><button type="button" className="btn" aria-label={t('위로')} onClick={() => move('up')}>↑</button><button type="button" className="btn" aria-label={t('아래로')} onClick={() => move('down')}>↓</button></>}
          {x.state === 'ready' && <button type="button" className="btn" onClick={() => void post(x.id, 'edit', { hold: !x.hold })}>{x.hold ? t('자동으로 보내기') : t('자동으로 보내지 않기')}</button>}
          {!closed && <button type="button" className="btn" onClick={() => void post(x.id, 'edit', { state: 'done' }, t('끝남으로 바꿨습니다'))}>{t('끝남으로')}</button>}
          {closed && <button type="button" className="btn" onClick={() => void post(x.id, 'edit', { state: 'ready' }, t('시작 전으로 되돌렸습니다'))}>{t('다시 할 일로')}</button>}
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
/** 주제 한 줄: 이름 · 정할 것 · 단계별 개수 막대(단계가 하나뿐인 탭에서는 없음) · 합계 */
function TopicRow({ x, bar, open, flip, children }: { x: Topic; bar: boolean; open: boolean; flip: () => void; children: ReactNode }) {
  const parts = STAGES.filter((s) => x.n[s] > 0);
  return (
    <div className="tq-topic">
      <button type="button" className="tq-th" aria-expanded={open} onClick={flip}>
        <span className="tq-tn"><b>{x.key || t('그 밖')}</b>{x.asks > 0 && <span className="tq-tag ask">{t('정할 것 {n}', { n: x.asks })}</span>}</span>
        {bar && <span className="tq-prog">
          <span className="tq-bar" aria-hidden="true">{parts.map((s) => <i key={s} className={s} style={{ flexGrow: x.n[s] }} title={`${STAGE[s].name} ${x.n[s]}`}>{x.n[s]}</i>)}</span>
          <span className="tq-cap">{parts.map((s) => `${STAGE[s].name} ${x.n[s]}`).join(' · ')}</span>
        </span>}
        <span className="tq-tot">{t('{n}개@할 일', { n: x.n.total })}<span aria-hidden="true">{open ? ' ▾' : ' ›'}</span></span>
      </button>
      {open && <div className="tq-tb">{children}</div>}
    </div>
  );
}
/** 대기·진행 / 배포 대기. ←→·Home·End 로도 고른다 */
function Tabs({ tab, n, pick }: { tab: Tab; n: Record<Tab, number>; pick: (k: Tab) => void }) {
  const key = (e: React.KeyboardEvent) => {
    const k: Tab | null = e.key === 'ArrowLeft' || e.key === 'ArrowRight' ? (tab === 'work' ? 'ship' : 'work') : e.key === 'Home' ? 'work' : e.key === 'End' ? 'ship' : null;
    if (k) { e.preventDefault(); pick(k); document.getElementById(`tq-tab-${k}`)?.focus(); }
  };
  return <div className="tq-tabs" role="tablist" aria-label={t('남은 일 나눠 보기')} onKeyDown={key}>{TABS.map(([k, name]) => <button key={k} id={`tq-tab-${k}`} type="button" role="tab" aria-selected={tab === k} aria-controls="tq-panel" tabIndex={tab === k ? 0 : -1} className={tab === k ? 'on' : ''} onClick={() => pick(k)}>{name} <b>{n[k]}</b></button>)}</div>;
}
function Fold({ head, right, open0 = false, children }: { head: ReactNode; right?: ReactNode; open0?: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(open0);
  useEffect(() => { if (open0) setOpen(true); }, [open0]);
  return <><button type="button" className="tq-fold" aria-expanded={open} onClick={() => setOpen(!open)}>{head}<span className="muted">{right}{open ? ' ▾' : ' ›'}</span></button>{open && children}</>;
}

const NONE: TodoView[] = [];
export function Todo(p: { snap: StateSnapshot; focus: number[] }) { const org = useBox(currentOrg); return <TodoBody key={org} {...p} list={useTodos(p.snap)} />; }
export function TodoBody({ snap, focus, list }: { snap: StateSnapshot; focus: number[]; list: TodoList | null }) {
  const d = useNow(snap);
  const { now } = d;
  // 같은 할 일이 두 곳에 보일 수 있어(정할 것·보내는 순서) 펼침은 자리마다 따로: 주제 안은 '12', 위 구역은 'me-12', 보내는 순서는 'ord-12'
  const [open, setOpen] = useState<Set<string>>(new Set(focus.flatMap((id) => [`${id}`, `me-${id}`])));
  const [q, setQ] = useState('');
  const [found, setFound] = useState<{ q: string; list: TodoList } | null>(null);
  const [who, setWho] = useState<'all' | 'order' | 'self'>('all');
  const [team, setTeam] = useState('');
  const [write, setWrite] = useState<string | null>(null);
  const [drag, setDrag] = useState<number | null>(null);
  const [help, setHelp] = useState(false);
  const [far, setFar] = useState<TodoView[]>([]);
  // 펼친 주제(이 기기에 남김). 거르거나 찾는 동안은 모두 펼치고, 접은 것만 따로 기억한다
  const org = currentOrg.get();
  const [tab, setTab] = useState<Tab>(() => loadTab(org));
  const [topicsBy, setTopicsBy] = useState<Record<Tab, Set<string> | null>>(() => { const of = (k: Tab) => { const v = loadOpen(org, k); return v ? new Set(v) : null; }; return { work: of('work'), ship: of('ship') ?? new Set() }; });
  const topics = topicsBy[tab];
  const setTopics = (k: Tab, f: (o: Set<string> | null) => Set<string>) => setTopicsBy((o) => ({ ...o, [k]: f(o[k]) }));
  const [shut, setShut] = useState<Set<string>>(new Set());
  const went = useRef('');
  const fkey = focus.join(',');
  const counts = Object.values(snap.todosByOrg ?? {})[0];
  const rev = counts?.rev;
  const auto = counts?.auto;

  // 링크로 들어온 항목: 펼치고 그 자리로. 오래전에 끝나 목록에 없으면 따로 받아 맨 위에
  useEffect(() => {
    if (!list || !fkey || went.current === fkey) return;
    went.current = fkey;
    setOpen((s) => new Set([...s, ...focus.flatMap((id) => [`${id}`, `me-${id}`])]));
    const at = focus.map((id) => list.items.find((x) => x.id === id)).filter((x): x is TodoView => !!x && !!tabOf(x));
    for (const x of at) setTopics(tabOf(x)!, (o) => new Set([...(o ?? []), x.area.trim()]));
    if (at[0]) setTab(tabOf(at[0])!);
    const miss = focus.filter((id) => !list.items.some((x) => x.id === id));
    if (miss.length) void Promise.all(miss.map((id) => api<TodoDetail>(`/api/todos/${id}`).then((r) => r.item).catch(() => null))).then((xs) => { const ok = xs.filter((x): x is TodoView => !!x); setFar(ok); if (!ok.length) toast(t('없거나 다른 조직의 할 일입니다')); });
    setTimeout(() => (document.getElementById(`todo-${focus[0]}`) ?? document.getElementById(`todo-me-${focus[0]}`))?.scrollIntoView({ block: 'center' }), 80);
  }, [fkey, list]);
  // 찾기: 끝난 것까지 서버에서
  useEffect(() => {
    const v = q.trim();
    if (!v) { setFound(null); return; }
    const h = setTimeout(() => void act(async () => setFound({ q: v, list: normTodos(await api(`/api/todos?q=${encodeURIComponent(v)}`)) })), 200);
    return () => clearTimeout(h);
  }, [q, rev]);

  const base = (q.trim() ? found?.list : list)?.items ?? NONE;
  const filtered = !!q.trim() || who !== 'all' || !!team;
  const items = useMemo(() => base.filter((x) => (who === 'all' || (who === 'self' ? x.kind === 'self' : x.kind !== 'self')) && (!team || x.team_id === team)), [base, who, team]);
  const groupsBy = useMemo(() => topicsOf(items, tab), [items, tab]);
  const left = useMemo(() => countsOf(items), [items]);
  const inTab: Record<Tab, number> = { work: left.total - left.ship, ship: left.ship };
  const other: Tab = tab === 'work' ? 'ship' : 'work';
  const pick = (k: Tab) => { setTab(k); saveTab(org, k); };
  const every = list?.items ?? NONE;
  // 보내는 순서: 거르거나 찾아도 번호는 늘 전체에서 몇 번째인지(서버가 보내는 순서와 같음)
  const line0 = useMemo(() => every.filter((x) => x.state === 'ready').map((x) => x.id), [every]);
  const nth = useMemo(() => new Map(line0.map((id, i) => [id, i + 1])), [line0]);
  const asks = items.filter((x) => x.state === 'ask');
  const self = items.filter((x) => x.kind === 'self' && !x.ack && x.state !== 'cancelled' && x.state !== 'ask');
  const ready = items.filter((x) => x.state === 'ready');
  const done = items.filter((x) => x.state === 'done' && !(x.kind === 'self' && !x.ack));
  const off = items.filter((x) => x.state === 'cancelled');
  const total = every.length;
  useEffect(() => { setShut(new Set()); }, [q, who, team, tab]);
  const teamOf = (x: TodoView) => snap.teams.find((m) => m.id === x.team_id);
  const loose = filtered ? [] : d.working.filter((m) => !items.some((x) => (x.state === 'doing' || x.state === 'sent') && x.team_id === m.id));
  const mine = d.needs.length + d.proposals.length;
  const teams = [...new Map((list?.items ?? []).filter((x) => x.team_id && x.team_name).map((x) => [x.team_id!, x.team_name!])).entries()];
  const running = d.working.filter((m) => m.state === 'running').length;
  const see = (id: string) => (document.getElementById(id) ?? document.getElementById('tq-topics'))?.scrollIntoView({ behavior: 'smooth' });
  const flip = (k: string) => setOpen((s) => { const n = new Set(s); if (!n.delete(k)) n.add(k); return n; });
  // 처음 쓰는 기기에서는 맨 위 주제 하나만 펼쳐 둔다
  const first = groupsBy[0]?.key;
  useEffect(() => { if (!topics && !filtered && first !== undefined) setTopics(tab, (o) => o ?? new Set([first])); }, [topics, filtered, first]);
  const isOpen = (k: string) => (filtered ? !shut.has(k) : topics ? topics.has(k) : k === first);
  const flipTopic = (k: string) => {
    if (filtered) { setShut((s) => { const n = new Set(s); if (!n.delete(k)) n.add(k); return n; }); return; }
    const n = new Set(topics ?? (first === undefined ? [] : [first])); if (!n.delete(k)) n.add(k);
    setTopics(tab, () => n); saveOpen(org, tab, n);
  };
  const reorder = (ids: number[]) => act(async () => { await api('/api/todos/order', 'PUT', { ids }); await refreshState(); });
  const move = (id: number, to: 'top' | 'up' | 'down') => {
    const ids = [...line0]; const i = ids.indexOf(id); const j = to === 'top' ? 0 : to === 'up' ? i - 1 : i + 1;
    if (j < 0 || j >= ids.length || i === j) return;
    ids.splice(i, 1); ids.splice(j, 0, id); void reorder(ids);
  };
  const drop = (target: number) => { if (drag != null && drag !== target) { const ids = [...line0]; const to = ids.indexOf(target); ids.splice(ids.indexOf(drag), 1); ids.splice(to, 0, drag); void reorder(ids); } setDrag(null); };

  /** 한 줄 + 펼침 */
  const line = (x: TodoView, o: { lead?: ReactNode; meta: ReactNode; right?: ReactNode; wrap?: boolean; at?: 'me' | 'ord' }) => {
    const k = o.at ? `${o.at}-${x.id}` : `${x.id}`; const ord = o.at === 'ord';
    return (
      <div key={k} id={`todo-${k}`} className={`tq-item${ord && drag === x.id ? ' drag' : ''}`} {...(ord ? { draggable: !open.has(k), onDragStart: () => setDrag(x.id), onDragOver: (e: React.DragEvent) => e.preventDefault(), onDrop: () => drop(x.id), onDragEnd: () => setDrag(null) } : {})}>
        <div className={`tq-row${o.wrap ? ' wrap' : ''}`}>
          {o.lead}
          <button type="button" className="tq-main" aria-expanded={open.has(k)} onClick={() => flip(k)}><span className="tq-t"><span className="tq-id">#{x.id}</span> {x.title}</span><span className="tq-m">{o.meta}</span></button>
          <Marks x={x} />
          {o.right}
        </div>
        {write === k && <div className="tq-open"><Write label={x.state === 'ask' ? t('답을 적어 주세요') : t('어떻게 바꿀지 적어 주세요. 총괄에게 새 지시로 갑니다')} close={() => setWrite(null)} send={(text) => post(x.id, x.state === 'ask' ? 'answer' : 'change', { text }, t('총괄에게 보냈습니다'))} /></div>}
        {open.has(k) && <Opened x={x} tm={teamOf(x)} now={now} move={x.state === 'ready' && !filtered ? (w) => move(x.id, w) : undefined} send={x.state === 'ready' && !x.proposal ? () => sendNow(x.id) : undefined} />}
      </div>
    );
  };
  const src = (x: TodoView) => (x.kind === 'self' ? ` · ${t('스스로 정함')}` : x.auto ? ` · ${t('자동 기록')}` : '');
  const sendNow = (id: number) => void post(id, 'send').then((r) => { if (r) toast(r.to === 'team' ? t('팀에 보냈습니다') : t('총괄에게 보냈습니다'), 'good'); });
  const askRow = (x: TodoView) => line(x, { at: 'me', wrap: true, meta: <><span className="tq-tag ask">{t('답 필요')}</span> {[x.area, x.team_name, x.why, ago(x.updated_at, now)].filter(Boolean).join(' · ')}</>, right: <span className="tq-acts">{x.options.map((o, i) => <button key={o} type="button" className={`btn${i === 0 ? ' primary' : ''}`} onClick={() => void post(x.id, 'answer', { text: o }, t('답을 보냈습니다'))}>{o}</button>)}<button type="button" className="btn" onClick={() => setWrite(`me-${x.id}`)}>{t('직접 답하기')}</button></span> });
  const selfRow = (x: TodoView) => line(x, { at: 'me', wrap: true, meta: <><span className="tq-tag self">{x.by === '총괄' ? t('총괄이 정함') : t('팀이 정함')}</span> {[x.why, x.team_name].filter(Boolean).join(' · ')}</>, right: <span className="tq-acts"><button type="button" className="btn primary" onClick={() => void act(async () => { await api('/api/todos/ack', 'POST', { ids: [x.id] }); await refreshState(); })}>{t('확인')}</button><button type="button" className="btn" onClick={() => setWrite(`me-${x.id}`)}>{t('바꾸기')}</button></span> });
  const waits = (x: TodoView) => [x.proposal ? t('팀 제안 승인 기다림') : x.why, x.hold ? t('자동으로 안 보냄') : auto && x.team_id && !x.why ? t('하던 일이 끝나면 보냄') : ''].filter(Boolean).join(' · ') || t('총괄이 팀을 정함');
  /** 주제 안의 한 줄: 지금 상태 + 4칸 단계 */
  const workRow = (x: TodoView) => {
    const s = stageOf(x)!; const tm = teamOf(x); const min = x.state === 'doing' ? tm?.progress?.remaining_min : null;
    const own = nowText(x, teamNow(tm)); const said = own === STAGE[s].name && (x.team_name || x.steps?.total || min != null) ? '' : own; // 단계 이름은 오른쪽에 있다
    const now1 = s === 'ready' ? waits(x) : [x.state === 'doing' && x.steps?.total ? t('{total}단계 중 {n}단계', { total: x.steps.total, n: Math.min(x.steps.done + 1, x.steps.total) }) : '', said, min != null ? t('약 {n}분 남음', { n: min }) : ''].filter(Boolean).join(' · ');
    return line(x, { wrap: true, meta: `${[now1, x.team_name].filter(Boolean).join(' · ')}${src(x)}`, right: <Steps s={s} note={s === 'ready' && nth.has(x.id) ? t('{n}번째@보내는 순서', { n: nth.get(x.id)! }) : undefined} /> });
  };
  /** 보내는 순서의 한 줄(주제를 가리지 않고 한 줄로) */
  const orderRow = (x: TodoView) => line(x, { at: 'ord', lead: <><span className="tq-grip" title={t('끌어서 순서 바꾸기')} aria-hidden="true">⋮⋮</span><span className="tq-num">{nth.get(x.id)}</span></>, meta: [x.team_name, x.area || t('그 밖'), waits(x)].filter(Boolean).join(' · '), right: x.proposal ? <a className="btn" href="#po">{t('승인하러 가기')}</a> : <button type="button" className="btn tq-send" onClick={() => sendNow(x.id)}><span className="full">{t('지금 보내기')}</span><span className="brief">{t('보내기')}</span></button> });
  const doneRow = (x: TodoView) => line(x, { lead: <Ck off={x.state === 'cancelled'} />, meta: `${[x.team_name, x.state === 'cancelled' ? x.why : x.result].filter(Boolean).join(' · ')}${src(x)}`, right: <span className="tq-when">{ago(x.done_at, now)}</span> });
  const farRow = (x: TodoView) => (stageOf(x) ? workRow(x) : x.state === 'ask' ? askRow(x) : doneRow(x));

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
      {far.length > 0 && <section className="tq-sec"><h2>{t('찾은 항목')}</h2><div className="tq-list">{far.map(farRow)}</div></section>}
      {(mine > 0 || asks.length > 0 || self.length > 0) && (
        <section id="nw-need" className="tq-sec me">
          <h2>{t('내가 정할 것')} <span className="n">{(filtered ? 0 : mine) + asks.length + self.length}</span>{self.length > 1 && <button type="button" className="tq-link r" onClick={() => void act(async () => { await api('/api/todos/ack', 'POST', { ids: self.map((x) => x.id) }); await refreshState(); }, t('모두 확인했습니다'))}>{t('정한 것 모두 확인')}</button>}</h2>
          {!filtered && mine > 0 && <div className="nw-list"><NeedCards needs={d.needs} proposals={d.proposals} snap={snap} /></div>}
          {asks.length + self.length > 0 && <div className="tq-list"><Short key={has([...asks, ...self]) ? 'f' : ''} xs={[...asks, ...self]} n={has([...asks, ...self]) ? 1000 : big && !filtered ? Math.max(3, asks.length) : 50} row={(x) => (x.state === 'ask' ? askRow(x) : selfRow(x))} /></div>}
        </section>
      )}
      {left.total > 0 && (
        <div id="tq-topics" className="tq-tabbed">
          <Tabs tab={tab} n={inTab} pick={pick} />
          <div id="tq-panel" className="tq-panel" role="tabpanel" aria-labelledby={`tq-tab-${tab}`}>
            {groupsBy.length > 0 ? (
              <section className="tq-sec">
                <h2>{t('주제별 진행')} <span className="tq-why">{[tab === 'ship' ? STAGE.ship.what : '', filtered ? t('거른 결과만') : ''].filter(Boolean).join(' · ')}</span></h2>
                {tab === 'work' && <div className="tq-key">{TAB_STAGES.work.map((k) => <span key={k}><i className={k} aria-hidden="true" />{STAGE[k].name} <b>{left[k]}</b></span>)}</div>}
                <div className="tq-list">
                  {groupsBy.map((g) => (
                    <TopicRow key={`${tab}:${g.key}`} x={g} bar={tab === 'work'} open={isOpen(g.key)} flip={() => flipTopic(g.key)}>
                      {g.asks > 0 && <button type="button" className="tq-more" onClick={() => see('nw-need')}>{t('정할 것 {n}개는 위에서 답하기 ↑', { n: g.asks })}</button>}
                      <Short key={has(g.items) ? 'f' : ''} xs={g.items} n={has(g.items) ? 1000 : filtered ? 20 : 5} row={workRow} />
                    </TopicRow>
                  ))}
                </div>
              </section>
            ) : <div className="nw-empty">{filtered ? t('이 탭에는 맞는 할 일이 없습니다.') : t('이 탭에는 할 일이 없습니다.')} <button type="button" className="tq-link" onClick={() => { pick(other); document.getElementById(`tq-tab-${other}`)?.focus(); }}>{t('「{tab}」에 {n}개 있음 ›', { tab: TABS.find(([k]) => k === other)![1], n: inTab[other] })}</button></div>}
          {tab === 'work' && !filtered && ready.length > 0 && (
            <section id="tq-ready" className="tq-sec">
              <div className="tq-list">
                <Fold head={<b>{t('보내는 순서 {n}', { n: ready.length })}</b>} right={auto === undefined ? '' : auto ? t('자동 보내기 켬') : t('자동 보내기 끔')}>
                  <div className="tq-note muted">{t('팀마다 위에서부터 갑니다. 그때 같은 주제는 3개까지 함께 갑니다. 주제 안의 「시작 전」 번호도 이 순서입니다.')}{auto !== undefined && <> <button type="button" className="tq-link" aria-pressed={auto} title={t('팀이 하던 일을 끝내면 다음 할 일을 순서대로 보냅니다')} onClick={() => void act(async () => { await api('/api/todos/auto', 'PUT', { on: !auto }); await refreshState(); }, auto ? t('이제 저절로 보내지 않습니다') : t('하던 일이 끝나면 저절로 보냅니다'))}>{auto ? t('자동 보내기 끄기') : t('자동 보내기 켜기')}</button></>}</div>
                  <Short xs={ready} n={20} row={orderRow} />
                </Fold>
              </div>
            </section>
          )}
          </div>
        </div>
      )}
      {loose.length > 0 && <section id="nw-work" className="tq-sec"><h2>{t('할 일 없이 일하는 팀')} <span className="n">{loose.length}</span></h2><div className="nw-rows">{loose.map((m) => <WorkRow key={m.id} tm={m} now={now} />)}</div></section>}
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
                  <span className="tq-acts"><button type="button" className="btn" onClick={() => void act(async () => { await api('/api/todos', 'POST', { msg_id: m.id }); await refreshState(); }, t('「시작 전」에 넣었습니다'))}>{t('할 일로 만들기')}</button></span></div>
              )} />
            </Fold>
          </div>
        </section>
      )}
    </div>
  );
}
