import { useEffect, useRef, useState } from 'react';
import { PurgeBar, PurgeButton, PurgeScope } from './Purge.tsx';
import { MsgActions, QuoteButton, QuoteKey, QuoteSelect, QuotedText, makeQuote, qAttrs } from './Quote.tsx';
import { poDraftKey } from './drafts.ts';
import { ApprovalBatch, McpActionButton } from './Connections.tsx';
import { ProgressStrip } from './Progress.tsx';
import { FinishTeamButton } from './Reopen.tsx';
import type { ChatView, PoActivity, Model, Priority, ProposalView, RunMode, StateSnapshot, TemplateRole } from '../../shared/types.ts';
import { MODEL_LABEL } from './art.ts';
import { act, api, chat, clock, currentOrg, proposalOutcome, refreshChat, refreshState, useBox } from './store.ts';
import { MODE_LABEL, RichText, hhmm, safeHref } from './ui.tsx';
import { KnowledgeDrawer } from './Knowledge.tsx';
import { ChatInput } from './ChatInput.tsx';
import { NewBelow, useStickToBottom } from './stick.tsx';
import { t } from './i18n.ts';

const HINTS = [t('팀들 지금 어디까지 했어?'), t('어제 바뀐 파일 알려줘')];

function ProposalCard({ p, snap }: { p: ProposalView; snap: StateSnapshot }) {
  const [roles, setRoles] = useState<TemplateRole[]>(() => p.roles.map((r) => ({ ...r })));
  const [projectId, setProjectId] = useState<string>(p.project_id ?? '');
  const [priority, setPriority] = useState<Priority>(p.priority);
  const [budget, setBudget] = useState<string>(p.budget_usd != null ? String(p.budget_usd) : (snap.settings.defaultBudgetUsd != null ? String(snap.settings.defaultBudgetUsd) : ''));
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const remote = snap.access === 'remote';
  const sessions = roles.filter((r) => r.mode === 'session').length;

  const setRole = (i: number, patch: Partial<TemplateRole>) => setRoles((l) => l.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const approve = async (confirm: boolean) => {
    const b = budget.trim() === '' ? null : Number(budget);
    if (b !== null && (!Number.isFinite(b) || b <= 0)) { void act(() => Promise.reject(new Error(t('예산은 0보다 큰 숫자여야 합니다')))); return; }
    setBusy(true);
    const r = await act(() => api(`/api/proposals/${encodeURIComponent(p.id)}/approve`, 'POST', { roles, priority, project_id: projectId || null, budget_usd: b, ...(confirm ? { confirm: true } : {}) }), t('승인했습니다 · 팀을 만들었습니다'));
    setBusy(false); setConfirming(false);
    if (r !== undefined) { proposalOutcome.set((o) => ({ ...o, [p.id]: 'approved' })); await refreshState(); }
  };
  const reject = async () => {
    setBusy(true);
    const r = await act(() => api(`/api/proposals/${encodeURIComponent(p.id)}/reject`, 'POST', {}));
    setBusy(false);
    if (r !== undefined) { proposalOutcome.set((o) => ({ ...o, [p.id]: 'rejected' })); await refreshState(); }
  };
  const PRIO: Record<Priority, string> = { urgent: t('긴급'), normal: t('보통'), low: t('낮음') };

  return (
    <div className="proposal">
      <div className="pr-title"><b>{p.title}</b>{p.template_name && <span className="muted"> · {t('템플릿 「{name}」', { name: p.template_name })}</span>}</div>
      {p.brief && <details className="pr-brief"><summary>{t('지시서 보기')}</summary><div className="prompt pre">{p.brief}</div></details>}
      <table>
        <tbody>
          {roles.map((r, i) => (
            <tr key={r.key}>
              <td><b>{r.name}</b> <span className="muted mono">{r.key}</span></td>
              <td>{editing ? (
                <select aria-label={t('{name} 모델', { name: r.name })} value={r.model} onChange={(e) => setRole(i, { model: e.target.value as Model })}>
                  <option value="opus">Opus</option><option value="sonnet">Sonnet</option><option value="haiku">Haiku</option>
                </select>
              ) : MODEL_LABEL[r.model]}</td>
              <td className="muted">{editing && r.key !== 'pm' ? (
                <select aria-label={t('{name} 실행 방식', { name: r.name })} value={r.mode} onChange={(e) => setRole(i, { mode: e.target.value as RunMode })}>
                  <option value="session">{t('독립 세션')}</option><option value="subagent">{t('서브에이전트')}</option>
                </select>
              ) : MODE_LABEL[r.key === 'pm' ? 'session' : r.mode]}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {editing ? (
        <div className="pr-fields">
          <label>{t('프로젝트')}
            <select value={projectId} onChange={(e) => setProjectId(e.target.value)}>
              <option value="">{t('(없음)')}</option>
              {snap.projects.map((pr) => <option key={pr.id} value={pr.id}>{pr.name}</option>)}
            </select>
          </label>
          <label>{t('우선순위')}
            <select value={priority} onChange={(e) => setPriority(e.target.value as Priority)}>
              <option value="urgent">{PRIO.urgent}</option><option value="normal">{PRIO.normal}</option><option value="low">{PRIO.low}</option>
            </select>
          </label>
          <label>{t('예산')} $<input className="num" type="number" min="0" step="1" placeholder={t('무제한')} value={budget} onChange={(e) => setBudget(e.target.value)} /></label>
        </div>
      ) : (
        <div className="muted pr-meta">{p.project_name ?? snap.projects.find((x) => x.id === projectId)?.name ?? t('프로젝트 없음')} · {t('우선순위')} {PRIO[priority]} · {t('세션 {n}개', { n: sessions })} · {t('예산')} {budget ? `$${budget}` : t('없음')}</div>
      )}
      {p.note && p.note !== p.title && <div className="muted pr-meta">{p.note}</div>}
      {confirming ? (
        <div className="confirm">{t('원격 접속입니다. 이 구성으로 시작할까요?')}
          <button className="btn primary" type="button" disabled={busy} onClick={() => void approve(true)}>{t('네, 시작')}</button>
          <button className="btn" type="button" onClick={() => setConfirming(false)}>{t('취소')}</button>
        </div>
      ) : (
        <div className="row">
          <button className="btn primary" type="button" disabled={busy} onClick={() => (remote ? setConfirming(true) : void approve(false))}>{t('승인하고 시작')}</button>
          <button className="btn" type="button" onClick={() => setEditing(!editing)}>{editing ? t('수정 끝') : t('구성 수정')}</button>
          <button className="btn" type="button" disabled={busy} onClick={() => void reject()}>{t('거절')}</button>
        </div>
      )}
    </div>
  );
}

function Links({ links }: { links: ChatView['links'] }) {
  // 「업무팀 작업종료」 같은 동작 단추(action:finish-team:<팀>)
  const acts = links.filter((l) => l.href.startsWith('action:finish-team:'));
  // 외부 연결 승인(action:mcp:<id>:<allow|deny>)
  const mcpActs = links.filter((l) => l.href.startsWith('action:mcp:'));
  const ok = links.map((l) => ({ ...l, href: safeHref(l.href) })).filter((l): l is { label: string; href: string } => !!l.href);
  if (!ok.length && !acts.length && !mcpActs.length) return null;
  return <div className="ev-links">{mcpActs.map((l, i) => <McpActionButton key={`m${i}`} href={l.href} label={l.label} />)}{acts.map((l, i) => <FinishTeamButton key={`a${i}`} teamId={l.href.slice('action:finish-team:'.length)} label={l.label} />)}{ok.map((l, i) => <a key={i} className="ev-link" href={l.href} {...(l.href.startsWith('http') ? { target: '_blank', rel: 'noreferrer' } : {})}>{l.label}</a>)}</div>;
}

function Row({ c, snap, outcome }: { c: ChatView; snap: StateSnapshot; outcome: Record<string, 'approved' | 'rejected'> }) {
  if (c.role === 'event') return <div className={`c ev ${c.tone ?? ''}`}><span className="mono c-t">{hhmm(c.created_at)}</span> {c.body}<Links links={c.links} /></div>;
  if (c.role === 'user') return <div className="c user tc-qable" {...qAttrs(`#c${c.id}`, c.created_at, '사용자')}><QuotedText text={c.body} /><MsgActions><QuoteButton q={makeQuote(`#c${c.id}`, c.created_at, '사용자', c.body)} /><PurgeButton id={c.id} /></MsgActions></div>;
  const prop = c.proposal_id ? snap.proposals.find((p) => p.id === c.proposal_id) : undefined;
  const pending = prop?.status === 'pending' ? prop : undefined;
  const done = c.proposal_id && !pending ? (outcome[c.proposal_id] ?? (prop && prop.status !== 'pending' ? prop.status : undefined)) : undefined;
  return (
    <div className="c po tc-qable" {...qAttrs(`#c${c.id}`, c.created_at, '총괄')}>
      <QuotedText text={c.body} />
      <MsgActions><QuoteButton q={makeQuote(`#c${c.id}`, c.created_at, '총괄', c.body)} /><PurgeButton id={c.id} /></MsgActions>
      {pending && <ProposalCard p={pending} snap={snap} />}
      {c.proposal_id && !pending && <div className={`pr-done ${done ?? ''}`}>{done === 'approved' ? t('승인됨') : done === 'rejected' ? t('거절됨') : t('처리됨 (승인 또는 거절)')}</div>}
      <Links links={c.links} />
    </div>
  );
}

export function Chat({ snap }: { snap: StateSnapshot }) {
  const org = useBox(currentOrg);
  const rows = useBox(chat);
  const outcome = useBox(proposalOutcome);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [kn, setKn] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const sb = useStickToBottom(bodyRef);
  // 대화창이 실제로 보이는 동안(데스크톱 옆 칸·모바일 총괄 탭) 총괄 답을 읽음으로
  const lastChat = rows.length ? rows[rows.length - 1]!.id : 0;
  useEffect(() => {
    if (!snap.poUnread || !lastChat) return;
    const mark = () => { if (document.visibilityState === 'visible' && bodyRef.current?.offsetParent) void api('/api/seen', 'POST', { po: true, up_to: lastChat }).then(() => refreshState()).catch(() => {}); };
    mark();
    document.addEventListener('visibilitychange', mark);
    addEventListener('resize', mark);
    addEventListener('hashchange', mark);
    return () => { document.removeEventListener('visibilitychange', mark); removeEventListener('resize', mark); removeEventListener('hashchange', mark); };
  }, [lastChat, snap.poUnread]);

  const send = async (v: string) => {
    if (!v.trim() || sending) return;
    setSending(true);
    sb.stickNow();
    const r = await act(() => api('/api/chat', 'POST', { text: v.trim() }));
    setSending(false);
    if (r !== undefined) setText('');
  };
  const sendText = async (v: string) => { const r = await act(() => api('/api/chat', 'POST', { text: v })); sb.stickNow(); return r !== undefined; };

  return (
    <QuoteKey.Provider value={poDraftKey(org)}>
    <PurgeScope src="po" done={() => void refreshChat()}>
    <section className="chat po-chan" aria-label={t('총괄 대화')}>
      <div className="chat-h">
        <a href="#list" className="tc-back" aria-label={t('채널 목록')}>←</a>
        <span className={`sdot ${snap.poBusy ? 'run' : 'idle'}`} />
        <div className="tc-title"><h1>{t('총괄')}</h1><div className="tc-sub">{snap.poBusy ? (snap.poByOrg?.[org]?.activity?.progress?.doing ?? t('생각 중…')) : t('대기 · 지시하면 깨어남')} · {t('팀 구성·진행 확인·맥 진단')}</div></div>
        <button className="btn kn-btn" type="button" onClick={() => setKn(true)}>{t('배운 것 {n}', { n: snap.knowledgeCount })}</button>
      </div>
      <ProgressStrip teams={snap.teams} />
      <ApprovalBatch list={(snap.mcpApprovals ?? []).filter((a) => a.who === 'po' && a.org_id === org)} />
      <PurgeBar />
      {kn && <KnowledgeDrawer onClose={() => setKn(false)} />}
      <div className="tc-scroll">
      <div className="chat-body" ref={bodyRef} onScroll={sb.onScroll}>
        {rows.length === 0 && <div className="c ev">{t('총괄에게 할 일을 지시하거나 진행 상황을 물어보세요. 총괄이 팀 구성을 제안하면 여기서 승인합니다.')}</div>}
        <QuoteSelect>{rows.map((c) => <Row key={c.id} c={c} snap={snap} outcome={outcome} />)}</QuoteSelect>
        {snap.poBusy && <Thinking a={snap.poByOrg?.[org]?.activity ?? null} />}
      </div>
      <NewBelow show={sb.newBelow} onClick={sb.jump} />
      </div>
      <div className="chat-f">
        <div className="hints">{HINTS.map((h) => <button key={h} className="hint" type="button" disabled={sending} onClick={() => void send(h)}>{h}</button>)}</div>
        <ChatInput draftKey={poDraftKey(org)} placeholder={t('총괄에게 지시하거나 질문하기')} label={t('총괄에게 보낼 메시지')} onSend={sendText} working={snap.poBusy} onCancel={() => act(() => api('/api/po/cancel', 'POST', {}), t('PO 응답을 취소했습니다'))} />
      </div>
    </section>
    </PurgeScope>
    </QuoteKey.Provider>
  );
}

/** 경과 시간 「3분 12초」 */
export function elapsed(fromIso: string, now: number): string {
  const s = Math.max(0, Math.floor((now - Date.parse(fromIso)) / 1000));
  return s < 60 ? t('{s}초', { s }) : t('{m}분 {s}초', { m: Math.floor(s / 60), s: s % 60 });
}

/** 총괄이 일하는 중: 무엇을 하는지(총괄이 알린 진행) · 경과 · 남은 예상 · 지금 단계 · 최근 행동 */
function Thinking({ a }: { a: PoActivity | null }) {
  const now = useBox(clock);
  const [open, setOpen] = useState(false);
  if (!a) return <div className="c po thinking">{t('생각 중')} <span className="typing"><span /><span /><span /></span></div>;
  const p = a.progress;
  // 예상은 알린 시각부터 줄여 보여 준다(넘으면 「예상보다 늦어짐」)
  const left = p?.eta_min != null ? p.eta_min - (now - Date.parse(p.at)) / 60_000 : null;
  const step = a.step && a.step !== t('생각 중') ? a.step : null;
  return (
    <div className="c po thinking po-act" role="status" aria-live="polite">
      <div className="po-act-h">
        <span>{p ? p.doing : t('생각 중')}</span> <span className="typing"><span /><span /><span /></span>
        <span className="po-act-t">{elapsed(a.since, now)}{left != null ? ` · ${left > 0.5 ? t('남은 예상 약 {n}분', { n: Math.max(1, Math.round(left)) }) : t('예상보다 늦어짐')}` : ''}</span>
      </div>
      {step && <div className="po-act-step">{t('지금: {step}', { step })}</div>}
      {!p && (now - Date.parse(a.since)) > 60_000 && <div className="po-act-note">{t('총괄이 아직 진행을 알리지 않았습니다 — 아래는 최근 행동입니다')}</div>}
      {a.recent.length > 0 && (
        <>
          <button type="button" className="linkish small" onClick={() => setOpen((v) => !v)}>{open ? t('최근 행동 접기') : t('최근 행동 {n}개', { n: a.recent.length })} {open ? '▴' : '▾'}</button>
          {open && <ul className="po-act-list">{a.recent.map((r, i) => <li key={i}><span className="mono">{hhmm(r.at)}</span> {r.kind === 'text' ? '💬' : r.kind === 'wait' ? '⏳' : r.kind === 'denied' ? '⛔' : '🔧'} {r.text}</li>)}</ul>}
        </>
      )}
    </div>
  );
}
