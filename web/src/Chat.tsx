import { waitOne } from './chan.ts';
import { SplitLine } from './Split.tsx';
import { useEffect, useRef, useState } from 'react';
import { PurgeBar, PurgeButton, PurgeScope } from './Purge.tsx';
import { MsgActions, QuoteButton, QuoteKey, QuoteSelect, QuotedText, makeQuote, qAttrs } from './Quote.tsx';
import { poDraftKey } from './drafts.ts';
import { ApprovalBatch, BrowserActionButton, McpActionButton } from './Connections.tsx';
import { ProgressStrip } from './Progress.tsx';
import { FinishTeamButton } from './Reopen.tsx';
import type { ChatView, Model, PoQueueView, Priority, ProposalView, RunMode, StateSnapshot, TemplateRole } from '../../shared/types.ts';
import { MODEL_LABEL } from './art.ts';
import { act, api, chat, currentOrg, proposalOutcome, refreshChat, refreshState, useBox } from './store.ts';
import { MODE_LABEL, RichText, hhmm, safeHref } from './ui.tsx';
import { KnowledgeDrawer } from './Knowledge.tsx';
import { ChatInput, type SendMode } from './ChatInput.tsx';
import type { SendOpts } from './send.ts';
import { NewBelow, useStickToBottom } from './stick.tsx';
import { t } from './i18n.ts';
import { ActivitySummary, ThinkingCard } from './TurnActivity.tsx';
import { Safe } from './Safe.tsx';
import { apiAtLeast, knowledgeOf, normActivity } from './compat.ts';
import { queueBadge } from './QueueBar.tsx';
import { TodoMark, useTodos } from './todos.tsx';
import { dockStyle, PoDock } from './Dock.tsx';
import { assembleFrom, checkRoles, compositionLabel, defaultPicks, picksOf, wantsReview, WORK_TYPE_LABEL, WORK_TYPES, type WorkType } from '../../shared/roles.ts';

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
  // 역할 조립: 역할 목록이 있으면(새 서버) 더하기·빼기 → 같은 규칙으로 다시 조립하고 안전 규칙을 미리 본다
  const catalog = snap.roleCatalog ?? [];
  const [addKey, setAddKey] = useState('');
  const [rebuildErr, setRebuildErr] = useState<string | null>(null);
  const rebuild = (picks: ReturnType<typeof picksOf>) => {
    const a = assembleFrom(catalog, picks.filter((x) => (x.count ?? 1) > 0));
    if ('error' in a) { setRebuildErr(a.error); return; }
    setRebuildErr(null);
    // 이미 바꾼 모델·실행 방식은 같은 키면 남긴다
    setRoles(a.roles.map((r) => { const old = roles.find((o) => o.key === r.key && (o.role ?? o.key) === (r.role ?? r.key)); return old ? { ...r, model: old.model, mode: r.key === 'pm' ? 'session' : old.mode } : r; }));
  };
  const addRole = (key: string) => { if (!key) return; const picks = picksOf(roles); const cur = picks.find((x) => x.role === key); if (cur) cur.count = (cur.count ?? 1) + 1; else picks.push({ role: key }); if (!picks.some((x) => x.role === 'pm') && picks.reduce((n, x) => n + (x.count ?? 1), 0) > 1) picks.unshift({ role: 'pm' }); rebuild(picks); setAddKey(''); };
  const removeAt = (i: number) => { const r = roles[i]!; const k = r.role ?? r.key.replace(/\d+$/, ''); const picks = picksOf(roles).map((x) => (x.role === k ? { ...x, count: (x.count ?? 1) - 1 } : x)); rebuild(picks); };
  // 작업 종류: 바꾸면 기본 구성을 같은 규칙으로 다시 조립(위험 영역이면 다인 유지)
  const [workType, setWorkType] = useState<WorkType | ''>(p.work_type ?? '');
  const changeType = (w: WorkType) => { setWorkType(w); if (catalog.length) rebuild(defaultPicks(w, { risk: p.risk ?? [] })); };
  const solo = compositionLabel(roles).startsWith('1인');
  // 서버가 검토를 챙기는 판(27)부터만 적는다
  const review = apiAtLeast(snap, 27) && !p.expand_team_id && catalog.length > 0 && wantsReview(catalog, workType || null, roles);
  const safety = catalog.length ? checkRoles(catalog, roles, { risk: p.risk ?? [], max: snap.settings.maxTeamMembers ?? 5 }) : null;
  const assembled = catalog.length > 0 && roles.some((r) => r.role);
  const approve = async (confirm: boolean) => {
    const b = budget.trim() === '' ? null : Number(budget);
    if (b !== null && (!Number.isFinite(b) || b <= 0)) { void act(() => Promise.reject(new Error(t('예산은 0보다 큰 숫자여야 합니다')))); return; }
    setBusy(true);
    const r = await act(() => api(`/api/proposals/${encodeURIComponent(p.id)}/approve`, 'POST', { roles, priority, project_id: projectId || null, budget_usd: b, ...(workType ? { work_type: workType } : {}), ...(confirm ? { confirm: true } : {}) }), p.expand_team_id ? t('승인했습니다 · 팀을 넓혔습니다') : t('승인했습니다 · 팀을 만들었습니다'));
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
      <div className="pr-title">{p.expand_team_id && <span className="chip">{t('팀 확장')}</span>} <b>{p.title}</b>{p.template_name && <span className="muted"> · {t('템플릿 「{name}」', { name: p.template_name })}</span>}</div>
      <div className="pr-compose">
        {(workType || (catalog.length > 0 && !p.expand_team_id)) && (
          <div className="small">
            <span className="muted">{t('작업 종류')}:</span>{' '}
            {catalog.length > 0 && !p.expand_team_id ? (
              <select aria-label={t('작업 종류')} value={workType} onChange={(e) => { if (e.target.value) changeType(e.target.value as WorkType); }}>
                {!workType && <option value="">{t('(정하지 않음)')}</option>}
                {WORK_TYPES.map((w) => <option key={w} value={w}>{t(WORK_TYPE_LABEL[w])}</option>)}
              </select>
            ) : <b>{workType ? t(WORK_TYPE_LABEL[workType]) : ''}</b>}
            <span className="muted"> → {solo ? t('1인') : t('다인')}{review ? ` · ${t('끝에 독립 검토 1회')}` : ''}</span>
          </div>
        )}
        {!!p.after?.length && <div className="small"><span className="muted">{t('선행 조건')}:</span> <b>{p.after.map(waitOne).join(', ')}</b> <span className="muted">{t('이 풀린 뒤 시작')}</span></div>}
        <span className="muted">{t('구성')}:</span> {roles.map((r) => <span key={r.key} className="chip">{r.name}</span>)}
        <span className="muted small"> {solo ? t('PM 없이 바로 실행') : t('{n}명', { n: roles.length })}</span>
        <SplitLine s={p.split} />
        {p.reason && p.reason !== p.split?.reason && <div className="muted small">{t('이유')}: {p.reason}</div>}
        {!!p.risk?.length && <div className="small warn-t">⚠ {t('위험 영역: {areas} — 검증 역할 필요', { areas: p.risk.join('·') })}</div>}
      </div>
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
              {editing && catalog.length > 0 && <td><button type="button" className="link-btn" aria-label={t('{name} 빼기', { name: r.name })} disabled={roles.length <= 1} onClick={() => removeAt(i)}>✕</button></td>}
            </tr>
          ))}
        </tbody>
      </table>
      {editing && catalog.length > 0 && (
        <div className="row">
          <select aria-label={t('더할 역할')} value={addKey} onChange={(e) => setAddKey(e.target.value)}>
            <option value="">{t('역할 더하기…')}</option>
            {catalog.filter((d) => !(d.key === 'pm' && roles.some((r) => r.key === 'pm' && !(r.role && r.role !== 'pm')))).map((d) => <option key={d.key} value={d.key}>{d.name}{d.verify ? ` · ${t('검증')}` : ''}</option>)}
          </select>
          <button className="btn" type="button" disabled={!addKey} onClick={() => addRole(addKey)}>{t('더하기')}</button>
          {assembled && <span className="muted small">{t('권한·모델 기본값은 역할 목록 값 그대로')}</span>}
        </div>
      )}
      {(rebuildErr || safety) && <div className="task-note warn">{rebuildErr ?? safety}</div>}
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
          <label title={snap.settings.showCost === true ? undefined : t('비용 표시가 꺼져 있어도 예산은 적용됨')}>{t('예산')} $<input className="num" type="number" min="0" step="1" placeholder={t('무제한')} value={budget} onChange={(e) => setBudget(e.target.value)} /></label>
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
          <button className="btn primary" type="button" disabled={busy || !!safety} title={safety ?? undefined} onClick={() => (remote ? setConfirming(true) : void approve(false))}>{t('승인하고 시작')}</button>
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
  const winActs = links.filter((l) => l.href.startsWith('action:browser:'));
  const ok = links.map((l) => ({ ...l, href: safeHref(l.href) })).filter((l): l is { label: string; href: string } => !!l.href);
  if (!ok.length && !acts.length && !mcpActs.length && !winActs.length) return null;
  return <div className="ev-links">{winActs.map((l, i) => <BrowserActionButton key={`w${i}`} href={l.href} label={l.label} />)}{mcpActs.map((l, i) => <McpActionButton key={`m${i}`} href={l.href} label={l.label} />)}{acts.map((l, i) => <FinishTeamButton key={`a${i}`} teamId={l.href.slice('action:finish-team:'.length)} label={l.label} />)}{ok.map((l, i) => <a key={i} className="ev-link" href={l.href} {...(l.href.startsWith('http') ? { target: '_blank', rel: 'noreferrer' } : {})}>{l.label}</a>)}</div>;
}

function Row({ c, snap, outcome, q }: { c: ChatView; snap: StateSnapshot; outcome: Record<string, 'approved' | 'rejected'>; q?: PoQueueView }) {
  if (c.role === 'event') return <div className={`c ev ${c.tone ?? ''}`}><span className="mono c-t">{hhmm(c.created_at)}</span> {c.body}<Links links={c.links} /></div>;
  if (c.role === 'user') { const badge = queueBadge(q, c.id); return <><div className="c user tc-qable" {...qAttrs(`#c${c.id}`, c.created_at, '사용자')}><QuotedText text={c.body} />{badge && <span className="q-badge">{badge}</span>}<MsgActions><QuoteButton q={makeQuote(`#c${c.id}`, c.created_at, '사용자', c.body)} /><PurgeButton id={c.id} /></MsgActions></div><TodoMark id={c.id} /></>; }
  const prop = c.proposal_id ? snap.proposals.find((p) => p.id === c.proposal_id) : undefined;
  const pending = prop?.status === 'pending' ? prop : undefined;
  const done = c.proposal_id && !pending ? (outcome[c.proposal_id] ?? (prop && prop.status !== 'pending' ? prop.status : undefined)) : undefined;
  return (
    <>
    {c.activity && <Safe what={t('행동 요약')} quiet><ActivitySummary act={c.activity} /></Safe>}
    <div className="c po tc-qable" {...qAttrs(`#c${c.id}`, c.created_at, '총괄')}>
      <QuotedText text={c.body} />
      <MsgActions><QuoteButton q={makeQuote(`#c${c.id}`, c.created_at, '총괄', c.body)} /><PurgeButton id={c.id} /></MsgActions>
      {pending && <ProposalCard p={pending} snap={snap} />}
      {c.proposal_id && !pending && <div className={`pr-done ${done ?? ''}`}>{done === 'approved' ? t('승인됨') : done === 'rejected' ? t('거절됨') : t('처리됨 (승인 또는 거절)')}</div>}
      <Links links={c.links} />
    </div>
    </>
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
  const sendText = async (v: string, mode?: SendMode, o?: SendOpts) => { const r = await act(() => api('/api/chat', 'POST', { text: v, ...(mode ? { mode } : {}) }, o)); sb.stickNow(); return r !== undefined; };
  const queue = snap.poByOrg?.[org]?.queue;
  const learned = knowledgeOf(snap, org);
  useTodos(snap); // 내 메시지 밑 「할 일」 표시

  return (
    <QuoteKey.Provider value={poDraftKey(org)}>
    <PurgeScope src="po" done={() => void refreshChat()}>
    <section className="chat po-chan" aria-label={t('총괄 대화')}>
      <div className="chat-h">
        <a href="#list" className="tc-back" aria-label={t('채널 목록')}>←</a>
        <span className={`sdot ${snap.poBusy ? 'run' : 'idle'}`} />
        <div className="tc-title"><h1>{t('총괄')}</h1><div className="tc-sub">{snap.poBusy ? (normActivity(snap.poByOrg?.[org]?.activity)?.progress?.doing ?? t('생각 중…')) : t('대기 · 지시하면 깨어남')} · {t('팀 구성·진행 확인·맥 진단')}</div></div>
        <button className="btn kn-btn" type="button" onClick={() => setKn(true)}>{learned ? t('배운 것 {n}', { n: learned.n }) : t('배운 것')}{!!learned?.common && <span className="muted"> · {t('공통 {n}', { n: learned.common })}</span>}</button>
      </div>
      <ProgressStrip teams={snap.teams} />
      <ApprovalBatch list={(snap.mcpApprovals ?? []).filter((a) => a.who === 'po' && a.org_id === org)} />
      <PurgeBar />
      {kn && <KnowledgeDrawer onClose={() => setKn(false)} />}
      <div className="tc-scroll">
      <div className="chat-body" ref={bodyRef} onScroll={sb.onScroll}>
        {rows.length === 0 && <div className="c ev">{t('총괄에게 할 일을 지시하거나 진행 상황을 물어보세요. 총괄이 팀 구성을 제안하면 여기서 승인합니다.')}</div>}
        <QuoteSelect>{rows.map((c) => <Row key={c.id} c={c} snap={snap} outcome={outcome} q={queue} />)}</QuoteSelect>
      </div>
      <NewBelow show={sb.newBelow} onClick={sb.jump} />
      </div>
      {/* 입력창 바로 위 고정 영역: 가운데 알약(생각 중 · 지금 하는 일 · 행동/대기/감시) — 대화 스크롤과 무관하게 늘 보임 */}
      <Safe what={t('생각 중 카드')}><PoDock busy={snap.poBusy} activity={apiAtLeast(snap, 2) ? snap.poByOrg?.[org]?.activity ?? null : null} queue={queue} watches={snap.poByOrg?.[org]?.watches} background={snap.poByOrg?.[org]?.background} approvals={(snap.mcpApprovals ?? []).filter((x) => x.who === 'po' && x.org_id === org)} /></Safe>
      <div className={`chat-f${snap.poBusy && dockStyle() === 'a' ? ' working' : ''}`}>
        <div className="hints">{HINTS.map((h) => <button key={h} className="hint" type="button" disabled={sending} onClick={() => void send(h)}>{h}</button>)}</div>
        <ChatInput typeTarget draftKey={poDraftKey(org)} placeholder={t('총괄에게 지시하거나 질문하기')} label={t('총괄에게 보낼 메시지')} onSend={sendText} modes working={snap.poBusy} onCancel={() => act(() => api('/api/po/cancel', 'POST', {}), t('PO 응답을 취소했습니다'))} />
      </div>
    </section>
    </PurgeScope>
    </QuoteKey.Provider>
  );
}

