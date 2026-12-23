import { st } from '../i18n.ts';
import { bus } from '../bus.ts';
import { logger } from '../log.ts';
import type { Store, TeamRow } from '../store.ts';
import { newId, nowIso, parseJson, run, truncate } from '../util.ts';
import type { PrView, WaitCond } from '../../shared/types.ts';
import { ConflictError, type Orchestrator, type WaitGate } from './orchestrator.ts';

const log = logger('waits');
/** 완료 보고 뒤 이 시간까지 PR 이 안 보이면 「PR 을 만들지 않음」으로 본다(PR 목록은 2분마다 읽음) */
export const NO_PR_GRACE_MS = 10 * 60_000;
/** 목록에 없는(3일 넘은) PR 을 gh 로 직접 묻는 간격 */
const LOOKUP_EVERY_MS = 2 * 60_000;

export interface WaitRow {
  id: string; team_id: string; dep_team_id: string | null; dep_proposal_id: string | null; project_id: string | null;
  cond: WaitCond; pr_number: number | null; pr_after: number; status: 'waiting' | 'blocked' | 'met' | 'cancelled';
  note: string; why: string; by: string; told: number; created_at: string; settled_at: string | null;
}
export interface WaitSpec { /** 기다릴 팀 id 또는 이름 */ on?: string | null; proposal_id?: string | null; cond?: WaitCond; pr?: number | null; note?: string }
type By = '사용자' | '총괄' | 'PM';
type PrState = 'OPEN' | 'CLOSED' | 'MERGED' | 'NONE';
export type PrLookup = (projectId: string, number: number) => Promise<PrState | null>;

/** gh 로 PR 하나의 상태 — 없으면 NONE, 확인 못 하면 null(다음에 다시) */
export const ghLookup = (store: Store): PrLookup => async (projectId, number) => {
  const p = store.getProject(projectId);
  if (!p) return 'NONE';
  const r = await run('gh', ['pr', 'view', String(number), '--json', 'state'], { cwd: p.path, timeoutMs: 20_000 });
  if (r.code !== 0) return /could not resolve|no pull requests? found|not found/i.test(r.stderr) ? 'NONE' : null;
  return parseJson<{ state?: PrState } | null>(r.stdout, null)?.state ?? null;
};

/**
 * 팀 사이 선행 조건: 「A 가 끝나면 / PR 이 병합되면 이어서」.
 * - DB(team_waits)에 남아 서버 재시작 뒤에도 유지되고, 엔진 틱과 팀 상태가 바뀔 때 확인한다.
 * - 기다리는 업무 팀은 state paused · pause_kind deps(사람 기다림 아님 — 알림·정체 경보·「지금 볼 것」에서 빠진다). 자리도 쓰지 않는다.
 * - 충족되면 대기열로 보내 자원 엔진이 자리에 맞춰 이어서 시작한다. 선행 팀이 실패·보관·PR 닫힘이면 총괄에게 사건(기다림은 유지 → 총괄이 정함).
 */
export class TeamWaits implements WaitGate {
  private looked = new Map<string, { at: number; state: PrState | null; busy: boolean }>();
  constructor(private d: { store: Store; orch: Orchestrator; prs?: () => PrView[]; lookup?: PrLookup }) { d.orch.waits = this; }

  private rows(where: string, ...args: unknown[]): WaitRow[] { return this.d.store.db.prepare(`SELECT * FROM team_waits WHERE ${where} ORDER BY created_at, id`).all(...args) as WaitRow[]; }
  private set(id: string, p: Partial<WaitRow>): void {
    const k = Object.keys(p);
    this.d.store.db.prepare(`UPDATE team_waits SET ${k.map((x) => `${x} = ?`).join(', ')} WHERE id = ?`).run(...Object.values(p), id);
  }
  private openRows(teamId: string): WaitRow[] { return this.rows("team_id = ? AND status IN ('waiting','blocked')", teamId); }
  open(teamId: string): boolean { return this.openRows(teamId).length > 0; }
  hasNote(teamId: string): boolean { return this.rows("team_id = ? AND told = 0 AND status IN ('met','cancelled')", teamId).length > 0; }

  private condText(r: Pick<WaitRow, 'cond' | 'pr_number'>): string { return r.cond === 'done' ? st('완료') : r.pr_number ? st('PR #{n} 병합', { n: r.pr_number }) : st('PR 병합'); }
  private depName(r: WaitRow): string {
    return this.d.store.getTeam(r.dep_team_id)?.name ?? (r.dep_proposal_id ? this.d.store.getProposal(r.dep_proposal_id)?.title : null) ?? this.d.store.getProject(r.project_id)?.name ?? '-';
  }
  private line(r: WaitRow): string { return `${this.depName(r)} · ${this.condText(r)}`; }
  /** 「다른 팀 기다림: A · 완료」 */
  label(teamId: string): string { return st('다른 팀 기다림: {what}', { what: this.openRows(teamId).map((r) => this.line(r)).join(', ') }); }

  /* ---------- 등록·취소 ---------- */

  /** 이름·id 로 같은 조직 팀 찾기 */
  private find(waiter: TeamRow, q: string): TeamRow {
    const { store } = this.d;
    const org = store.orgOfTeam(waiter.id);
    const byId = store.getTeam(q.trim());
    if (byId) {
      if (store.orgOfTeam(byId.id) !== org) throw new ConflictError(st('다른 조직의 팀은 기다릴 수 없습니다'));
      return byId;
    }
    const live = store.listTeams("state != 'archived'").filter((t) => store.orgOfTeam(t.id) === org && t.id !== waiter.id);
    const exact = live.filter((t) => t.name === q.trim());
    const hit = exact.length ? exact : live.filter((t) => t.name.toLowerCase().includes(q.trim().toLowerCase()));
    if (hit.length === 1) return hit[0]!;
    const list = (hit.length ? hit : live.filter((t) => t.project_id === waiter.project_id)).slice(0, 15).map((t) => `${t.id} 「${t.name}」 ${t.state}`).join('\n');
    throw new ConflictError(`${hit.length ? st('이름이 겹치는 팀이 여럿입니다. id 로 고르세요.') : st('그런 팀이 없습니다: {q}', { q })}${list ? `\n${list}` : ''}`);
  }

  /** 기다리는 쪽 → 선행 팀을 따라가 다시 자기에게 돌아오면 순환 */
  private cycle(waiter: string, dep: string): string[] | null {
    const seen = new Set<string>();
    const walk = (id: string, path: string[]): string[] | null => {
      if (id === waiter) return path;
      if (seen.has(id)) return null;
      seen.add(id);
      for (const r of this.openRows(id)) { const next = this.depTeam(r); if (next) { const p = walk(next, [...path, next]); if (p) return p; } }
      return null;
    };
    return walk(dep, [waiter, dep]);
  }
  /** 이 조건이 가리키는 팀(제안이면 승인된 팀, 팀 없이 PR 번호만이면 그 PR 을 만든 팀) */
  private depTeam(r: Pick<WaitRow, 'dep_team_id' | 'dep_proposal_id' | 'project_id' | 'pr_number'>): string | null {
    if (r.dep_team_id) return r.dep_team_id;
    if (r.dep_proposal_id) return this.teamOfProposal(r.dep_proposal_id);
    return r.pr_number ? this.pr(r.project_id, r.pr_number)?.team_id ?? null : null;
  }
  private teamOfProposal(id: string): string | null {
    const task = this.d.store.getProposal(id)?.task_id;
    return task ? this.d.store.listTeams().find((t) => t.task_id === task)?.id ?? null : null;
  }
  private pr(projectId: string | null, n: number): PrView | undefined { return this.d.prs?.().find((p) => p.project_id === projectId && p.number === n); }

  /**
   * 등록. 이미 충족된 조건이면 met(기다리지 않음). force 는 승인된 제안의 조건처럼 선행 팀이 이미 실패했어도 받아 두는 경우(막힘 사건으로 알림).
   * 순환·자기 자신·없는 팀·다른 조직·끝나지 않는 직속 팀의 「완료」는 거절(ConflictError).
   */
  register(teamId: string, s: WaitSpec, by: By, o: { force?: boolean } = {}): { status: 'waiting' | 'met'; text: string } {
    const { store, orch } = this.d;
    const team = store.getTeam(teamId);
    if (!team) throw new ConflictError(st('팀이 없습니다'));
    if (['done', 'failed', 'archived'].includes(team.state)) throw new ConflictError(st('끝난 팀은 기다리게 할 수 없습니다'));
    if (by !== 'PM' && team.state === 'waiting_human' && kindOf(team) === 'close') throw new ConflictError(st('완료를 보고한 팀입니다. 이어서 할 일을 먼저 지시한 뒤 기다리게 하세요.'));
    const prNo = s.pr ?? null;
    const cond: WaitCond = s.cond ?? (prNo ? 'pr_merged' : 'done');
    let dep: TeamRow | null = null;
    let proposal: string | null = null;
    if (s.proposal_id) {
      const p = store.getProposal(s.proposal_id);
      if (!p || (p.org_id ?? null) !== (team.org_id ?? null)) throw new ConflictError(st('기다릴 제안이 없습니다: {id}', { id: s.proposal_id }));
      if (p.expand_team_id) throw new ConflictError(st('확장 카드는 기다릴 수 없습니다. 팀 id 를 쓰세요.'));
      if (p.status === 'rejected' && !o.force) throw new ConflictError(st('거절된 제안입니다'));
      proposal = p.id;
      const id = this.teamOfProposal(p.id);
      if (id) dep = store.getTeam(id);
    } else if (s.on?.trim()) dep = this.find(team, s.on);
    else if (!prNo) throw new ConflictError(st('기다릴 팀이나 PR 번호가 필요합니다'));
    if (dep?.id === teamId) throw new ConflictError(st('자기 자신은 기다릴 수 없습니다'));
    const projectId = dep?.project_id ?? (proposal ? store.getProposal(proposal)!.project_id : team.project_id);
    if (cond === 'pr_merged' && !projectId) throw new ConflictError(st('프로젝트가 없는 팀이라 PR 을 기다릴 수 없습니다'));
    if (dep) {
      if (cond === 'done' && dep.lifetime === 'standing') throw new ConflictError(st('직속 팀은 끝나지 않으므로 「완료」를 기다릴 수 없습니다. PR 병합을 기다리세요.'));
      if (!o.force && !prNo && ['failed', 'archived'].includes(dep.state)) throw new ConflictError(st('이미 끝난(실패·보관) 팀이라 기다릴 수 없습니다: {name}', { name: dep.name }));
    }
    const target = this.depTeam({ dep_team_id: dep?.id ?? null, dep_proposal_id: proposal, project_id: projectId, pr_number: prNo });
    const loop = target ? (target === teamId ? [teamId, teamId] : this.cycle(teamId, target)) : null;
    if (loop) throw new ConflictError(st('서로 기다리게 되어 등록하지 않았습니다(순환): {path}', { path: loop.map((id) => store.getTeam(id)?.name ?? id).join(' → ') }));

    let after = 0;
    let number = prNo;
    if (cond === 'pr_merged' && !number && dep) {
      const mine = this.prsOf(dep);
      number = mine.find((p) => p.state === 'OPEN')?.number ?? null;
      after = Math.max(0, ...mine.map((p) => p.number));
      // 이미 병합·닫힌 PR 만 있는데 팀이 끝났으면 새 PR 은 안 생긴다 → 마지막 PR 로 판정
      if (!number && after && ended(dep)) number = after;
    }
    const dup = this.openRows(teamId).find((r) => r.cond === cond && r.dep_team_id === (dep?.id ?? null) && (dep || r.dep_proposal_id === proposal) && r.pr_number === number);
    if (dup) return { status: 'waiting', text: this.line(dup) };
    const row: WaitRow = { id: newId('w'), team_id: teamId, dep_team_id: dep?.id ?? null, dep_proposal_id: proposal, project_id: projectId, cond, pr_number: number, pr_after: after, status: 'waiting', note: truncate(s.note?.trim() ?? '', 1000), why: '', by, told: 0, created_at: nowIso(), settled_at: null };
    store.db.prepare('INSERT INTO team_waits (id, team_id, dep_team_id, dep_proposal_id, project_id, cond, pr_number, pr_after, status, note, why, by, told, created_at, settled_at) VALUES (@id, @team_id, @dep_team_id, @dep_proposal_id, @project_id, @cond, @pr_number, @pr_after, @status, @note, @why, @by, @told, @created_at, @settled_at)').run(row);
    const text = this.line(row);
    if (this.evaluate(row, Date.now()).status === 'met') {
      this.set(row.id, { status: 'met', settled_at: nowIso(), told: by === 'PM' ? 1 : 0 });
      return { status: 'met', text };
    }
    store.addDecision(teamId, by === '사용자' ? 'user' : 'agent', 'wait', st('다른 팀 기다림 등록({by}) · {what}', { by: st(by), what: text }));
    if (by !== 'PM') orch.onWaitAdded(teamId, `${text}${row.note ? ` — ${row.note}` : ''}`);
    bus.changed('team');
    return { status: 'waiting', text };
  }

  /** 기다림 취소(하나 또는 전부). 남은 것이 없으면 팀이 이어서 진행한다. 취소한 수 */
  cancel(teamId: string, id: string | null, by: By): number {
    const xs = this.openRows(teamId).filter((r) => !id || r.id === id);
    this.settleCancel(xs, by, by === 'PM');
    if (xs.length) this.advance(teamId);
    return xs.length;
  }
  /** 사용자가 「기다리지 않고 진행」 — 팀을 깨우는 것은 부른 쪽이 한다 */
  release(teamId: string, by: By): void { this.settleCancel(this.openRows(teamId), by, false); }
  /** 끝난·정리한 팀: 자기 기다림을 버린다 */
  drop(teamId: string): void { for (const r of this.rows("team_id = ? AND (status IN ('waiting','blocked') OR told = 0)", teamId)) this.set(r.id, { ...(r.status === 'met' ? {} : { status: 'cancelled' as const }), told: 1, settled_at: r.settled_at ?? nowIso() }); }

  private settleCancel(xs: WaitRow[], by: By, told: boolean): void {
    for (const r of xs) {
      this.set(r.id, { status: 'cancelled', why: by, settled_at: nowIso(), told: told ? 1 : 0 });
      this.d.store.addDecision(r.team_id, by === '사용자' ? 'user' : 'agent', 'wait', st('다른 팀 기다림 취소({by}) · {what}', { by: st(by), what: this.line(r) }));
    }
    if (xs.length) bus.changed('team');
  }

  /* ---------- 확인 ---------- */

  private prsOf(dep: TeamRow): PrView[] { return (this.d.prs?.() ?? []).filter((p) => p.team_id === dep.id && p.project_id === dep.project_id).sort((a, b) => b.number - a.number); }

  private prState(r: WaitRow, now: number): PrState | null {
    const hit = this.pr(r.project_id, r.pr_number!);
    if (hit) return hit.state;
    const key = `${r.project_id}#${r.pr_number}`;
    const c = this.looked.get(key) ?? { at: 0, state: null, busy: false };
    if (this.d.lookup && !c.busy && now - c.at >= LOOKUP_EVERY_MS) {
      c.at = now; c.busy = true;
      this.looked.set(key, c);
      void this.d.lookup(r.project_id!, r.pr_number!).then((s) => { c.state = s; }, (e) => log.warn(`PR 확인 실패 ${key}`, e)).finally(() => { c.busy = false; });
    }
    return c.state;
  }

  private evaluate(r: WaitRow, now: number): { status: 'waiting' | 'blocked' | 'met'; why?: string } {
    const { store } = this.d;
    if (!r.dep_team_id && r.dep_proposal_id) {
      const p = store.getProposal(r.dep_proposal_id);
      if (!p || p.status === 'rejected') return { status: 'blocked', why: st('선행 팀 제안이 거절됨') };
      const id = this.teamOfProposal(p.id);
      if (!id) return { status: 'waiting' };
      r.dep_team_id = id;
      this.set(r.id, { dep_team_id: id });
    }
    const dep = store.getTeam(r.dep_team_id);
    if (r.cond === 'done') {
      if (!dep) return { status: 'blocked', why: st('선행 팀이 없어짐') };
      if (dep.state === 'done' || kindOf(dep) === 'close') return { status: 'met' };
      if (dep.state === 'failed') return { status: 'blocked', why: st('선행 팀 실패: {error}', { error: truncate(dep.error ?? st('이유 없음'), 200) }) };
      if (dep.state === 'archived') return { status: 'blocked', why: st('선행 팀이 완료 보고 없이 보관됨') };
      return { status: 'waiting' };
    }
    if (!r.pr_number && dep) {
      const pr = this.prsOf(dep).find((p) => p.number > r.pr_after);
      if (pr) { r.pr_number = pr.number; this.set(r.id, { pr_number: pr.number }); }
    }
    if (r.pr_number) {
      const s = this.prState(r, now);
      if (s === 'MERGED') return { status: 'met' };
      if (s === 'CLOSED') return { status: 'blocked', why: st('PR #{n} 이 병합되지 않고 닫힘', { n: r.pr_number }) };
      if (s === 'NONE') return { status: 'blocked', why: st('PR #{n} 을 찾을 수 없음', { n: r.pr_number }) };
      return { status: s === null && r.status === 'blocked' ? 'blocked' : 'waiting', why: r.why };
    }
    if (!dep) return { status: 'blocked', why: st('선행 팀이 없어짐') };
    if (dep.state === 'failed') return { status: 'blocked', why: st('선행 팀 실패: {error}', { error: truncate(dep.error ?? st('이유 없음'), 200) }) };
    if (dep.state === 'archived') return { status: 'blocked', why: st('선행 팀이 PR 없이 보관됨') };
    if (ended(dep) && now - Date.parse(dep.finished_at ?? parseJson<{ asked_at?: string } | null>(dep.question, null)?.asked_at ?? nowIso()) > NO_PR_GRACE_MS) return { status: 'blocked', why: st('선행 팀이 완료했지만 PR 을 만들지 않음') };
    return { status: 'waiting' };
  }

  /** 엔진 틱마다. 서버가 꺼진 동안 바뀐 것도 여기서 잡힌다 */
  tick(now = Date.now()): void { this.check(this.rows("status IN ('waiting','blocked')"), now); }
  /** 이 팀의 상태가 바뀌었다 → 이 팀을 기다리던 팀만 바로 확인 */
  changed(depTeamId: string): void { this.check(this.rows("status IN ('waiting','blocked') AND (dep_team_id = ? OR dep_proposal_id IS NOT NULL)", depTeamId), Date.now()); }

  private check(rows: WaitRow[], now: number): void {
    const { store } = this.d;
    const moved = new Set<string>();
    for (const r of rows) {
      try {
        const waiter = store.getTeam(r.team_id);
        if (!waiter || ['done', 'failed', 'archived'].includes(waiter.state)) { this.drop(r.team_id); continue; }
        const e = this.evaluate(r, now);
        if (e.status === r.status) continue;
        const what = this.line(r);
        if (e.status === 'waiting') { this.set(r.id, { status: 'waiting', why: '' }); bus.changed('team'); continue; }
        if (e.status === 'met') {
          this.set(r.id, { status: 'met', why: '', settled_at: nowIso() });
          store.addDecision(r.team_id, 'engine', 'wait', st('선행 조건 충족 · {what}', { what }));
          store.addMessage({ team_id: r.team_id, from_label: 'PO 엔진', kind: 'engine', body: st('선행 조건 충족 · {what}', { what }) });
          moved.add(r.team_id);
          continue;
        }
        this.set(r.id, { status: 'blocked', why: e.why ?? '' });
        store.addDecision(r.team_id, 'engine', 'wait', st('선행 조건이 막힘 · {what} · {why}', { what, why: e.why ?? '' }));
        store.addMessage({ team_id: r.team_id, from_label: 'PO 엔진', kind: 'engine', body: st('선행 조건이 막힘 · {what} · {why}', { what, why: e.why ?? '' }) });
        store.addPoEvent('dep_failed', r.team_id, { wait_id: r.id, on: r.dep_team_id, on_name: this.depName(r), what, why: e.why ?? '', note: r.note });
        bus.changed('team');
      } catch (e) { log.warn(`선행 조건 확인 실패 ${r.id}`, e); }
    }
    for (const id of moved) this.advance(id);
  }

  /** 풀린 조건을 팀에 전한다: 일하는 중이면 끼워 넣고, 기다리던 팀은 남은 조건이 없을 때 이어서 시작 */
  private advance(teamId: string): void {
    const { store, orch } = this.d;
    if (orch.isRunning(teamId)) { if (this.hasNote(teamId)) orch.pushNote(teamId, this.takeNote(teamId)); return; }
    if (this.open(teamId)) { orch.refreshWait(teamId); return; }
    if (orch.continueAfterWait(teamId)) {
      const t = store.getTeam(teamId)!;
      store.addChat({ role: 'event', tone: 'info', team_id: teamId, body: st('「{name}」 기다리던 조건이 풀려 이어서 진행', { name: t.name }) });
    }
    bus.changed('team');
  }

  /** 다음 턴 앞에 붙일 알림(한 번만) — 무엇이 풀렸고 결과가 어디 있는지 */
  takeNote(teamId: string): string {
    const { store } = this.d;
    const xs = this.rows("team_id = ? AND told = 0 AND status IN ('met','cancelled')", teamId);
    if (!xs.length) return '';
    const lines = xs.map((r) => {
      this.set(r.id, { told: 1 });
      const dep = store.getTeam(r.dep_team_id);
      const todo = r.note ? `\n  기다린 이유·이어서 할 일: ${r.note}` : '';
      if (r.status === 'cancelled') return `- 기다리지 않기로 함(${r.why}): ${this.line(r)} — 그 결과가 없다고 보고 진행해라.${todo}`;
      if (r.cond === 'pr_merged') return `- 병합됨: ${this.line(r)} — 기준 브랜치를 fetch 해서 네 브랜치에 맞춘 뒤 이어라.${todo}`;
      const sum = dep ? store.summaries(dep.id, 5).find((s) => s.stage === '최종')?.body ?? '' : '';
      return `- 완료: ${this.line(r)}${dep?.branch ? ` — 그 팀 브랜치 ${dep.branch}(기준 브랜치에 아직 없으면 이 저장소에서 그 브랜치를 합쳐 쓴다)` : ''}${sum ? `\n  결과 요약: ${truncate(sum, 900)}` : ''}${todo}`;
    });
    const left = this.openRows(teamId);
    return `[플랫폼] 기다리던 다른 팀 조건이 풀렸다.\n${lines.join('\n')}${left.length ? `\n아직 기다리는 것: ${left.map((r) => this.line(r)).join(', ')} — 지금 할 수 있는 일만 하고 턴을 끝내면 다시 기다린다.` : ''}\n\n`;
  }
}

const kindOf = (t: TeamRow): string | undefined => (t.state === 'waiting_human' ? parseJson<{ kind?: string } | null>(t.question, null)?.kind : undefined);
const ended = (t: TeamRow): boolean => ['done', 'failed', 'archived'].includes(t.state) || kindOf(t) === 'close';
