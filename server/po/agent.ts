import type { OpHours } from '../opHours.ts';
import { restartGate } from '../restart/gate.ts';
import { VERSION } from '../version.ts';
import type { PoActivity, TodoBasis, TodoKind, TodoState, TurnActivity } from '../../shared/types.ts';
import { askTitle, STATE_KO, titleOf, todosOf, type OrgOrigin, type OrgRequest, type TodoArg, type TodoInput, type TodoRow, type Todos } from '../todos.ts';
import { turnSteps } from '../agents/turnSteps.ts';
import { mkdirSync } from 'node:fs';
import { createSdkMcpServer, tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { bus } from '../bus.ts';
import type { AppConfig } from '../config.ts';
import { logger } from '../log.ts';
import type { Notifier } from '../notify/index.ts';
import type { Search } from '../search/index.ts';
import type { Store, TeamRow, TeamSize } from '../store.ts';
import { Orchestrator, type TurnRunner } from '../teams/orchestrator.ts';
import { parseJson, truncate } from '../util.ts';
import { forAgent } from '../uploads.ts';
import { poPrompt } from '../agents/prompts.ts';
import { TurnHandle } from '../agents/runner.ts';
import { agentPhase } from '../agents/phase.ts';
import { bgTasks, stopBgTask } from '../agents/background.ts';
import type { TurnResult } from '../agents/runner.ts';
import type { BgTaskView } from '../../shared/types.ts';
import type { MemberPick, Priority, ProposalWait, TemplateRole, WaitCond } from '../../shared/types.ts';
import { cpus, loadavg } from 'node:os';
import { CpuMeter, cwdsOf, diagnose, listProcDetails, memPercent } from './resources.ts';
import { applyCleanup, countRemoved, formatScan, scanGit } from '../projects/gitclean.ts';
import { st } from '../i18n.ts';
import { archiveForCleanup } from '../projects/cleanwatch.ts';
import { readPatch } from '../projects/archive.ts';
import { DEFAULT_BLOCKED, DEFAULT_HEAVY, DEFAULT_ORG, pickTemplate, sizeOf } from '../store.ts';
import { assemble, checkTeam, compositionStats, leadTimes, listRoles, maxMembers, policyAt, riskAreas, splitStats, workTypeStats } from '../teams/roles.ts';
import { compositionLabel, defaultPicks, isVerify, overDefault, picksExact, REASON_MIN, wantsReview, WORK_TYPE_LABEL, type WorkType } from '../../shared/roles.ts';
import { clashes, clashText, freeTeams, prepareSplit, roomBlock, splitCfg, splitPoNote, workItems, type SplitInput } from '../split.ts';
import type { SplitView } from '../../shared/split.ts';
import { poPermitsOn } from '../teams/superPerm.ts';
import { clearFallback, leadNotify } from '../notify/route.ts';
import { atDone } from '../mcp/browser.ts';
import type { WinInfo } from '../mcp/chromeHide.ts';
import { choicesFor, choiceText, SITE_WARN, type McpApprovals, type McpRegistry, type SessionMcp } from '../mcp/index.ts';
import { estimateBasis, progressView } from '../progress.ts';
import { join } from 'node:path';
import type { AccountManager } from '../accounts.ts';
import type { TerminalManager } from '../terminals.ts';
import type { TermRun } from '../termRun.ts';
import type { Watcher, WatchSpec } from '../watch.ts';
import type { PoQueueView } from '../../shared/types.ts';
import { PoQueue } from './queue.ts';
import { costShown } from '../costShow.ts';

/** 모델이 ToolSearch 없이 바로 쓰도록 항상 로드 */
const T: typeof tool = (n, d, s, h, x) => tool(n, d, s, h, { ...x, alwaysLoad: true });


const log = logger('po');
const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });

type Job = { kind: 'events' } | { kind: 'resume'; text: string };

/** 팀 목록 한 줄에 붙이는 진행률(진행 중인 일만) */
function progLine(store: Store, t: TeamRow): string {
  const p = progressView(store, t);
  if (!p || p.done_at) return '';
  const cur = p.current != null ? p.steps[p.current]?.text : null;
  const ph = t.pause_kind === 'restart' && t.state === 'paused' ? '서버 재시작 기다림(다시 뜨면 자동으로 이어 감)' : t.pause_kind === 'login' && t.state === 'paused' ? 'AI 계정 로그인 기다림(다시 로그인하면 자동으로 이어 감)' : t.pause_kind === 'deps' && t.state === 'paused' ? '다른 팀 기다림' : { run: '일하는 중', wait: '사람 기다림', paused: '멈춤', queued: '대기열', done: '끝' }[p.phase];
  return ` · 진행 ${p.pct}%(${ph}${cur ? ` · 지금: ${truncate(cur, 60)}` : ''}${p.remaining_min != null ? ` · 남은 AI 약 ${p.remaining_min}분` : ''}${p.est_total_min != null ? ` · 전체 AI 예상 ${p.est_total_min}분` : ''} · 일한 AI ${Math.round(p.active_ms / 60000)}분${p.wait_min ? ` · 사람 기다림 ${p.wait_min}분` : ''}${p.note ? ` · ${truncate(p.note, 80)}` : ''})`;
}

/** 사람만 답할 것(명령 승인·임시 권한·예산)은 팀 알림으로 이미 사용자에게 갔다 */
const HUMAN_ONLY_NOTE = '(이건 사용자가 이미 알림 받았다. 다시 전하지 말고 "-" 로 답한다. 다른 팀과 겹치는 등 위험이 있을 때만 한두 문장.)';

const EVENT_LABEL: Record<string, string> = {
  team_reply: '팀 답변(총괄이 맡긴 일)', watch: '감시 끝', browser_done: '브라우저 일 끝남', context_big: '맥락 큼(새 세션으로 줄임)', report: '팀 보고', ask_human: '사람 확인 필요', stall: '정체', paused: '일시정지', overlap: '파일 겹침', budget: '예산 상한', error: '팀 오류', standing_down: '직속 팀 장애', forward: '다른 조직에서 전달', xorg_reply: '다른 조직 회신', permit_request: '권한 요청', expand_request: '팀 확장 요청', dep_failed: '선행 조건 막힘', todo_missed: '할 일이 팀 계획에 없음', hours_start: '운영 시간 시작', hours_soon: '운영 시간 곧 끝', hours_end: '운영 시간 끝',
};

export interface PoTools {
  listProjects(): string; listTemplates(): string; listTeams(state?: string): string; getTaskStatus(teamId?: string, detail?: boolean): string;
  findChanges(pathContains?: string, sinceHours?: number, project?: string, scope?: 'org' | 'all'): string;
  readTeamPatch(teamId: string, path?: string): string; getTimeline(fromIso?: string, toIso?: string, project?: string, scope?: 'org' | 'all'): string;
  searchRecords(q: string, project?: string, scope?: 'org' | 'all'): Promise<string>;
  forwardToOrg(org: string, message: string, todo?: TodoArg): string;
  /** 할 일: 만들기·고치기·목록·순서·장부 옮기기 */
  todoAdd(items: TodoAddItem[]): string; todoUpdate(id: number, p: TodoEdit): string; todoList(o?: { state?: TodoState | 'open'; q?: string; team_id?: string }): string; todoOrder(ids: number[]): string;
  todoImport(items: (TodoInput & { key: string; ack?: boolean })[], dry: boolean): string;
  listRoles(text?: string): string;
  /** 도중 확장: 1인 팀에 PM·QA 등을 더한다(총괄 권한 판단이 켜져 있으면 바로, 아니면 사용자 확장 카드) */
  expandTeam(teamId: string, members: MemberPick[], reason: string): string;
  proposeTeam(p: { todo?: TodoArg; project: string | null; title: string; instruction: string; brief: string; template_id?: string | null; size?: TeamSize; work_type?: WorkType; ui_heavy?: boolean; members?: MemberPick[]; reason?: string; after?: { team_id?: string; proposal_id?: string; until?: WaitCond; pr?: number; note?: string }[]; roles?: TemplateRole[]; priority: Priority; budget_usd?: number | null; note?: string; split?: SplitView }): string;
  /** 나누기 정책이 켜진 조직의 제안: 판단을 확인한 뒤 제안한다(꺼져 있으면 proposeTeam 그대로) */
  proposeSplit(p: Omit<Parameters<PoTools['proposeTeam']>[0], 'split'> & { split?: SplitInput }): Promise<string>;
  /** 고칠 파일이 진행 중인 팀·승인 전 제안과 겹치는지 */
  checkOverlap(project: string | null, files: string[]): Promise<string>;
  systemStatus(): Promise<string>;
  learn(k: { kind: 'skill' | 'note'; name: string; when_to_use?: string; body: string; source?: string }): string; recall(name: string): string; forget(name: string): string;
  createStanding(p: { todo?: TodoArg; name: string; project: string | null; template_id?: string | null; work_type?: WorkType; members?: MemberPick[]; brief: string; roles?: TemplateRole[]; check_command?: string | null; check_interval_sec?: number | null }): string;
  updateStanding(teamId: string, p: { name?: string; brief?: string; check_command?: string | null; check_interval_sec?: number | null; project?: string | null; template_id?: string; members?: MemberPick[]; cancel_members?: boolean }): Promise<string>;
  endStanding(teamId: string, reason: string): Promise<string>;
  scanGitCleanup(project: string): Promise<string>;
  terminalList(): string; terminalRead(id: string, lines?: number): string; terminalCheck(target: string, command: string): Promise<string>; terminalType(id: string, text: string): string; terminalRun(target: string, command: string, reason: string, timeoutSec?: number, detach?: boolean, money?: boolean): Promise<string>; watch(spec: WatchSpec): string; watchCancel(id: string): string;
  gitCleanup(p: { project: string; ids: string[]; discard_changes?: boolean; reason: string }): Promise<string>;
  /** 팀이 다른 팀의 완료·PR 병합을 기다리게 한다 / 기다림 취소 */
  waitForTeam(teamId: string, w: { on?: string; until?: WaitCond; pr?: number; note?: string }): string; cancelWait(teamId: string, waitId?: string): string;
  /** 만든 뒤 팀원 더하기·빼기(직속·업무 팀) */
  updateMembers(teamId: string, members: MemberPick[] | undefined, cancel?: boolean, reason?: string): string;
  finishTeam(teamId: string): string; setFinishCondition(teamId: string, condition: string, quote: string): string;
  sendToTeam(teamId: string, msg: string, as?: 'answer' | 'instruction' | 'reopen', todo?: TodoArg, why?: string): Promise<string> | string;
  /** 끝난 업무 팀(작업종료·실패)을 다시 살린다(화면 「업무팀으로 복귀」와 같은 경로) · message 가 있으면 바로 새 지시 */
  reopenTeam(teamId: string, reason: string, message?: string, todo?: TodoArg): Promise<string>; approvePermission(teamId: string, reason: string, scope: 'once' | 'task'): Promise<string>; denyPermission(teamId: string, reason: string): Promise<string>; setPriority(teamId: string, p: Priority): string; pauseTeam(teamId: string, reason: string): Promise<string>; resumeTeam(teamId: string): Promise<string>; pinTeam(teamId: string, on: boolean): string; reportProgress(doing: string, etaMin?: number | null): string; askBrowser(a: { what?: string; done_url?: string; done?: boolean }): Promise<string>; archiveTeam(teamId: string, reason: string): Promise<string>;
}

export type TodoAddItem = Omit<TodoInput, 'at' | 'ext_key' | 'auto' | 'evidence'> & { quote?: string; request?: number };
/** 총괄이 고치는 것. 끝냄에는 근거가 필요하다(팀 보고·병합된 PR·감시 성공은 서버가 확인, 사용자 확인은 quote 로) */
export interface TodoEdit {
  title?: string; how?: string; why?: string; state?: TodoState; team_id?: string | null; result?: string; area?: string; urgent?: boolean; hold?: boolean; brief?: string; basis?: TodoBasis; kind?: TodoKind; options?: string[];
  messages?: number[]; pr?: string; watch?: string; dev?: boolean; prod?: boolean; quote?: string; merge_into?: number; request?: number; prod_left?: boolean; also?: number[];
}

export class PoAgent {
  private jobs: Job[] = [];
  private running = false;
  private eventTimer: NodeJS.Timeout | null = null;
  private handle: TurnHandle | null = null;
  busy = false;
  /** 이번 턴 시작 시각(화면 「생각 중 · n분」) */
  private busySince: string | null = null;
  /** 이번 턴에 총괄이 알린 진행(report_progress) */
  private progress: { doing: string; eta_min: number | null; at: string } | null = null;
  /** 터미널(서버 index 에서 넣는다) — 총괄이 보고·읽기 전용 점검·입력만 */
  terminals: TerminalManager | null = null;
  /** 허락받고 터미널에서 실행(terminal_run) */
  termRun: TermRun | null = null;
  /** 엔진 감시(CI·배포·터미널 명령) */
  watcher: Watcher | null = null;
  /** 이번 총괄 턴에 사용자 메시지가 있는가(직속 팀 생성·종료는 사용자가 시킨 턴에만) */
  private userTurn = false;
  /** 이번 차례에 사용자에게 부탁한 브라우저 일(답을 마치면 창을 띄운다) */
  private browserAsk: { what: string; page: WinInfo; doneUrl: string | null } | null = null;
  /** 이번 턴에 받은 다른 조직 요청(이 턴에 팀에 맡기면 결과가 그 조직으로 자동 회신된다) */
  private fwds: (OrgRequest & { req: number })[] = [];
  private cancelled = false;
  /** 사용자가 생각 중에 보낸 메시지 대기열(재시작 뒤에도 유지) */
  readonly queue: PoQueue;
  /** 지금 턴에서 처리 중인 사용자 메시지(「멈추고 먼저」 때 이어서 할 일로) */
  private current: string[] = [];
  /** 지금 턴에서 처리 중인 사용자 메시지 번호(할 일의 출처) */
  private currentIds: number[] = [];
  private get todos() { return todosOf(this.deps.store); }
  /** 이번 차례에 받은 사건(조건부 종료 판단) */
  private turnEvents: { team_id: string | null; type: string }[] = [];
  private currentTexts(): string[] { return this.current; }
  /** 「멈추고 먼저」로 지금 턴을 멈추는 중 */
  private firstInterrupt = false;

  /**
   * 일하는 중인 총괄의 지금 상태(화면 「생각 중」 옆): 시작 시각 · 총괄이 알린 진행(무엇·예상 분) · 지금 단계 · 최근 행동 몇 개.
   * 총괄이 진행을 알리지 않아도 도구 호출 기록으로 무엇을 하는지 보인다.
   */
  activity(): PoActivity | null {
    if (!this.busy || !this.busySince) return null;
    const agent = this.deps.store.poAgent(this.orgId);
    const steps = agent ? turnSteps(this.deps.store, agent.id, this.busySince) : [];
    return { since: this.busySince, phase: agent ? agentPhase(agent.id) : null, progress: this.progress, step: agent?.current_step ?? null, steps: steps.slice(-20), total: steps.length };
  }

  /** 총괄 세션이 뒤에서 돌리는 작업 */
  background(): BgTaskView[] { return bgTasks(this.deps.store.poAgent(this.orgId)?.id); }
  /** 그 작업 하나만 끈다(자식 프로세스까지) */
  async stopBackground(id: string): Promise<boolean> {
    const t = this.background().find((x) => x.id === id);
    const ok = !!t && await stopBgTask(this.deps.store.poAgent(this.orgId)?.id, id);
    if (ok) this.chat({ role: 'event', body: st('뒤에서 돌던 작업을 끔 · {cmd}', { cmd: truncate(t.command ?? t.description, 160) }), tone: 'info' });
    return ok;
  }

  /**
   * 답을 마친 뒤 뒤에서 돌던 작업(테스트·빌드)이 끝나 세션이 스스로 이어서 일한다 — 「생각 중」으로 보이고, 끝나면 답을 대화에 남긴다.
   * 그동안 온 메시지·사건은 대기열에서 기다렸다가 이어서 처리된다.
   */
  private async wakeTurn(handle: TurnHandle, done: Promise<TurnResult>): Promise<void> {
    const own = !this.busy;
    const lock = !this.running;
    if (own) { this.busy = true; this.busySince = new Date().toISOString(); this.progress = null; this.handle = handle; this.turnEvents = []; }
    if (lock) this.running = true;
    bus.changed('po');
    try {
      const res = await done;
      const say = res.text.trim();
      if (own && this.cancelled) { this.cancelled = false; if (!res.answered) { this.chat({ role: 'event', body: st('사용자가 총괄 응답을 취소함'), tone: 'info' }); return; } }
      if (own && this.firstInterrupt) { this.firstInterrupt = false; return; }
      if (say && say !== '-' && (res.ok || res.answered)) this.sayBackground(say, own);
      else if (this.deps.accounts && await this.deps.accounts.judge(this.deps.accounts.current(this.poAccount()).id, res)) {
        if (!this.queue.resume()) this.queue.setResume({ text: '뒤에서 돌리던 작업이 끝났는데 AI 계정 로그인이 풀려 결과를 확인하지 못했다. 결과를 확인해 이어서 해라', doing: null, at: new Date().toISOString() });
      } else if (!res.ok && !res.interrupted) this.chat({ role: 'event', body: st('총괄 응답 실패: {err}', { err: res.error ?? res.subtype }), tone: 'warn' });
    } catch (e) { log.error('백그라운드 알림 차례 처리 실패', e); } finally {
      if (own) { this.busy = false; this.busySince = null; this.progress = null; this.handle = null; }
      if (lock) this.running = false;
      bus.changed('po');
      if (lock) void this.pump();
    }
  }
  private sayBackground(say: string, own: boolean): void {
    this.chat({ role: 'po', body: say, activity: own ? this.turnSummary() : undefined });
    void this.deps.notifier.send({ title: this.titled(st('총괄 답변')), body: truncate(say, 300), level: 'info', url: `/?org=${this.orgId}#po`, tag: `po-answer-${this.orgId}`, scope: 'po' });
  }

  /** 끝난 턴의 행동 요약(도구를 하나도 안 썼으면 없음) */
  private turnSummary(): TurnActivity | null {
    const agent = this.deps.store.poAgent(this.orgId);
    if (!agent || !this.busySince) return null;
    const steps = turnSteps(this.deps.store, agent.id, this.busySince);
    if (!steps.length) return null;
    return { count: steps.length, ms: Date.now() - Date.parse(this.busySince), steps: steps.slice(-30) };
  }

  /** 이 총괄이 맡은 조직 */
  readonly orgId: string;

  constructor(private deps: { cfg: AppConfig; store: Store; runner: TurnRunner; orch: Orchestrator; search: Search; notifier: Notifier; onGitCleaned?: () => void; accounts?: AccountManager; orgId?: string; mcp?: { reg: McpRegistry; approvals: McpApprovals } }) {
    this.orgId = deps.orgId ?? DEFAULT_ORG;
    mkdirSync(this.workDir(), { recursive: true });
    this.queue = new PoQueue(deps.store, this.orgId);
    // 서버가 다시 시작됨: 처리 중이던 메시지는 다시 대기로, 대기가 있으면 이어서 처리
    this.queue.recover();
    if (this.queue.hasQueued() || this.queue.resume()) setTimeout(() => void this.pump(), 2000);
    bus.on('po_event', () => { if (deps.store.pendingPoEvents(this.orgId).length) this.scheduleEvents(); });
    // 서버가 꺼져 있던 동안 쌓인 사건도 처리
    if (deps.store.pendingPoEvents(this.orgId).length) this.scheduleEvents();
  }

  /** 총괄 작업 폴더: 기본 조직은 예전 그대로, 나머지는 조직마다 */
  workDir(): string { return this.orgId === DEFAULT_ORG ? this.deps.cfg.poDir : join(this.deps.cfg.poDir, this.orgId); }

  private org() { return this.deps.store.getOrg(this.orgId); }
  private hours(): OpHours | null { return this.deps.orch.hours as OpHours | null; }

  /** 총괄 대화에 남기기(이 조직으로) */
  private chat(c: Parameters<Store['addChat']>[0]) { return this.deps.store.addChat({ org_id: this.orgId, ...c }); }

  /** 조직이 여러 개면 알림 제목에 조직 이름을 붙인다 */
  private titled(title: string): string {
    const { store } = this.deps;
    return store.listOrgs().length > 1 ? `[${this.org()?.name ?? ''}] ${title}` : title;
  }

  /** 이 조직의 팀인가(다른 조직 팀은 총괄이 다루지 않는다) */
  private own(teamId: string | null | undefined): boolean {
    const t = this.deps.store.getTeam(teamId);
    return !!t && (t.org_id ?? DEFAULT_ORG) === this.orgId;
  }

  /** 사용자 → 총괄(생각 중이면 대기열 · mode: 차례대로 / 지금 작업에 반영 / 멈추고 먼저) */
  say(textIn: string, mode: 'queue' | 'inject' | 'first' = 'queue'): number {
    const row = this.chat({ role: 'user', body: textIn });
    // 쉬고 있으면 방식과 상관없이 바로 처리
    this.queue.add(row.id, textIn, this.busy ? mode : 'queue');
    bus.changed('po');
    if (this.busy && mode === 'first') void this.interruptForFirst();
    void this.pump();
    return row.id;
  }

  /* ---------- 할 일 화면에서 사용자가 누른 것 ---------- */

  /** 팀이 지금 지시를 받을 수 있나 */
  private takes(teamId: string | null): boolean { const t = this.deps.store.getTeam(teamId); return !!t && this.own(teamId) && !['done', 'failed', 'archived'].includes(t.state); }
  /**
   * 지금 이 팀에 저절로 보내면 안 되는 이유(없으면 null). 끝났다는 신호가 확실할 때만 보낸다:
   * 직속 팀이 쉬는 중 · 업무 팀이 완료를 보고함 · 할 일 하나를 끝냈고 커밋 안 한 변경이 없음(gap).
   */
  autoBlock(teamId: string, urgent: boolean, now = Date.now()): string | null {
    const { store, orch } = this.deps;
    const t = store.getTeam(teamId);
    if (!t || !this.takes(teamId)) return 'gone';
    if (orch.waits?.open(teamId)) return 'wait';
    const h = this.hours();
    if (h?.closed(teamId) || (!urgent && h?.view(this.orgId).phase === 'warn')) return 'hours';
    const running = orch.isRunning(teamId) && t.state === 'running';
    const q = parseJson<{ kind?: string } | null>(t.question, null);
    if (t.question && q?.kind !== 'close') return 'ask';
    const rest = t.lifetime === 'standing' ? t.state === 'idle' : t.state === 'waiting_human' && q?.kind === 'close';
    if (orch.isPausePending(teamId) || !(running || (rest && !orch.isRunning(teamId)))) return 'paused';
    if (this.todos.failed(teamId)) return 'failed';
    if (urgent) return null;
    if (running) return now - store.getKv<number>(`todos:gap:${teamId}`, 0) < 120_000 ? null : 'busy';
    if (store.getKv(`finishcond:${teamId}`, null)) return 'finish';
    // 팀이 받고도 끝났다고 하지 않은 할 일이 있으면 끝난 것인지 알 수 없다
    if (this.todos.ofTeam(teamId, ['sent', 'doing']).length) return 'unsure';
    // 총괄이 그 팀의 보고를 읽고 이어서 시킬 틈을 준다
    if (store.pendingPoEvents(this.orgId).some((e) => e.team_id === teamId)) return 'lead';
    const end = Date.parse((store.db.prepare('SELECT done_at FROM team_progress WHERE team_id = ?').get(teamId) as { done_at: string | null } | undefined)?.done_at ?? '') || 0;
    return now - end < 60_000 || (this.busy && now - end < 300_000) ? 'settle' : null;
  }
  /** 하던 일을 끝낸 팀에 다음 할 일을 보낸다(엔진 틱). 순서는 사용자가 정한 것, 같은 영역만 최대 3개씩 묶음 */
  autoSend(zone: string, now = Date.now()): number {
    if (restartGate.hold || restartGate.booting || restartGate.planned() || zone === 'red' || !this.todos.autoOn(this.orgId)) return 0;
    const rows = this.todos.ready(this.orgId).filter((t) => t.team_id && !t.hold && !this.todos.proposed(t));
    let n = 0;
    for (const teamId of new Set(rows.map((t) => t.team_id!))) {
      const mine = rows.filter((t) => t.team_id === teamId);
      const room = 3 - this.todos.ofTeam(teamId, ['sent', 'doing']).length;
      let batch: TodoRow[] = [];
      if (room > 0 && !this.autoBlock(teamId, false, now)) batch = mine.filter((t, i) => i === 0 || (!!t.area && t.area === mine[0]!.area)).slice(0, room);
      else if (mine.some((t) => t.urgent) && !this.autoBlock(teamId, true, now)) {
        // 급한 것만 일하는 중에 끼어든다. 30분 안에 또 끼어들려면 이유가 적혀 있어야 한다
        batch = mine.filter((t) => t.urgent && (t.why.trim() || !this.cutLately(teamId, now))).slice(0, 3);
        if (batch.length && this.deps.orch.isRunning(teamId)) this.deps.store.setKv(`todos:cut:${teamId}`, now);
      }
      // 회신할 조직이 다르면 결과가 섞이므로 따로 보낸다
      const back = (t: TodoRow) => this.todos.owed(t.id)?.from ?? '';
      batch = batch.filter((t, i) => i === 0 || (!back(batch[0]!) && !back(t)));
      if (!batch.length) continue;
      this.deps.store.setKv(`todos:gap:${teamId}`, 0);
      try { this.deliver(batch, teamId, '엔진'); n += batch.length; }
      catch (e) { log.warn('할 일 자동 보내기 실패', e); for (const t of batch) this.todos.set(t, { hold: 1 }, '엔진', '자동으로 보내지 않음', e instanceof Error ? e.message : String(e)); }
    }
    return n;
  }
  /* ---------- 다른 조직이 맡긴 요청과 이 조직 일을 가르기 ---------- */

  private asRequest(e: { id: number; payload: string }): (OrgRequest & { req: number }) | null {
    const p = parseJson<Record<string, unknown>>(e.payload, {});
    return p.from ? { req: e.id, from: String(p.from), from_name: String(p.from_name ?? ''), asked: String(p.message ?? ''), at: new Date().toISOString(), ...(Array.isArray(p.todo) ? { todo: p.todo as number[] } : {}) } : null;
  }
  /** 이번 차례가 전달받은 요청 하나뿐인가(사용자 말·다른 사건이 섞이지 않음) */
  private onlyRequest() { return this.fwds.length === 1 && !this.currentIds.length && this.turnEvents.every((e) => e.type === 'forward') ? this.fwds[0]! : null; }
  /**
   * 이 일이 어느 요청의 것인가. n = 총괄이 밝힌 요청 번호(0 = 우리 일).
   * 안 밝혔으면 요청 하나만 온 차례의 지시만 그 요청으로 보고, 다른 것과 섞여 짐작할 수 없으면 묻는다.
   */
  private requestOf(n: number | undefined, kind: TodoKind | undefined, what: string): { r: OrgRequest | null } | { error: string } {
    if (n === 0) return { r: null };
    if (n) {
      const e = this.deps.store.db.prepare("SELECT id, payload FROM po_events WHERE id = ? AND org_id = ? AND type = 'forward'").get(n, this.orgId) as { id: number; payload: string } | undefined;
      const r = this.fwds.find((f) => f.req === n) ?? (e ? this.asRequest(e) : null);
      return r ? { r } : { error: `요청 번호 ${n} 이(가) 없다. 「[다른 조직에서 전달] (요청 번호 …)」의 번호를 쓰고, 우리 조직 일이면 0 을 쓴다.` };
    }
    if (!this.fwds.length || kind === 'self') return { r: null };
    const only = this.onlyRequest();
    if (only && kind !== 'defect') return { r: only };
    return { error: `「${truncate(what, 60)}」 이(가) 다른 조직이 맡긴 요청인지 우리 조직 일인지 알 수 없다. request 를 넣어 다시 부른다: ${this.fwds.map((f) => `${f.req} = 「${f.from_name}」 요청 「${truncate(titleOf(f.asked), 50)}」`).join(' · ')} · 0 = 우리 조직 일(결과를 우리 사용자에게만 알림).` };
  }
  /** 팀에 보내는 도구의 할 일: 번호를 정하고, 요청받은 일이면 표시해 결과가 그 조직으로 돌아가게 한다 */
  private resolveTodo(arg: TodoArg | undefined, o: Parameters<Todos['resolve']>[2]): ReturnType<Todos['resolve']> {
    const tags: { id: number; r: OrgRequest | null; own: boolean }[] = [];
    // 아직 회신 안 한 요청에 같은 조직이 덧붙인 것이면 두 요청의 할 일이 모두 결과를 받는다
    const joined = (r: OrgRequest | null, cur: OrgOrigin | null): OrgRequest | null => (r && cur && !cur.replied && cur.from === r.from ? { ...r, todo: [...new Set([...(cur.todo ?? []), ...(r.todo ?? [])])] } : r);
    const left: number[] = [];
    for (const id of new Set(arg?.ids ?? [])) {
      const t = this.todos.get(this.orgId, id);
      if (!t) continue; // 없는 번호는 resolve 가 알린다
      const cur = this.todos.originOf(id);
      if (arg!.request === undefined) {
        // 회신이 끝난 요청을 같은 조직이 다시 맡겼으면 새 요청의 일이 된다. 표시가 없던 것은 우리 일이다
        if (cur && this.fwds.some((f) => f.from === cur.from)) {
          const p = this.requestOf(undefined, undefined, t.title);
          if ('error' in p) { if (cur.replied) return p; continue; }
          tags.push({ id, r: joined(p.r, cur), own: !!cur.own });
        }
        else if (!cur && this.fwds.length) left.push(id);
        continue;
      }
      const p = this.requestOf(arg!.request, t.kind, t.title);
      if ('error' in p) return p;
      tags.push({ id, r: joined(p.r, cur), own: cur ? !!cur.own : true });
    }
    const adds: (OrgRequest | null)[] = [];
    for (const a of arg?.add ?? []) { const p = this.requestOf(a.request ?? arg?.request, a.kind, a.title); if ('error' in p) return p; adds.push(p.r); }
    let use = arg;
    if (!arg?.ids?.length && !adds.length) {
      const quiet = !!arg?.none?.trim() || o.auto === false;
      const p = this.requestOf(arg?.request, undefined, titleOf(o.text));
      if ('error' in p) return p;
      // 요청받은 일은 언제나 할 일로 남긴다(그래야 어느 보고가 그 결과인지 안다)
      if (p.r) use = { add: [{ title: quiet ? askTitle(p.r.asked) : titleOf(o.text) }] };
      adds.push(p.r);
    }
    const td = this.todos.resolve(this.orgId, use, o);
    if ('error' in td) return td;
    for (const x of tags) {
      if (!x.r) { this.todos.clearOrigin(x.id); continue; }
      // 끝난 일을 다시 맡았다: 새로 할 일로 되돌려, 예전 결과가 새 요청의 결과로 가지 않게 한다
      const t = this.todos.get(this.orgId, x.id)!;
      if (['done', 'check'].includes(t.state)) this.todos.set(t, { state: 'ready', hold: 1, result: '', evidence: null }, '총괄', '다시 요청받음');
      this.todos.fromOrg(x.id, x.r, { own: x.own });
    }
    const made = td.ids.slice(td.ids.length - adds.length);
    if (td.ids.length) adds.forEach((r, i) => { if (r && made[i]) this.todos.fromOrg(made[i]!, r); });
    return left.length ? { ids: td.ids, note: `${td.note} (${left.map((i) => `#${i}`).join(', ')} 은(는) 우리 조직 일로 보냈다. 다른 조직이 맡긴 요청이면 todo_update 의 request 에 요청 번호를 넣는다)` } : td;
  }
  private cutLately(teamId: string, now = Date.now()): boolean { return now - this.deps.store.getKv<number>(`todos:cut:${teamId}`, 0) < 30 * 60_000; }

  /** 할 일을 그 팀에 전한다(같은 팀 것 여러 개면 한 번에) */
  private deliver(rows: TodoRow[], teamId: string, by: string): void {
    const head = by === '엔진' ? (this.deps.orch.isRunning(teamId) && rows.some((r) => r.urgent) ? '급한 지시다. 하던 단계를 안전하게 멈추고 이것부터 한 뒤 하던 일로 돌아간다.\n\n' : '하던 일이 끝나 다음 할 일을 보낸다.\n\n') : '';
    const body = head + (rows.length === 1 ? rows[0]!.brief || rows[0]!.title : rows.map((r, i) => `${i + 1}. ${r.brief || r.title}`).join('\n\n'));
    const ids = rows.map((r) => r.id);
    this.deps.orch.message(teamId, body + this.todos.tag(this.orgId, ids), 'po', 'instruction');
    this.todos.sent(this.orgId, ids, teamId, by);
    const name = this.deps.store.getTeam(teamId)?.name ?? '';
    this.chat({ role: 'event', tone: 'info', team_id: teamId, body: st(by === '엔진' ? '다음 할 일을 「{name}」 팀에 자동으로 보냄 · {what}' : '할 일을 「{name}」 팀에 보냄 · {what}', { name, what: rows.map((r) => `#${r.id} ${truncate(r.title, 60)}`).join(' · ') }), links: [{ label: st('할 일 보기'), href: `#now/${ids[0]}` }] });
  }
  /** 할 일에 대한 사용자 말을 총괄에게(그 할 일의 출처로 이어진다) */
  private sayFor(t: TodoRow, text: string): void { this.todos.link(t.id, 'chat', this.say(text)); }

  /** 「지금 보내기」: 정해진 팀이 있으면 바로, 없으면 총괄에게 맡긴다 */
  todoSend(id: number): 'team' | 'lead' | null {
    const t = this.todos.get(this.orgId, id);
    if (!t || t.state !== 'ready') return null;
    if (t.team_id && this.takes(t.team_id)) { this.deliver([t], t.team_id, '사용자'); return 'team'; }
    this.todos.set(t, { hold: 0 }, '사용자', '지금 보내라고 함');
    this.sayFor(t, st('할 일 #{id} 「{title}」 지금 시작해줘', { id, title: t.title }));
    return 'lead';
  }
  /** 「바꾸기」·「내용 바꾸기」: 적은 내용이 새 지시로 총괄에게 */
  todoChange(id: number, text: string): boolean {
    const t = this.todos.get(this.orgId, id);
    if (!t) return false;
    this.todos.set(t, t.kind === 'self' ? { ack: 2 } : {}, '사용자', '바꾸라고 함', text);
    this.sayFor(t, st('할 일 #{id} 「{title}」 바꿔줘: {text}', { id, title: t.title, text }));
    return true;
  }
  /** 「답 필요」에 답하기 */
  todoAnswer(id: number, text: string): boolean {
    const t = this.todos.get(this.orgId, id);
    if (!t || t.state !== 'ask') return false;
    this.todos.set(t, t.team_id && this.takes(t.team_id) && t.sent_at ? { state: 'sent' } : { state: 'ready', hold: 1 }, '사용자', '답함', text);
    this.sayFor(t, st('할 일 #{id} 「{title}」 답: {text}', { id, title: t.title, text }));
    return true;
  }
  todoCancel(id: number): boolean {
    const t = this.todos.get(this.orgId, id);
    if (!t || t.state === 'done' || t.state === 'cancelled') return false;
    this.todos.set(t, { state: 'cancelled' }, '사용자');
    // 이미 팀이 받았으면 멈추게 총괄에게 말한다
    if (t.sent_at && t.state !== 'ready') this.sayFor(t, st('할 일 #{id} 「{title}」 취소해줘. 하던 팀이 있으면 멈추게 해', { id, title: t.title }));
    return true;
  }

  private pendingResume(): PoQueueView['resume'] { return this.firstInterrupt ? null : this.queue.resume(); }

  /** 대기열 단추: 지금 반영 · 먼저 · 취소 · 고치기 */
  queueAction(id: number, action: 'inject' | 'first' | 'queue' | 'cancel' | 'edit', text?: string): boolean {
    let ok: boolean;
    if (action === 'cancel') { ok = this.queue.cancel(id); if (ok) this.chat({ role: 'event', body: st('대기 중이던 메시지를 취소함'), tone: 'info' }); }
    else if (action === 'edit') ok = !!text?.trim() && this.queue.editText(id, text.trim());
    else { ok = this.queue.setMode(id, action); if (ok && action === 'first' && this.busy) void this.interruptForFirst(); }
    bus.changed('po');
    if (ok && !this.busy) void this.pump();
    return ok;
  }
  queueReorder(ids: number[]): void { this.queue.reorder(ids); bus.changed('po'); }
  /** 「멈추고 먼저」 뒤 멈췄던 일을 이어서 하지 않기 */
  skipResume(): boolean { if (!this.queue.resume()) return false; this.queue.setResume(null); this.chat({ role: 'event', body: st('멈췄던 일은 이어서 하지 않기로 함'), tone: 'info' }); bus.changed('po'); return true; }

  /** 지금 턴을 안전하게 멈추고(이어서 할 일을 남김) 먼저 처리할 메시지로 */
  private async interruptForFirst(): Promise<void> {
    if (!this.busy || !this.handle || this.firstInterrupt) return;
    if (!this.queue.resume() && this.current.length) this.queue.setResume({ text: this.current.join('\n'), doing: this.progress?.doing ?? null, at: new Date().toISOString() });
    this.firstInterrupt = true;
    await this.handle.interrupt();
  }

  /* ---------- 로그인 기다림: 총괄이 쓰는 AI 계정의 로그인이 풀리면 메시지·사건을 남겨 둔 채 턴을 시작하지 않는다 ---------- */

  /** 다시 로그인됐는지 보는 간격 */
  static LOGIN_POLL_MS = 5000;
  private loginTimer: NodeJS.Timeout | null = null;
  /** 직전 차례가 로그인 풀림으로 끊겨 같은 것을 다시 전하는 중 */
  private cut = false;
  private poAccount(): string | null { return this.org()?.po_account ?? this.deps.store.getSettings().poAccount; }
  /** 기다려야 하면 true(대화에는 한 번만 알린다) */
  private holdForLogin(): boolean {
    const key = `po:loginwait:${this.orgId}`;
    const acc = this.deps.accounts?.waitingOn(this.poAccount()) ?? null;
    const told = this.deps.store.getKv<string | null>(key, null);
    if ((acc?.id ?? null) !== told) {
      this.deps.store.setKv(key, acc?.id ?? null);
      this.chat(acc
        ? { role: 'event', tone: 'warn', body: st('AI 계정 「{name}」 로그인이 풀려 기다립니다. 다시 로그인하면 남겨 둔 메시지부터 이어서 합니다.', { name: acc.name }), links: [{ label: st('로그인하기'), href: `#settings/accounts/${acc.id}` }] }
        : { role: 'event', tone: 'good', body: st('다시 로그인되어 이어서 합니다') });
    }
    if (acc && !this.loginTimer) { this.loginTimer = setTimeout(() => { this.loginTimer = null; void this.pump(); }, PoAgent.LOGIN_POLL_MS); this.loginTimer.unref(); }
    return !!acc;
  }

  private scheduleEvents(): void {
    if (this.eventTimer) return;
    this.eventTimer = setTimeout(() => { this.eventTimer = null; if (!this.jobs.some((j) => j.kind === 'events')) this.jobs.push({ kind: 'events' }); void this.pump(); }, 3000);
  }

  private agentRow() {
    const { store } = this.deps;
    const s = store.getSettings();
    const model = this.org()?.po_model ?? s.poModel;
    let a = store.poAgent(this.orgId);
    if (!a) a = store.insertAgent({ org_id: this.orgId, team_id: null, role_key: 'po', role_name: 'PO', model, run_mode: 'session', system_prompt: '', allowed_tools: [] });
    if (a.model !== model) { store.updateAgent(a.id, { model }); a = store.poAgent(this.orgId)!; }
    return a;
  }

  /** 재시작 기다림이 풀림: 남겨 둔 메시지·사건부터 이어서 */
  poke(): void { void this.pump(); }

  private async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (this.jobs.length || this.queue.hasQueued() || this.pendingResume()) {
        if (restartGate.hold) return; // 서버 재시작을 기다리는 중: 메시지는 대기열(DB)에 남는다
        if (this.holdForLogin()) return;
        // 먼저 처리할 것이 있으면 그것만 · 아니면 대기 메시지·사건을 한 턴에 묶는다
        const first = this.queue.hasFirst();
        const resumeJob = !first && !this.queue.hasQueued() ? this.pendingResume() : null;
        const batch = first ? [] : this.jobs.splice(0);
        const users = resumeJob ? [] : this.queue.takeBatch();
        const userTexts = users.map((u) => u.text);
        if (resumeJob) {
          // 「멈추고 먼저」 뒤 멈췄던 일 자동 이어서
          this.queue.setResume(null);
          userTexts.push(`(이어서 할 일 — 사용자가 다른 메시지를 먼저 처리하라고 해서 잠시 멈췄던 일이다. 멈춘 지점부터 이어서 끝까지 해라)\n${resumeJob.text}${resumeJob.doing ? `\n멈출 때 하던 일: ${resumeJob.doing}` : ''}`);
          this.chat({ role: 'event', body: st('▶ 멈췄던 일을 이어서 합니다'), tone: 'info' });
        }
        const events = batch.some((j) => j.kind === 'events') ? this.deps.store.pendingPoEvents(this.orgId) : [];
        if (!userTexts.length && !events.length) { this.queue.finishTurn(); continue; }
        this.current = userTexts;
        this.currentIds = users.map((u) => u.id);
        bus.changed('po');
        this.cut = await this.turn(userTexts, events) === 'login';
        this.current = [];
        this.currentIds = [];
        if (this.cut) {
          // 하나도 잃지 않게 되돌린다: 메시지는 대기열 · 사건은 처리 안 됨 그대로 · 멈췄던 일도 다시
          this.queue.requeue();
          if (resumeJob && !this.queue.resume()) this.queue.setResume(resumeJob);
          this.jobs.push(...batch);
          bus.changed('po');
          continue;
        }
        this.queue.finishTurn();
        bus.changed('po');
      }
    } finally { this.running = false; }
  }

  private async turn(userTexts: string[], events: ReturnType<Store['pendingPoEvents']>): Promise<'login' | void> {
    const { store, cfg } = this.deps;
    const agent = this.agentRow();
    const projects = store.listProjects(this.orgId);
    const parts: string[] = this.cut ? ['(직전 차례가 AI 계정 로그인이 풀려 끊겼다. 아래는 그때 전한 것을 다시 전하는 것이다. 이미 한 일은 되풀이하지 마라)'] : [];
    if (events.length) {
      parts.push(events.map((e) => {
        const t = store.getTeam(e.team_id);
        const p = parseJson<Record<string, unknown>>(e.payload, {});
        if ((e.type === 'team_reply' || e.type === 'report') && typeof p.answer === 'string') {
          if (p.xorg) return `[사건] 팀 보고(다른 조직에서 온 요청 · 결과는 요청 원 조직 총괄에게 자동 회신됐고 알림도 그쪽이 한다) · 팀 ${t?.name ?? '-'} (${e.team_id ?? '-'}) · ${String(p.status ?? '')}\n팀 답(참고):\n${truncate(String(p.answer), 800)}\n(기록만 하고 "-" 로 답한다)`;
          if (p.asked_by === '사용자') return `[사건] 팀 보고(사용자가 팀 채널에서 직접 시킨 일 · 사용자는 이미 답을 받음) · 팀 ${t?.name ?? '-'} (${e.team_id ?? '-'}) · ${String(p.status ?? '')}\n팀 답(참고):\n${truncate(String(p.answer), 800)}`;
          const cond = p.awaiting_close && e.team_id ? store.getKv<{ text: string; quote: string } | null>(`finishcond:${e.team_id}`, null) : null;
          const close = cond ? `\n(업무팀이 완료를 보고했다. 사용자가 미리 정한 종료 조건이 있다: 「${cond.text}」(사용자 원문: 「${cond.quote}」). 보고 내용이 조건을 충족하면 finish_team 으로 종료하고(이번 차례에 허용됨) 사용자에게 결과와 종료를 알린다. 충족하지 않으면 무엇이 빠졌는지 send_to_team 으로 지시한다.)` : p.awaiting_close ? '\n(업무팀이 완료를 보고했고 「업무팀 작업종료」 확인을 기다린다. 결과를 사용자에게 전하고 종료해도 될지 물어라. 종료 단추는 대화와 팀 채널에 이미 있다. 사용자가 이 대화에서 종료하라고 하면 finish_team 을 쓴다. 더 할 일이 있으면 send_to_team 으로 지시한다.)' : '';
          const part = Array.isArray(p.replied) ? `\n(이 보고에는 다른 조직이 맡긴 일도 들어 있다. 다음은 그 조직에 이미 자동 회신했다: ${(p.replied as string[]).join(' / ')}. 나머지 우리 조직 일의 결과를 사용자에게 전한다)` : '';
          return `[사건] ${EVENT_LABEL[e.type]} · 팀 ${t?.name ?? '-'} (${e.team_id ?? '-'})${p.status ? ` · ${String(p.status)}` : ''}${p.asked ? `\n맡긴 일: ${String(p.asked)}` : ''}\n팀 답:\n${p.answer}${part}${close}`;
        }
        if (e.type === 'xorg_reply') return p.kind === 'deployed'
          ? `[다른 조직 회신] 「${String(p.from_name ?? '')}」 조직: 맡긴 요청이 반영됐다(자동 회신)\n요청: ${String(p.asked ?? '')}\n팀: ${String(p.team_name ?? '')} (${String(p.team_id ?? '')})\n${String(p.answer ?? '')}`
          : `[다른 조직 회신] 「${String(p.from_name ?? '')}」 조직 총괄에게 맡긴 요청의 결과(자동 회신, 사용자에게 전한다)\n요청: ${String(p.asked ?? '')}\n팀: ${String(p.team_name ?? '')} (${String(p.team_id ?? '')}) · ${String(p.status ?? '')}${p.head ? ` · 커밋 ${String(p.head)}` : ''}\n결과:\n${String(p.answer ?? '')}${p.deploy ? `\n반영: ${String(p.deploy)}` : ''}`;
        if (e.type === 'budget' || (e.type === 'ask_human' && (p.kind === 'approval' || p.kind === 'tools'))) return `[사건] ${EVENT_LABEL[e.type] ?? e.type}(사람만 답함${p.human_why ? ` — 이유: ${String(p.human_why)}` : ''}) · 팀 ${t?.name ?? '-'} (${e.team_id ?? '-'}) · ${truncate(JSON.stringify(p), 400)}\n${HUMAN_ONLY_NOTE}`;
        if (e.type === 'permit_request') return `[사건] 권한 요청(총괄이 판단 · ${String(p.until ?? '').slice(11, 16)} UTC 까지, 못 하면 사람에게) · 팀 ${t?.name ?? '-'} (${e.team_id ?? '-'})\n${p.kind === 'tools' ? `임시 권한: ${(p.tools as string[] | undefined ?? []).join(', ')}` : `명령: ${String(p.command ?? '')}`}\n팀이 든 이유: ${String(p.reason ?? '')}\n→ 맡긴 일의 범위 안이고 위험이 없으면 approve_permission, 아니면 deny_permission(둘 다 근거 필수). 애매하면 판단하지 말고 두면 5분 뒤 사람에게 간다.`;
        if (e.type === 'browser_done') return `[사건] 사용자에게 부탁한 브라우저 일이 끝난 것을 확인함(${String(p.url ?? '')}) · 창은 다시 숨겼다\n(browser_tabs(list)로 그 탭을 골라 하던 일을 이어 간다)`;
        if (e.type === 'watch') return `[사건] 감시 끝 · ${String(p.label ?? '')} · ${String(p.status ?? '')}\n${String(p.summary ?? '')}\n(사용자에게 결과를 알리고, 실패면 원인과 다음 할 일을 짧게)`;
        if (e.type === 'super_expired') return `[사건] 슈퍼 권한이 기한(${String(p.until ?? '').slice(0, 16)} UTC)이 지나 꺼졌다. ${p.permits ? '「총괄이 권한 요청 판단」은 조직 설정으로 켜져 있어 팀 권한 요청은 계속 너에게 온다(돈·위험은 사람).' : '슈퍼 권한으로 함께 켜져 있던 「총괄이 권한 요청 판단」도 꺼졌다 → 이제 팀 권한 요청은 사람에게 간다.'}\n→ 사용자에게 한 줄로 알리고, 일하는 팀이 권한 때문에 멈출 수 있으면 「설정 › 조직에서 슈퍼 권한을 다시 켤지」 묻는다(네가 켜지 않는다).`;
        if (e.type === 'expand_request') {
          const ms = (p.members as { role: string; count?: number }[] | undefined) ?? [];
          return `[사건] 팀 확장 요청(팀이 일이 커졌다고 판단) · 팀 ${t?.name ?? '-'} (${e.team_id ?? '-'})\n이유: ${String(p.reason ?? '')}\n제안 구성: ${ms.length ? ms.map((m) => `${m.role}${m.count && m.count > 1 ? `×${m.count}` : ''}`).join(', ') : '(없음 → PM+개발+QA)'}\n→ 한 명으로 안 되는 이유가 맞으면(겹치지 않는 갈래가 둘 이상 · 위험 영역에 닿음 · 다른 역할이 꼭 필요) expand_team(근거 필수). 조직이 「총괄이 권한 요청 판단」을 켰으면 바로 넓혀지고, 아니면 사용자에게 확장 카드가 간다. 지금 구성으로 충분하면 send_to_team(as: instruction)으로 이유와 함께 「지금 구성으로 계속」을 전한다.`;
        }
        if (e.type === 'todo_missed') return `[사건] 할 일이 팀 계획에 없음 · 팀 ${t?.name ?? '-'} (${e.team_id ?? '-'})\n${((p.todos as string[] | undefined) ?? []).join(' · ')}\n${p.reason ? `팀이 적은 이유: ${String(p.reason)}\n→ 이미 끝난 일이면 확인 뒤 todo_update 로 정리하고, 아니면 다른 팀에 맡기거나 「보낼 것」에 둔다(자동으로는 안 보내게 해 두었다).` : '→ 팀이 이 할 일을 하는지 확인할 수 없다. 팀 답에 이미 들어 있으면 todo_update(state: "done" 또는 "check")로, 아니면 send_to_team(todo.ids)으로 다시 전한다.'}\n(사용자에게는 정할 것이 있을 때만 말한다)`;
        if (e.type === 'dep_failed') return `[사건] 선행 조건 막힘 · 팀 ${t?.name ?? '-'} (${e.team_id ?? '-'}) 가 기다리던 「${String(p.what ?? '')}」 이(가) 풀릴 수 없게 됐다\n이유: ${String(p.why ?? '')}${p.on ? `\n선행 팀: ${String(p.on_name ?? '')} (${String(p.on)})` : ''}${p.note ? `\n기다린 이유: ${String(p.note)}` : ''}\n기다림 id: ${String(p.wait_id ?? '')}\n→ 팀은 계속 기다린다. 하나를 고른다: 선행 팀을 다시 살리기(reopen_team · 다시 완료되면 저절로 풀림) / 다른 팀·PR 을 기다리게 바꾸기(cancel_wait 뒤 wait_for_team) / 기다리지 않고 진행(cancel_wait) / 기다리던 팀도 정리. 네 판단으로 정할 수 없으면 사용자에게 짧게 묻는다.`;
        if (e.type === 'hours_start') {
          const xs = (v: unknown) => ((v as string[] | undefined) ?? []);
          return `[사건] 운영 시간 시작${p.manual ? '(사용자가 수동으로 켬)' : ''}${Number(p.late) > 2 ? `(${String(p.late)}분 늦게 확인 — 맥 잠자기·서버 재시작)` : ''} · ${String(p.end)} 까지\n다시 켠 팀(대기열 → 자리 나는 대로 이어서 일함): ${xs(p.resumed).join(', ') || '없음'}\n직접 멈춘 팀(켜지 않음): ${xs(p.held).join(', ') || '없음'}\n시간 밖에 받아 둔 지시·점검: ${String(p.replayed ?? 0)}건 처리함\n→ 지난 마감 때 남은 일과 지금 팀 상태를 보고, 이어서 할 일이 있는 팀에 맡긴다. 직접 멈춘 팀은 사용자가 시키지 않으면 켜지 않는다. 할 일이 없으면 한 줄로 끝낸다.`;
        }
        if (e.type === 'hours_soon') return `[사건] 약 ${String(p.minutes)}분 뒤(${String(p.end)}) 운영 시간이 끝난다. 끝난 뒤 ${String(p.grace)}분 유예 뒤 팀이 멈춘다.\n일하는 팀(마감 알림을 이미 받음): ${((p.running as string[] | undefined) ?? []).join(', ') || '없음'}\n→ 새 일을 맡기지 말고 새 팀을 제안하지 않는다. 오늘 안에 꼭 끝낼 것이 있을 때만 사용자에게 연장(화면의 「몇 시까지」)을 한 줄로 묻는다.`;
        if (e.type === 'hours_end') {
          const pr = (p.procs as string[] | undefined) ?? [];
          return `[사건] 운영 시간 끝(${String(p.ended)}) · 다음 시작 ${String(p.next)}\n팀 상태:\n${((p.teams as string[] | undefined) ?? []).map((x) => `- ${x}`).join('\n') || '- 없음'}\n남은 백그라운드 프로세스: ${pr.length ? `\n${pr.slice(0, 30).map((x) => `- ${x}`).join('\n')}${p.mode === 'clean' ? '' : '\n(설정이 「알리기만」이라 끄지 않았다)'}` : '없음'}\n→ 사용자에게 오늘 한 일·남은 일${pr.length ? '·남은 프로세스' : ''}를 짧게 정리해 알린다. 프로세스를 직접 끄지 않는다. 팀을 다시 켜지 않는다.`;
        }
        if (e.type === 'super_soon') return `[사건] 슈퍼 권한이 약 ${String(p.minutes ?? '')}분 뒤(${String(p.until ?? '').slice(0, 16)} UTC) 꺼진다. 일하는 팀이 있으면 사용자에게 한 줄로 알리고 기한을 늘릴지 묻는다(맥·휴대폰의 설정 › 조직이나 만료 알림에서 사용자가 직접 · 네가 켜거나 늘리지 않는다).`;
        if (e.type === 'forward') return `[다른 조직에서 전달] (요청 번호 ${e.id}) ${String(p.from_name ?? '')} 총괄(사용자 지시로 전달):\n${String(p.message ?? '')}`;
        return `[사건] ${EVENT_LABEL[e.type] ?? e.type} · 팀 ${t?.name ?? '-'} (${e.team_id ?? '-'}) · ${truncate(JSON.stringify(p), 400)}`;
      }).join('\n'));
    }
    const hoursLine = this.hours()?.poLine(this.orgId);
    if (hoursLine) parts.push(hoursLine);
    const todoNote = this.todos.poNote(this.orgId);
    if (todoNote) parts.push(todoNote.text);
    if (userTexts.length) parts.push(`사용자: ${userTexts.map((t) => forAgent(cfg, t)).join('\n사용자: ')}`);
    if (this.currentIds.length > 1) parts.push(`(위 사용자 메시지 번호 — 할 일의 messages 에 쓴다: ${this.currentIds.map((id, i) => `${id} 「${truncate(titleOf(userTexts[i] ?? ''), 30)}」`).join(' · ')})`);
    const prompt = parts.join('\n\n');
    const org = this.org();
    const orgs = store.listOrgs();
    const splitNote = splitPoNote(splitCfg(store, this.orgId));
    const orgNote = orgs.length > 1 ? `\n\n## 조직\n너는 조직 「${org?.name ?? ''}」의 총괄이다. 이 조직의 프로젝트·팀·기록·기억만 다룬다. 다른 조직(${orgs.filter((o) => o.id !== this.orgId).map((o) => o.name).join(', ')})의 일은 모르고 다루지 않는다. 사용자가 다른 조직 총괄에게 전하라고 명시했을 때만 forward_to_org 를 쓴다. 기록 검색은 기본으로 이 조직 범위이고, 사용자가 「전체에서」 찾으라고 하면 scope: all 을 쓴다.` : '';
    const prompted = poPrompt(projects, store.listKnowledge(this.orgId)) + orgNote + splitNote + (org?.po_brief?.trim() ? `\n\n## 총괄 지시서(이 조직)\n${org.po_brief.trim()}` : '');
    if (agent.system_prompt !== prompted) store.updateAgent(agent.id, { system_prompt: prompted });
    const impl = this.tools();
    this.userTurn = userTexts.length > 0;
    this.turnEvents = events.map((e) => ({ team_id: e.team_id, type: e.type }));
    this.fwds = events.filter((e) => e.type === 'forward').map((e) => this.asRequest(e)).filter((x) => !!x);
    this.busy = true;
    this.busySince = new Date().toISOString();
    this.progress = null;
    bus.changed('po');
    const handle = new TurnHandle();
    this.handle = handle;
    try {
      const bound = this.deps.accounts?.bind(agent.id, this.poAccount());
      if (bound?.blocked) return 'login';
      const resume = bound?.reset ? null : agent.session_id;
      // 외부 연결: 조직이 켜고 「총괄도 사용」인 것만. 읽기는 바로, 쓰기는 매번 사용자 허락(카드)
      const ext = this.deps.mcp ? await this.deps.mcp.reg.forSession({ orgId: this.orgId, teamId: null, who: 'po' }, () => 'write', bound?.account.id).catch(() => null) : null;
      const hasExt = !!ext && (Object.keys(ext.servers).length > 0 || !!ext.artifacts);
      const extNote = hasExt && ext ? `${ext.note}\n- 총괄은 기본으로 읽기만 한다. 쓰기(보내기·만들기·고치기)는 할 때마다 사용자 허락 카드가 뜬다. 쓰기가 많은 일은 팀에 맡긴다.` : '';
      const res = await this.deps.runner.runTurn({
        agent: store.poAgent(this.orgId)!, team: null, prompt: resume ? prompt : this.bootstrap() + prompt, cwd: this.workDir(), systemAppend: prompted + extNote,
        ...(ext?.artifacts ? { claudeArtifacts: true } : {}),
        ...(ext && hasExt ? { mcpGate: (tool: string, input: unknown, signal: AbortSignal) => this.gateExternal(ext, tool, input, signal), ...(ext.after ? { mcpAfter: ext.after } : {}) } : {}),
        allowedTools: ['Read', 'Glob', 'Grep', 'Bash', 'WebFetch', 'WebSearch', ...PO_TOOL_NAMES, ...(splitCfg(store, this.orgId).on ? ['mcp__hivelane__check_overlap'] : []), ...(ext?.allowed ?? [])], additionalDirectories: [...projects.map((p) => p.path), cfg.uploadsDir], writableRoots: [this.workDir()],
        blockedPatterns: [...PO_GIT_BLOCKED, ...PO_BLOCKED], heavyPatterns: DEFAULT_HEAVY,
        mcpServers: { hivelane: poMcpServer(impl, { split: splitCfg(store, this.orgId).on }), ...(ext?.servers ?? {}) }, toolsImpl: impl, settingSources: [], resume, env: bound?.env, label: 'PO', priority: 'urgent', standing: true,
        // 답이 끝났으면 뒤에서 도는 작업(서버·테스트)을 기다리지 않는다 — 끝나면 스스로 이어서 답한다
        linger: () => true,
        onWake: (h, done) => void this.wakeTurn(h, done),
        onAside: (t) => this.sayBackground(t, false),
        // 「지금 작업에 반영」: 다음 도구 경계에 사용자 직접 지시로 끼워 전달
        injectContext: () => {
          const xs = this.queue.takeInject();
          if (!xs.length) return null;
          this.currentIds.push(...xs.map((x) => x.id));
          bus.changed('po');
          return `사용자 직접 지시(진행 중 추가 — 멈추지 말고 지금 작업에 반영해 계속하라):\n${xs.map((x) => `- ${forAgent(cfg, x.text)}`).join('\n')}`;
        },
      }, handle);
      if (this.firstInterrupt) {
        this.firstInterrupt = false;
        const r = this.queue.resume();
        this.chat({ role: 'event', body: st('⏸ 먼저 처리할 메시지가 있어 지금 하던 일을 잠시 멈춤{rest}', { rest: r ? ` · ${st('끝나면 이어서 합니다')}` : '' }), tone: 'info' });
        return;
      }
      if (this.cancelled) {
        this.cancelled = false;
        // 최종 답을 이미 냈는데(마무리만 기다리던 중) 취소했으면 그 답은 대화에 남긴다(유실 방지)
        const done = res.answered && res.text.trim() && res.text.trim() !== '-';
        if (done) { store.markPoEventsHandled(events.map((e) => e.id)); this.chat({ role: 'po', body: res.text.trim(), activity: this.turnSummary() }); }
        else this.chat({ role: 'event', body: st('사용자가 총괄 응답을 취소함'), tone: 'info' });
        return;
      }
      if (bound && await this.deps.accounts!.judge(bound.account.id, res)) return 'login';
      if (res.ok) { store.markPoEventsHandled(events.map((e) => e.id)); todoNote?.commit(); }
      // 뒤에서 도는 작업이 있으면 그 세션을 계속 쓴다(새 세션으로 바꾸면 작업이 꺼진다)
      if (res.contextTokens > store.getSettings().contextLimitTokens && !this.background().length) {
        store.updateAgent(agent.id, { session_id: null });
        log.info(`총괄 맥락 ${Math.round(res.contextTokens / 1000)}k → 다음 턴 새 세션`);
      }
      const say = res.text.trim();
      this.deps.mcp?.reg.browser?.replied(this.orgId, 'po', say);
      this.showBrowserAsk();
      // 팀이 보낸 답(총괄이 맡긴 일의 결과·업무 완료)은 사용자에게 반드시 전해져야 한다
      // 사용자가 팀 채널에서 직접 시킨 일의 완료 보고는 사용자가 이미 받았으니 제외
      const replies = events.filter((e) => e.type === 'team_reply' || e.type === 'xorg_reply' || (e.type === 'report' && parseJson<Record<string, unknown>>(e.payload, {}).asked_by !== '사용자'));
      const spoke = res.ok && !!say && say !== '-';
      // 지시한 쪽이 알린다: 다른 조직 요청의 결과(xorg)는 요청 원 조직 총괄이 알리므로 여기선 알림 없이 기록만
      const notifyReplies = replies.filter((e) => !parseJson<Record<string, unknown>>(e.payload, {}).xorg);
      const one = new Set(notifyReplies.map((e) => e.team_id).filter(Boolean));
      const leadUrl = one.size === 1 && !userTexts.length ? `/?org=${this.orgId}#team-${[...one][0]}` : `/?org=${this.orgId}#po`;
      if (!res.ok) this.chat({ role: 'event', body: st('총괄 응답 실패: {err}', { err: res.error ?? res.subtype }), tone: 'warn' });
      if (spoke) {
        const links = replies.filter((e) => e.team_id).map((e) => ({ label: st('{name} 채널', { name: store.getTeam(e.team_id)?.name ?? st('팀') }), href: `#team-${e.team_id}` }));
        this.chat({ role: 'po', body: say, links: links.length ? links : undefined, activity: this.turnSummary() });
        if (userTexts.length || notifyReplies.length) {
          void this.deps.notifier.send({ title: this.titled(notifyReplies.length && !userTexts.length ? st('총괄 · 팀 답변 전달') : st('총괄 답변')), body: truncate(say, 300), level: 'info', url: leadUrl, tag: `po-answer-${this.orgId}`, scope: 'po' });
          clearFallback(store, notifyReplies.map((e) => e.team_id));
        }
      } else {
        // 총괄이 말하지 않았거나 실패했어도 팀 답은 그대로 전한다
        for (const e of replies) {
          const p = parseJson<Record<string, unknown>>(e.payload, {});
          if (typeof p.answer !== 'string') continue;
          const t = store.getTeam(e.team_id);
          this.chat({ role: 'po', body: `**${st('「{name}」 답변이 왔습니다', { name: t?.name ?? st('팀') })}**\n\n${truncate(p.answer, 1500)}`, links: e.team_id ? [{ label: st('팀 채널 열기'), href: `#team-${e.team_id}` }] : undefined, team_id: e.team_id });
          if (p.xorg) continue;
          void this.deps.notifier.send({ title: this.titled(st('총괄 · {name} 답변 전달', { name: t?.name ?? st('팀') })), body: truncate(p.answer, 300), level: 'info', url: e.team_id ? `/?org=${this.orgId}#team-${e.team_id}` : `/?org=${this.orgId}#po`, tag: `po-answer-${this.orgId}`, scope: 'po' });
          clearFallback(store, [e.team_id]);
        }
        // 이미 전했으니 다시 처리하지 않는다(실패로 남은 다른 사건은 다음 턴에)
        store.markPoEventsHandled(replies.map((e) => e.id));
      }
      // 팀 결과가 사용자에게 전해졌다 → 그 팀이 끝낸 할 일은 끝남
      this.todos.relayed(replies.map((e) => e.team_id));
      this.todos.xorgRelayed(this.orgId, replies.filter((e) => e.type === 'xorg_reply').map((e) => parseJson<Record<string, unknown>>(e.payload, {})));
      if (!res.ok && agent.session_id && /session|resume/i.test(res.error ?? '')) store.updateAgent(agent.id, { session_id: null });
    } catch (e) {
      log.error('PO 턴 실패', e);
      this.chat({ role: 'event', body: st('총괄 오류: {err}', { err: e instanceof Error ? e.message : String(e) }), tone: 'warn' });
    } finally {
      this.busy = false;
      this.busySince = null;
      this.progress = null;
      this.userTurn = false;
      this.fwds = [];
      this.handle = null;
      bus.changed('po');
    }
  }

  async stop(): Promise<void> { await this.handle?.interrupt(); }

  /** 사용자에게 부탁한 브라우저 일: 창을 띄우고 대화에 「창 열기 · 다 했어요」 카드를 남긴다 */
  private showBrowserAsk(): void {
    const a = this.browserAsk;
    this.browserAsk = null;
    const hub = this.deps.mcp?.reg.browser;
    if (!a || !hub) return;
    const h = hub.askHeld(this.orgId, 'po', { page: a.page, doneUrl: a.doneUrl, auto: true });
    this.chat({ role: 'event', tone: 'warn', body: `${st('맥에서 직접 할 일')}: ${a.what}\n${st('맥에 창을 띄웁니다. 닫았으면 「창 열기」로 다시 여세요.')}`, links: [{ label: st('창 열기'), href: `action:browser:${this.orgId}:${h.id}:show` }, { label: st('다 했어요'), href: `action:browser:${this.orgId}:${h.id}:done` }] });
    leadNotify(this.deps.store, this.deps.notifier, this.orgId, { title: st('맥에서 직접 할 일'), body: a.what, level: 'crit', url: `/?org=${this.orgId}#po`, tag: `browser-${this.orgId}` });
  }

  /** 총괄의 외부 연결 쓰기: 매번 사용자 허락(총괄 대화의 카드) */
  private async gateExternal(ext: SessionMcp, tool: string, input: unknown, signal: AbortSignal): Promise<{ allow: true } | { allow: false; reason: string }> {
    const wait = await ext.before?.(tool, signal, input);
    if (wait) return { allow: false, reason: wait };
    const g = ext.gate(tool, input);
    if (!('ask' in g)) return g.allow ? { allow: true } : { allow: false, reason: g.reason };
    const shot = g.ask.shot ? await g.ask.shot().catch(() => null) : null;
    const pend = this.deps.mcp!.approvals.wait({ orgId: this.orgId, teamId: null, who: 'po' }, { ...g.ask, preview: shot ? `${g.ask.preview}\n[shot] ${shot}` : g.ask.preview }, signal);
    this.chat({
      role: 'event', tone: 'warn',
      body: st('총괄이 외부 연결 「{label}」에서 `{tool}` 을(를) 실행하려 합니다{danger}. 허락할까요?\n\n{preview}', { label: g.ask.label, tool: g.ask.tool, danger: g.ask.cls === 'danger' ? st(' (위험 항목)') : '', preview: '```\n' + g.ask.preview + '\n```' }) + (g.ask.site ? `\n\n${st('이 사이트 모두 허락')}: ${st(SITE_WARN)}` : ''),
      links: [...choicesFor(g.ask.cls, g.ask.site).map((c) => ({ label: choiceText(c, g.ask.site), href: `action:mcp:${pend.id}:${c}` })), ...(shot ? [{ label: st('지금 화면 보기'), href: `/api/mcp/browser/${encodeURIComponent(this.orgId)}/shots/${shot}` }] : [])],
    });
    leadNotify(this.deps.store, this.deps.notifier, this.orgId, { title: st('외부 연결 승인 필요'), body: `${g.ask.label} · ${g.ask.tool}`, level: 'crit', url: `/?org=${this.orgId}#po`, tag: `mcp-${this.orgId}` });
    const choice = await pend.done;
    this.chat({ role: 'event', tone: choice === 'deny' ? 'warn' : 'good', body: choice === 'deny' ? st('거절함 · {label} · {tool}', { label: g.ask.label, tool: g.ask.tool }) : st('허락함 · {label} · {tool}', { label: g.ask.label, tool: g.ask.tool }) });
    return choice === 'deny' ? { allow: false, reason: st('사용자가 거절했습니다: {label} · {tool}', { label: g.ask.label, tool: g.ask.tool }) } : { allow: true };
  }

  /**
   * 조직 나누기 때: 지금 총괄 세션에 「진행 중인 일·미결·약속」 요약을 받아 두고 세션을 끝낸다(다음 턴은 요약 + 새 세션).
   * 세션이 없거나 실패하면 null(부르는 쪽이 DB 현황으로 대신한다). 도구는 쓰지 않는다.
   */
  async handoffSummary(): Promise<string | null> {
    const { store, cfg } = this.deps;
    const agent = this.agentRow();
    if (!agent.session_id || this.busy) return null;
    const handle = new TurnHandle();
    try {
      const bound = this.deps.accounts?.bind(agent.id, this.poAccount());
      if (bound?.reset || bound?.blocked) return null;
      const res = await this.deps.runner.runTurn({
        agent, team: null, cwd: this.workDir(), systemAppend: agent.system_prompt, allowedTools: [], additionalDirectories: [cfg.uploadsDir], writableRoots: [this.workDir()],
        blockedPatterns: [...PO_GIT_BLOCKED, ...PO_BLOCKED], heavyPatterns: DEFAULT_HEAVY, settingSources: [], resume: agent.session_id, env: bound?.env, label: 'PO', priority: 'urgent', standing: true, linger: () => true,
        prompt: `Hivelane 이 「조직」으로 나뉜다. 이 대화는 여기서 끝나고, 다음부터는 아래 요약만 가지고 새 세션으로 이어 간다. 도구를 쓰지 말고, 지금까지의 대화에서 다음을 빠짐없이 마크다운으로 정리해라(각 항목에 팀 id·프로젝트·날짜를 붙인다):
1. 진행 중인 일(누가 무엇을, 어디까지)
2. 미결 사항·사용자 결정 대기·약속한 후속 조치
3. 사용자가 정한 규칙·선호(아직 learn 으로 저장하지 않은 것)
4. 최근 끝난 중요한 일과 결과
요약만 답한다.`,
      }, handle);
      if (!res.ok || !res.text.trim()) return null;
      return res.text.trim();
    } catch (e) {
      log.warn('조직 나누기 요약 실패', e);
      return null;
    }
  }

  /** 세션을 끝내 다음 턴을 새 세션으로 */
  resetSession(): void { const a = this.deps.store.poAgent(this.orgId); if (a) { this.deps.store.updateAgent(a.id, { session_id: null }); void this.deps.runner.closeLive?.(a.id); } }

  /** DB 로 만드는 현황 요약(대화 요약을 못 받았을 때) */
  dbDigest(): string { return this.bootstrap(); }

  /** 사용자가 진행 중인 총괄 응답을 취소: 대기 중인 메시지도 버린다. 돌고 있지 않으면 false. */
  async cancel(): Promise<boolean> {
    const had = this.busy || this.queue.hasQueued();
    this.queue.cancelAll();
    bus.changed('po');
    if (!this.handle) return had;
    this.cancelled = true;
    await this.handle.interrupt();
    return true;
  }

  /** 새 세션 시작 때 DB 에서 읽어 주는 현황 요약. */
  private bootstrap(): string {
    const { store } = this.deps;
    const active = store.listTeams("state IN ('queued','running','paused','waiting_human','idle','down','reviving')", this.orgId);
    const recent = store.listTeams("state IN ('done','failed')", this.orgId).slice(0, 10);
    const chat = store.chat(12, undefined, this.orgId).map((c) => `${c.role}: ${truncate(c.body, 200)}`).join('\n');
    // 조직 나누기 때 만든 이전 총괄 대화 요약(진행 중인 일·미결)
    const handoff = store.getKv<{ text: string; at: string } | null>(`org_handoff:${this.orgId}`, null);
    return `${handoff ? `## 이전 총괄 대화 요약(${handoff.at} 조직 나누기 때 만듦)\n${handoff.text}\n\n` : ''}## 현재 현황 (DB에서 읽음, 새 세션)
진행 중 팀:
${active.map((t) => `- ${t.id} ${t.name} · ${t.state} · ${t.lifetime === 'standing' ? '직속' : '업무'} · 우선순위 ${t.priority}`).join('\n') || '- 없음'}
최근 끝난 팀:
${recent.map((t) => `- ${t.id} ${t.name} · ${t.state} · ${t.finished_at ?? ''}`).join('\n') || '- 없음'}
최근 대화:
${chat}

`;
  }

  /** 구성 바꾸기 실행 + 무엇이 바뀌는지 글(직속·업무 팀 공용) */
  private applyMembers(teamId: string, members: MemberPick[]): string {
    const { store, orch } = this.deps;
    const t = store.getTeam(teamId)!;
    const { status, plan } = orch.setMembers(teamId, members, '총괄');
    if (status === 'same') return `이미 그 구성이다: ${memberText(plan.roles)}`;
    const names = (l: TemplateRole[]) => l.map((r) => `${r.name}(${r.key})`).join(', ') || '없음';
    const diff = `추가: ${names(plan.added)}\n제거: ${names(plan.removed)}\n유지: ${names(plan.kept)}${plan.changed.length ? `\n덧붙임·역할 바뀜: ${plan.changed.join(', ')}` : ''}\n바꾼 뒤 구성: ${memberText(plan.roles)}`;
    if (status === 'applied') this.chat({ role: 'event', tone: 'info', team_id: teamId, body: st('「{name}」 팀 구성 변경 · {roles}', { name: t.name, roles: compositionLabel(plan.roles) }) });
    if (status === 'queued') return t.lifetime === 'task'
      ? `예약했다: 팀이 일하는 중이라 PM 의 지금 턴이 끝나는 대로 바꾸고 이어서 일한다(취소: update_team_members 에 cancel: true).\n${diff}`
      : `예약했다: 팀이 일하는 중이라 이번 일을 마치고 대기로 돌아가면 바꾼다(취소: update_standing_team 에 cancel_members: true).\n${diff}`;
    return `구성을 바꿨다. 같은 팀·PM 대화·작업 폴더·브랜치 그대로이고, PM 에게는 다음 ${t.lifetime === 'task' ? '턴' : '지시'} 때 알린다.\n${diff}`;
  }

  tools(): PoTools {
    const { store, orch, search, cfg } = this.deps;
    const teamLine = (t: TeamRow) => `- ${t.id} 「${t.name}」 ${t.state}${t.paused_reason ? `(${t.paused_reason})` : ''} · ${t.lifetime === 'standing' ? '직속' : '업무'} · ${store.getProject(t.project_id)?.name ?? '-'} · 우선순위 ${t.priority}${t.pinned ? '·고정' : ''} · 단계 ${['기획', '구현', '검사', '보고', '끝'][t.stage]}${costShown() ? ` · $${t.cost_usd.toFixed(2)}` : ''}${progLine(store, t)}`;
    const org = this.orgId;
    // 이 조직 프로젝트만 찾는다
    const projectId = (name?: string | null) => { if (!name) return null; const p = store.findProjectByName(name); return p && (p.org_id ?? DEFAULT_ORG) === org ? p.id : null; };
    const OTHER = '다른 조직의 팀이라 다룰 수 없다(이 조직 팀만 다룬다).';
    /** 「전체에서」는 사용자가 이번 대화에서 말했을 때만 */
    const wide = (scope?: 'org' | 'all') => scope === 'all' && this.userTurn;
    return {
      listProjects: () => store.listProjects(org).map((p) => `- ${p.id} ${p.name} · ${p.path} · 기준 ${p.base_ref} · 의존성 ${p.deps_strategy}`).join('\n') || '등록된 프로젝트가 없다.',
      listRoles: (q) => {
        const roles = listRoles(store).map((r) => `- ${r.key} ${r.name}: ${r.description} · 권한 ${r.tools} · ${r.model}/${r.mode}${r.verify ? ' · 검증 역할' : ''}`);
        const stats = compositionStats(store, org).slice(0, 8).map((x) => `- ${x.label}: 중앙값 ${x.median_min}분(${x.n}건)`);
        const byType = workTypeStats(store, org).map((x) => `- ${WORK_TYPE_LABEL[x.work_type as WorkType] ?? x.work_type} · ${x.solo ? '1인' : '다인'}: 중앙값 ${x.median_min}분(${x.n}건)`);
        // 나누기 정책을 켠 적이 있을 때만(기록이 없으면 아무것도 덧붙이지 않는다)
        const MODE = { none: '안 나눔', members: '한 팀 안에서 나눔', teams: '팀으로 나눔' } as const;
        const split = splitStats(store, org).map((x) => `- ${x.work_type ? WORK_TYPE_LABEL[x.work_type as WorkType] ?? x.work_type : '종류 없음'} · ${MODE[x.mode] ?? x.mode}${x.mode === 'none' ? '' : `(${x.ways}갈래)`}: 중앙값 ${x.median_min}분(${x.n}건)${x.tool_pct == null ? '' : ` · 시험·빌드 등 도구 실행 ${x.tool_pct}%, 줄 대기 ${x.queue_pct}%`}`);
        const similar = q ? estimateBasis(store, org, q) : null;
        const tri = (name: string, v: [number, number, number] | null) => (v ? ` · ${name} ${v[0]}/${v[1]}분(${v[2]}건)` : '');
        const lead = leadTimes(store, org);
        const leadOf = (after: boolean) => lead.filter((x) => x.after === after).slice(0, 8).map((x) => `- ${x.roles}(${x.n}건)${tri('AI', x.ai)}${tri('지시→보고', x.report)}${tri('지시→병합', x.merge)}${tri('지시→운영', x.prod)}${tri('카드→끝', x.card)}`);
        const [now, old] = [leadOf(true), leadOf(false)];
        return [`## 역할 목록(팀원 상한 ${maxMembers(store)}명, PM 포함)`, ...roles,
          '', `## 기본 구성\n- 모든 작업 종류(ui·simple·modify·major·new) → 1인. major·new 는 끝에 독립 검토 1회(서버가 챙김)\n- 위험 영역(운영·결제·DB 마이그레이션·인프라·보안) → PM+개발+QA, 검증 역할 필수\n- 이보다 큰 구성은 구체적인 reason 이 있어야 한다. 독립된 기능이 여러 개면 1인 팀 여러 개`,
          '', '## 구성별 실측(이 조직 최근 일 · AI 분 · 일의 크기가 달라 단순 비교는 안 된다)', ...(stats.length ? stats : ['- (아직 기록 없음)']),
          '', '## 작업 종류별 실측(1인/다인 · 기준 점검용)', ...(byType.length ? byType : ['- (아직 기록 없음)']),
          '', `## 지시부터 끝까지(중앙값/p80 · 최근 60일 · 사람 기다림 포함 · 값이 없으면 잰 기록이 없음)`, `### 새 기준(1인 + 독립 검토) 뒤 — ${policyAt(store) ?? '-'} 부터`, ...(now.length ? now : ['- (아직 기록 없음)']), '### 그 전', ...(old.length ? old : ['- (기록 없음)']),
          ...(split.length ? ['', '## 나누기 효과 실측(도구 실행·줄 대기는 나눠도 줄지 않는다)', ...split] : []),
          ...(similar ? ['', similar] : []),
          ...(q ? ['', `## 이 지시에서 찾은 위험 영역: ${riskAreas(q).join('·') || '없음'}${riskAreas(q).length ? ' → 검증 역할 필수' : ''}`] : [])].join('\n');
      },
      listTemplates: () => store.listTemplates().map((t) => `- ${t.id} ${t.name}: ${t.description} · ${t.roles.map((r) => `${r.key}(${r.name}/${r.model}/${r.mode})`).join(', ')}`).join('\n'),
      listTeams: (state) => store.listTeams(state ? `state = '${state.replace(/'/g, '')}'` : "state != 'archived'", org).slice(0, 60).map(teamLine).join('\n') || '팀이 없다.',
      getTaskStatus: (teamId, detail) => {
        if (!teamId) return store.listTeams("state IN ('queued','running','paused','waiting_human','idle','down','reviving')", org).map(teamLine).join('\n') || '진행 중 팀이 없다.';
        if (!this.own(teamId)) return OTHER;
        const d = store.teamDetail(teamId);
        if (!d) return '없는 팀이다.';
        const req = d.team.members_pending;
        return `${taskStatusText(store.getTeam(teamId)!, d, !!detail, teamLine)}\n\n구성: ${memberText(orch.rolesOf(teamId))}${req ? `\n예약된 구성 변경(다음 대기 때 적용): ${req.picks.map((p) => `${p.role}×${p.count ?? 1}`).join(' + ')}` : ''}`;
      },
      readTeamPatch: (teamId, path) => {
        if (!this.own(teamId)) return OTHER;
        const pth = store.teamPatch(teamId);
        if (!pth) return store.getTeam(teamId)?.worktree_path ? '아직 worktree 가 있다. 팀 상세의 diff 나 find_changes 를 쓴다.' : '남겨 둔 패치가 없다(변경이 없었거나 패치 보관 전에 정리됨).';
        return readPatch(pth, path, 30_000) || '그 파일의 변경이 패치에 없다.';
      },
      findChanges: (pathContains, sinceHours, project, scope) => {
        const pid = projectId(project);
        const o = wide(scope) ? null : org;
        const rows = store.db.prepare(`SELECT f.path, f.change_type, f.lines_added, f.lines_removed, f.created_at, t.id team_id, t.name, t.state FROM file_changes f JOIN teams t ON t.id = f.team_id
          WHERE (? IS NULL OR f.path LIKE ?) AND (? IS NULL OR f.created_at >= strftime('%Y-%m-%dT%H:%M:%SZ', 'now', ?)) AND (? IS NULL OR f.project_id = ?) AND (? IS NULL OR f.org_id = ?) ORDER BY f.created_at DESC LIMIT 80`)
          .all(pathContains ?? null, `%${pathContains ?? ''}%`, sinceHours ?? null, `-${sinceHours ?? 0} hours`, pid, pid, o, o) as { path: string; change_type: string; lines_added: number; lines_removed: number; created_at: string; team_id: string; name: string; state: string }[];
        return rows.map((r) => `- ${r.path} (${r.path.endsWith('/') ? `새 파일 ${r.lines_added}개` : `${r.change_type} +${r.lines_added} -${r.lines_removed}`}) · 팀 ${r.team_id} 「${r.name}」 ${r.state} · ${r.created_at}`).join('\n') || '해당 변경이 없다.';
      },
      getTimeline: (fromIso, toIso, project, scope) => {
        const pid = projectId(project);
        const o = wide(scope) ? null : org;
        const rows = store.db.prepare(`SELECT s.created_at, s.stage, s.body, t.name, t.id FROM work_summaries s LEFT JOIN teams t ON t.id = s.team_id
          WHERE s.created_at >= coalesce(?, '0000') AND s.created_at <= coalesce(?, '9999') AND (? IS NULL OR s.project_id = ?) AND (? IS NULL OR s.org_id = ?) ORDER BY s.created_at DESC LIMIT 60`)
          .all(fromIso ?? null, toIso ?? null, pid, pid, o, o) as { created_at: string; stage: string; body: string; name: string | null; id: string | null }[];
        return rows.map((r) => `- ${r.created_at} 「${r.name ?? '-'}」(${r.id ?? '-'}) [${r.stage}] ${truncate(r.body, 300)}`).join('\n') || '해당 기간 기록이 없다.';
      },
      searchRecords: async (q, project, scope) => {
        const hits = await search.search(q, { projectId: projectId(project), limit: 15, orgId: wide(scope) ? null : org });
        return hits.map((h) => `- [${h.source_type}/${h.via}] 팀 ${h.team_id ?? '-'} · ${h.created_at}: ${truncate(h.text, 300)}`).join('\n') || '검색 결과가 없다.';
      },
      checkOverlap: async (project, files) => {
        const mine = store.listProjects(org);
        const pid = projectId(project) ?? (mine.length === 1 ? mine[0]!.id : null);
        if (!pid) return '프로젝트를 찾을 수 없다.';
        const items = await workItems(store, pid);
        const cs = clashes(files, items);
        const f = freeTeams(store);
        const part = (k: string, head: string) => { const xs = cs.filter((c) => c.item.kind === k); return xs.length ? [`${head}\n${clashText(xs)}`] : []; };
        return [cs.length ? null : `겹치는 것이 없다(확인한 진행 중 일 ${items.length}개).`,
          ...part('live', '## 진행 중인 팀과 겹침 — 순서를 두거나(after) 나누지 않는다'), ...part('planned', '## 승인 전 제안과 겹침 — 순서를 두거나(after 의 proposal_id) 합친다'), ...part('resting', '## 일은 끝났거나 쉬지만 병합 안 된 변경이 남은 팀 — 병합 순서에 주의'),
          `자원: ${roomBlock(orch.room?.()) ?? '여유 있음'} · 새 팀 자리 ${f.free}개(상한 ${f.cap})`].filter(Boolean).join('\n\n');
      },
      proposeSplit: async (p) => {
        const { split, ...rest } = p;
        if (!splitCfg(store, org).on) return this.tools().proposeTeam(rest);
        const mine = store.listProjects(org);
        const r = await prepareSplit(store, { org, projectId: projectId(p.project) ?? (mine.length === 1 ? mine[0]!.id : null), workType: p.work_type, size: p.size, members: p.members, after: (p.after ?? []).map((w) => ({ team_id: w.team_id, proposal_id: w.proposal_id, cond: w.until ?? 'done', name: '' })), split, room: orch.room?.(), risk: riskAreas(`${p.title}\n${p.instruction}\n${p.brief}`) });
        if ('error' in r) return `제안하지 않았다(나누기 정책): ${r.error}`;
        const out = this.tools().proposeTeam({ ...rest, ...(r.members ? { members: r.members } : {}), reason: p.reason?.trim() || (r.split.mode === 'members' ? r.split.reason : undefined), split: r.split });
        if (out.startsWith('제안하지 않았다')) return out;
        const g = r.split.mode === 'teams' ? store.db.prepare('SELECT count(*) n FROM proposals WHERE split LIKE ? AND status != \'rejected\'').get(`%"group":"${r.split.group}"%`) as { n: number } : null;
        return `${out}${g && g.n < r.split.ways ? ` 나눔 묶음 ${r.split.group} · ${g.n}/${r.split.ways}갈래 — 남은 갈래를 split.group="${r.split.group}" 로 이어서 제안한다.` : ''}${r.split.warn ? ` 참고(병합 안 된 변경과 겹침): ${r.split.warn}` : ''}`;
      },
      proposeTeam: (p) => {
        const s = store.getSettings();
        const o = this.org();
        const mine = store.listProjects(org);
        const pid = projectId(p.project) ?? (mine.length === 1 ? mine[0]!.id : null);
        // 역할 조립(members) → 템플릿(호환) → 크기(작음·긴급 = 개발 1명이 바로)
        let roles: TemplateRole[];
        let tplId: string | null = null;
        let via: string;
        const size = sizeOf(p);
        const risk = riskAreas(`${p.title}\n${p.instruction}\n${p.brief}`);
        const auto = !p.members?.length && !p.template_id && !p.roles?.length;
        // 종류를 안 준 호출만: 사용자가 만든 추천 구성을 프로젝트 기본으로 골라 두었으면 그것(기본 제공 구성은 새 기준을 따른다)
        const own = auto && !p.work_type && size !== 'small' && pid ? store.getTemplate(store.getProject(pid)?.default_template_id) : null;
        const preset = own && !own.builtin ? own : null;
        if (p.members?.length || (auto && !preset)) {
          // 직접 고른 구성 → 그대로 · 아니면 작업 종류의 기본 구성(1인 · 위험 영역이면 PM+개발+QA)
          const picks = p.members?.length ? p.members : defaultPicks(p.work_type, { risk, uiHeavy: p.ui_heavy });
          const a = assemble(store, picks);
          if ('error' in a) return `제안하지 않았다: ${a.error}`;
          roles = a.roles;
          via = `${p.work_type ? `작업 종류 ${WORK_TYPE_LABEL[p.work_type]} · ` : ''}구성 ${compositionLabel(roles)}`;
        } else {
          if (p.template_id && !store.getTemplate(p.template_id)) return `제안하지 않았다: 추천 구성 ${p.template_id} 이(가) 없다. template_id 를 빼면 기본 구성이 된다.`;
          const tpl = pickTemplate(store, { template_id: p.template_id, size: p.size, priority: p.priority, projectDefault: pid ? store.getProject(pid)?.default_template_id : null });
          roles = p.roles?.length ? p.roles : tpl.roles;
          if (!roles.some((r) => r.key === 'pm') && roles.length > 1) roles = [{ key: 'pm', name: 'PM', model: 'opus', mode: 'session', tools: 'pm' }, ...roles];
          tplId = tpl.id;
          via = `템플릿 ${tpl.name}(${tpl.id}) · 구성 ${compositionLabel(roles)}`;
        }
        // 기본보다 큰 구성은 구체적인 이유가 있어야 한다(카드에 보인다)
        const over = preset ? null : overDefault(p.work_type, roles, risk);
        if (over && (p.reason?.trim().length ?? 0) < REASON_MIN) return `제안하지 않았다: ${over}. 사람을 더 두려면 reason 에 구체적인 이유를 쓴다(겹치지 않는 갈래와 파일, 꼭 필요한 역할 등 · 사용자가 구성을 직접 말했으면 그 말). 이유가 없으면 members·template_id 없이 다시 내면 기본 구성이 된다. 서로 독립된 기능이 여러 개면 1인 팀을 여러 개 제안한다.`;
        const bad = checkTeam(store, roles, `${p.title}\n${p.instruction}\n${p.brief}`);
        if (bad) return `제안하지 않았다(안전 규칙): ${bad}`;
        // 선행 조건: 카드에 보이고, 승인되면 그것이 풀린 뒤 시작한다
        const after: ProposalWait[] = [];
        for (const w of p.after ?? []) {
          const cond: WaitCond = w.until ?? (w.pr ? 'pr_merged' : 'done');
          const no = (why: string) => `제안하지 않았다(선행 조건): ${why}`;
          if (w.proposal_id) {
            const q = store.getProposal(w.proposal_id);
            if (!q || (q.org_id ?? DEFAULT_ORG) !== org || q.expand_team_id) return no(`제안 ${w.proposal_id} 없음.`);
            if (q.status === 'rejected') return no(`제안 ${w.proposal_id} 은(는) 거절됐다.`);
            after.push({ proposal_id: q.id, cond, pr: w.pr ?? null, note: w.note, name: q.title });
          } else if (w.team_id) {
            const x = store.getTeam(w.team_id);
            if (!x || !this.own(x.id)) return no(`팀 ${w.team_id} 없음.`);
            if (cond === 'done' && x.lifetime === 'standing') return no('직속 팀은 끝나지 않으므로 완료를 기다릴 수 없다(pr_merged 를 쓴다).');
            if (['failed', 'archived'].includes(x.state) && !w.pr) return no(`팀 ${w.team_id} 은(는) 이미 끝났다(${x.state}).`);
            after.push({ team_id: x.id, cond, pr: w.pr ?? null, note: w.note, name: x.name });
          } else if (w.pr && pid) after.push({ cond, pr: w.pr, note: w.note, name: store.getProject(pid)?.name ?? '' });
          else return no('team_id·proposal_id·pr 가운데 하나가 필요하다.');
        }
        const td = this.resolveTodo(p.todo, { text: `${p.title}\n${p.instruction}`, msgs: this.currentIds, by: '총괄' });
        if ('error' in td) return `제안하지 않았다: ${td.error}`;
        const prop = (() => { const pr = store.insertProposal({ org_id: org, project_id: pid, title: p.title, instruction: p.instruction, brief: p.brief, template_id: tplId, roles, priority: p.priority, budget_usd: p.budget_usd ?? o?.default_budget_usd ?? s.defaultBudgetUsd, note: p.note ?? '', size: p.size ?? null, reason: p.reason?.trim() || null, work_type: p.work_type ?? null, after, split: p.split ?? null }); return pr; })();
        this.chat({ role: 'po', body: p.note?.trim() || st('「{title}」 팀 구성을 제안합니다.', { title: p.title }), proposal_id: prop.id });
        for (const id of td.ids) this.todos.link(id, 'proposal', prop.id);
        if (o?.auto_approve ?? s.autoApprove) {
          const team = orch.createFromProposal(prop.id);
          this.chat({ role: 'event', body: st('자동 승인 · 「{title}」 팀 생성', { title: p.title }), team_id: team.id, tone: 'good' });
          return `제안 ${prop.id} 를 만들었고 자동 승인 설정이라 팀 ${team.id} 가 생성됐다.${td.note}`;
        }
        return `제안 ${prop.id} 를 만들었다(${via}${wantsReview(listRoles(store), p.work_type, roles) ? ' + 끝에 독립 검토 1회' : ''}). 사용자가 화면에서 승인하면 팀이 생긴다.${after.length ? ` 승인돼도 선행 조건(${after.map((w) => w.name).join(', ')})이 풀린 뒤 시작한다.` : ''}${td.note}`;
      },
      terminalList: () => this.terminals?.describeForAi() ?? '터미널 기능이 없습니다.',
      terminalRead: (id, lines) => { if (!this.terminals) return '터미널 기능이 없습니다.'; try { return this.terminals.readText(id, lines ?? 200) || '(출력 없음)'; } catch (e) { return e instanceof Error ? e.message : String(e); } },
      terminalCheck: async (target, command) => {
        if (!this.terminals) return '터미널 기능이 없습니다.';
        try {
          const r = await this.terminals.check(target, command);
          this.chat({ role: 'event', body: `🔎 총괄 점검 · ${truncate(command, 120)}` });
          return r;
        } catch (e) { return e instanceof Error ? e.message : String(e); }
      },
      terminalType: (id, text) => {
        if (!this.terminals) return '터미널 기능이 없습니다.';
        try {
          this.terminals.typeInto(id, text.replace(/[\r\n]+$/, ''), false);
          this.chat({ role: 'event', body: `⌨️ 총괄이 터미널에 명령을 입력해 두었습니다(실행은 Enter 를 눌러야 함): ${truncate(text, 200)}` });
          return '입력만 해 두었다. 사용자가 터미널에서 확인하고 Enter 를 눌러야 실행된다.';
        } catch (e) { return e instanceof Error ? e.message : String(e); }
      },
      terminalRun: async (target, command, reason, timeoutSec, detach, money) => {
        if (!this.termRun) return '터미널 기능이 없습니다.';
        try {
          const r = await this.termRun.run({ orgId: this.orgId, target, command, reason, session: this.busySince ?? 'idle', timeoutSec, detach, money }, this.handle?.abort.signal);
          const head = { detached: '실행을 시작했다', done: '실행했다', denied: '실행하지 않았다(거절)', busy: '실행하지 않았다(사용자 입력 중)', input: '실행했지만 입력을 기다리며 멈췄다', timeout: '실행했지만 시간 제한까지 끝나지 않았다', error: '실행하지 못했다' }[r.status];
          return `${head}.\n${r.text}`;
        } catch (e) { return e instanceof Error ? e.message : String(e); }
      },
      watch: (spec) => {
        if (!this.watcher) return '감시 기능이 없습니다.';
        try { const w = this.watcher.add(this.orgId, spec); for (const i of spec.todo_ids ?? []) if (this.todos.get(this.orgId, i)) this.todos.link(i, 'watch', w.id, `running|${spec.env ?? ''}`); return `감시를 등록했다(${w.id} · ${w.label}). 끝나면 「감시 끝」 사건으로 결과 요약이 온다. 직접 기다리거나 폴링하지 말고 지금 턴을 끝내라.`; }
        catch (e) { return `등록하지 못했다: ${e instanceof Error ? e.message : String(e)}`; }
      },
      setFinishCondition: (teamId, condition, quote) => {
        if (!this.userTurn) return '거절: 종료 조건은 사용자가 이번 대화에서 말했을 때만 정한다.';
        if (!this.own(teamId)) return OTHER;
        if (!quote.trim() || !this.currentTexts().some((t) => t.includes(quote.trim().slice(0, 40)))) return '거절: quote 에는 사용자가 이번 대화에서 쓴 말을 그대로(원문 일부) 넣어라.';
        store.setKv(`finishcond:${teamId}`, { text: condition.trim(), quote: quote.trim(), at: new Date().toISOString() });
        store.addDecision(teamId, 'user', 'finish_condition', st('완료 보고 시 자동 종료 조건: {text}', { text: condition.trim() }));
        bus.changed('team');
        return `종료 조건을 기록했다: 「${condition.trim()}」. 이 팀이 완료 보고를 하고 그 내용이 조건을 충족하면 finish_team 으로 종료한다(사용자는 팀 화면에서 취소할 수 있다).`;
      },
      watchCancel: (id) => (this.watcher?.cancel(this.orgId, id) ? '감시를 취소했다.' : '없거나 이미 끝난 감시다.'),
      systemStatus: async () => {
        const meter = new CpuMeter();
        await new Promise((r) => setTimeout(r, 1000));
        const cpu = meter.sample();
        const [procs, mem] = await Promise.all([listProcDetails(), memPercent()]);
        const teamRoots = new Map<number, string>();
        for (const t of store.listTeams("state IN ('running','paused','reviving','idle','waiting_human')"))
          for (const pid of orch.rootPids(t.id)) teamRoots.set(pid, `Hivelane 팀 ${t.id} 「${t.name}」`);
        const input = { procs, cpu, mem, load: loadavg()[0] ?? 0, cores: cpus().length, teamRoots, hivelanePid: process.pid };
        const first = diagnose(input);
        return diagnose({ ...input, cwdOf: await cwdsOf(first.origins) }).text;
      },
      learn: (k) => {
        const { row, created } = store.saveKnowledge(k, org);
        this.chat({ role: 'event', body: (() => { const v = { kind: row.kind === 'skill' ? st('스킬') : st('메모'), name: row.name }; return created ? st('총괄이 배움 · {kind} 「{name}」', v) : st('총괄이 고쳐 배움 · {kind} 「{name}」', v); })(), tone: 'good' });
        return `${created ? '저장' : '갱신'}했다: ${row.kind} 「${row.name}」 (${row.id})`;
      },
      recall: (name) => {
        const k = store.getKnowledge(name, org);
        if (!k) return `「${name}」 없음. 배운 목록: ${store.listKnowledge(org).map((x) => x.name).join(', ') || '(없음)'}`;
        store.touchKnowledge(k.id);
        return `# ${k.name} (${k.kind})\n언제: ${k.when_to_use}\n\n${k.body}`;
      },
      forget: (name) => {
        const k = store.getKnowledge(name, org);
        if (k && k.org_id === null) return `「${name}」 는 모든 조직이 함께 쓰는 공통 메모라 총괄이 지울 수 없다. 사용자가 설정 › 총괄 기억에서 지운다.`;
        if (!k || !store.deleteKnowledge(k.id, org)) return `「${name}」 없음.`;
        this.chat({ role: 'event', body: st('총괄이 잊음 · 「{name}」', { name: k.name }), tone: 'info' });
        return `지웠다: 「${k.name}」`;
      },
      createStanding: (p) => {
        if (!this.userTurn) return '거절: 직속 팀은 사용자가 이번 대화에서 만들라고 했을 때만 만든다.';
        const pid = projectId(p.project);
        if (p.project && !pid) return `거절: 프로젝트 「${p.project}」 없음. list_projects 로 확인해라.`;
        let roles = p.roles;
        const sPicks = p.members?.length ? p.members : !p.template_id && !p.roles?.length && p.work_type ? defaultPicks(p.work_type, { risk: riskAreas(`${p.name}\n${p.brief}`) }) : null;
        if (sPicks) {
          const a = assemble(store, sPicks);
          if ('error' in a) return `거절: ${a.error}`;
          roles = a.roles;
          const bad = checkTeam(store, roles, p.brief, { standing: true });
          if (bad) return `거절(안전 규칙): ${bad}`;
        } else if (!store.getTemplate(p.template_id)) return `거절: 템플릿 ${p.template_id ?? '(없음)'} 없음. members 로 역할을 고르거나 list_templates 의 템플릿을 쓴다.`;
        const td = this.resolveTodo(p.todo, { text: `직속 팀 「${p.name}」 만들기`, msgs: this.currentIds, by: '총괄' });
        if ('error' in td) return `거절: ${td.error}`;
        const t = orch.createStanding({ org_id: org, name: p.name, project_id: pid, template_id: sPicks ? null : p.template_id ?? null, roles, brief: p.brief, check_command: p.check_command ?? null, check_interval_sec: p.check_command ? (p.check_interval_sec ?? 300) : null });
        this.chat({ role: 'event', body: st('직속 팀 생성 · 「{name}」 (총괄이 사용자 지시로 만듦)', { name: t.name }), team_id: t.id, tone: 'good' });
        // 다른 조직이 맡긴 일은 팀을 만든 것만으로 끝나지 않는다: 남겨 두고 그 팀에 맡기게 한다
        const asked = td.ids.filter((id) => this.todos.owed(id));
        for (const id of asked) { this.todos.set(this.todos.get(org, id)!, { team_id: t.id, hold: 1 }, '총괄'); this.todos.link(id, 'report', `team:${t.id}`); }
        for (const id of td.ids.filter((i) => !asked.includes(i))) { const x = this.todos.get(org, id); if (x) this.todos.set(x, { state: 'done', team_id: t.id, result: st('직속 팀 「{name}」 을 만듦', { name: t.name }), evidence: 'report' }, '총괄'); }
        return `직속 팀 ${t.id} 「${t.name}」 를 만들었다. 평소 대기하다가 지시·점검 이상 때 깨어나고, 사용자가 끝내라고 할 때까지 유지된다.${asked.length ? ` 요청받은 할 일 ${asked.map((i) => `#${i}`).join(', ')} 은(는) 「보낼 것」에 남겼다: 이 팀에 send_to_team(todo.ids)으로 일을 맡기면 끝났을 때 요청한 조직에 회신된다. 팀을 만드는 것이 요청의 전부였으면 todo_update(state: "done", result)로 끝내면 회신된다.` : ''}`;
      },
      updateStanding: async (teamId, p) => {
        if (!this.own(teamId)) return OTHER;
        const t = store.getTeam(teamId);
        if (!t || t.lifetime !== 'standing') return '직속 팀이 아니다.';
        const { project, members, cancel_members, ...rest } = p;
        const others = project !== undefined || Object.values(rest).some((v) => v !== undefined);
        if (members || cancel_members) {
          if (members && cancel_members) return '거절: members 와 cancel_members 는 함께 쓰지 않는다.';
          if (project !== undefined || p.template_id) return '거절: 구성(members)과 프로젝트·템플릿은 따로 바꾼다. 구성만 바꾸면 대화·작업 폴더가 이어지고, 프로젝트·템플릿을 바꾸면 대화가 새로 시작된다.';
          if (!this.userTurn && !poPermitsOn(store, org)) return '거절: 팀 구성은 사용자가 이번 대화에서 바꾸라고 했을 때만 바꾼다(「총괄이 권한 요청 판단」을 켠 조직은 총괄 판단으로도 가능).';
          if (members) { try { orch.planChange(teamId, members); } catch (e) { return `거절: ${e instanceof Error ? e.message : String(e)}\n지금 구성: ${memberText(orch.rolesOf(teamId))}`; } }
        }
        let pid: string | null | undefined;
        if (project !== undefined) {
          pid = projectId(project);
          if (project && !pid) return `거절: 프로젝트 「${project}」 없음. list_projects 로 확인해라.`;
        }
        if (p.template_id && !store.getTemplate(p.template_id)) return `거절: 템플릿 ${p.template_id} 없음.`;
        try {
          await orch.updateStanding(teamId, { ...rest, ...(pid !== undefined ? { project_id: pid } : {}), ...(p.check_command ? { check_interval_sec: p.check_interval_sec ?? t.check_interval_sec ?? 300 } : {}) }, '총괄');
          if (cancel_members) return `${others ? '다른 값은 바꿨다. ' : ''}${orch.cancelMembers(teamId, '총괄') ? '예약한 구성 변경을 취소했다' : '예약된 구성 변경이 없다'}. 지금 구성: ${memberText(orch.rolesOf(teamId))}`;
          if (members) return this.applyMembers(teamId, members);
        } catch (e) { return `거절: ${e instanceof Error ? e.message : String(e)}`; }
        return '바꿨다.';
      },
      endStanding: async (teamId, reason) => {
        if (!this.own(teamId)) return OTHER;
        if (!this.userTurn) return '거절: 직속 팀 종료는 사용자가 이번 대화에서 끝내라고 했을 때만 한다.';
        const t = store.getTeam(teamId);
        if (!t || t.lifetime !== 'standing') return '직속 팀이 아니다.';
        await orch.endStanding(teamId, 'agent', st('총괄(사용자 지시): {reason}', { reason }));
        this.chat({ role: 'event', body: st('직속 팀 종료 · 「{name}」 (사용자 지시로 총괄이 종료)', { name: t.name }), team_id: teamId, tone: 'info' });
        return `직속 팀 「${t.name}」 를 종료했다.`;
      },
      scanGitCleanup: async (project) => {
        const p = store.getProject(projectId(project)) ?? store.getProject(project);
        if (!p) return `프로젝트를 찾을 수 없다: ${project}`;
        return formatScan(await scanGit(cfg, store, p));
      },
      gitCleanup: async (a) => {
        if (!this.userTurn) return '거절: git 정리는 사용자가 이번 대화에서 정리하라고 했을 때만 한다.';
        const p = store.getProject(projectId(a.project)) ?? store.getProject(a.project);
        if (!p) return `프로젝트를 찾을 수 없다: ${a.project}`;
        const lines = await applyCleanup(cfg, store, p, a.ids, !!a.discard_changes, archiveForCleanup(store, orch, '총괄'), '총괄');
        this.deps.onGitCleaned?.();
        const done = countRemoved(lines);
        this.chat({ role: 'event', body: `${st('git 정리 · {name} · {n}개 지움', { name: p.name, n: done })}${a.discard_changes ? ` ${st('(변경 버림 동의)')}` : ''} · ${a.reason}\n${lines.join('\n')}`, tone: 'info' });
        return lines.join('\n');
      },
      forwardToOrg: (target, message, todo) => {
        if (!this.userTurn) return '거절: 다른 조직 총괄에게 전달은 사용자가 이번 대화에서 전하라고 했을 때만 한다.';
        const all = store.listOrgs();
        const to = all.find((o) => o.id === target || o.name.toLowerCase() === target.trim().toLowerCase());
        if (!to) return `조직 「${target}」 없음. 조직: ${all.map((o) => o.name).join(', ')}`;
        if (to.id === org) return '같은 조직이다.';
        const td = this.todos.resolve(org, todo, { text: message, msgs: this.currentIds, by: '총괄' });
        if ('error' in td) return `전달하지 않았다: ${td.error}`;
        store.addPoEvent('forward', null, { from: org, from_name: this.org()?.name ?? '', message, ...(td.ids.length ? { todo: td.ids } : {}) }, to.id);
        this.todos.forwarded(org, td.ids, to);
        this.chat({ role: 'event', body: `↗ 「${to.name}」 총괄에게 전달: ${truncate(message, 300)}`, tone: 'info' });
        return `「${to.name}」 총괄에게 전달했다(원문만, 기록·첨부는 넘기지 않음).${td.note}`;
      },
      finishTeam: (teamId) => {
        // 사용자가 미리 「완료 보고하면 종료」 조건을 말해 둔 팀은, 그 팀의 완료 보고를 받은 이번 차례에 조건이 충족되면 종료할 수 있다
        const cond = store.getKv<{ text: string; quote: string; at: string } | null>(`finishcond:${teamId}`, null);
        const reportNow = this.turnEvents.some((e) => e.team_id === teamId && e.type === 'report');
        if (!this.userTurn && !(cond && reportNow)) return '거절: 업무팀 작업종료는 사용자가 이번 대화에서 종료하라고 했을 때만 한다(또는 사용자가 미리 정한 종료 조건이 있고 그 팀의 완료 보고가 조건을 충족할 때). 사용자에게 결과를 전하고 종료할지 물어라.';
        if (!this.own(teamId)) return OTHER;
        try {
          orch.finalizeTask(teamId, st('총괄'));
          if (cond) { store.setKv(`finishcond:${teamId}`, null); if (!this.userTurn) this.chat({ role: 'event', tone: 'info', body: st('사용자가 미리 정한 조건으로 자동 종료: 「{text}」 — {name}', { text: cond.text, name: store.getTeam(teamId)?.name ?? teamId }), team_id: teamId }); }
          return '업무팀을 작업종료했다(끝난 팀으로). 필요하면 끝난 팀에서 업무팀으로 복귀할 수 있다.';
        }
        catch (e) { return `종료하지 못했다: ${e instanceof Error ? e.message : String(e)}`; }
      },
      // 「총괄이 권한 요청 판단」을 켠 조직에서 총괄에게 넘어온 팀 권한 요청(명령 승인·임시 권한)
      approvePermission: async (teamId, reason, scope) => (this.own(teamId) ? orch.poPermit(teamId, true, reason, scope) : store.getTeam(teamId) ? OTHER : '없는 팀이다.'),
      denyPermission: async (teamId, reason) => (this.own(teamId) ? orch.poPermit(teamId, false, reason) : store.getTeam(teamId) ? OTHER : '없는 팀이다.'),
      expandTeam: (teamId, members, reason) => {
        if (!this.own(teamId)) return store.getTeam(teamId) ? OTHER : '없는 팀이다.';
        let roles: TemplateRole[];
        try { roles = orch.planExpand(teamId, members); } catch (e) { return `넓히지 않았다: ${e instanceof Error ? e.message : String(e)}`; }
        const t = store.getTeam(teamId)!;
        const label = compositionLabel(roles);
        // 나누기 정책: 자원 여유가 없으면 구현 인원을 늘리지 않는다(사용자가 이번 대화에서 시킨 것은 그대로)
        const writers = (l: TemplateRole[]) => l.filter((r) => r.key !== 'pm' && r.tools === 'write').length;
        const full = !this.userTurn && splitCfg(store, org).on && writers(roles) > Math.max(1, writers(orch.rolesOf(teamId))) ? roomBlock(orch.room?.()) : null;
        if (full) return `넓히지 않았다: ${full}. 지금은 구현 인원을 늘리지 않는다 — 지금 구성으로 계속하게 하고, 여유가 생기면 다시 판단한다.`;
        // 총괄 권한 판단(슈퍼 권한이면 함께 켜짐)이 켜진 조직: 바로 넓힌다(기록)
        if (poPermitsOn(store, org)) {
          const multi = orch.rolesOf(teamId).some((r) => r.key !== 'pm');
          try { orch.expandTeam(teamId, members, '총괄', reason); } catch (e) { return `넓히지 않았다: ${e instanceof Error ? e.message : String(e)}`; }
          this.chat({ role: 'event', tone: 'info', body: st('팀 확장 · 「{name}」 → {roles} · {reason}', { name: t.name, roles: label, reason: truncate(reason, 200) }), team_id: teamId });
          if (multi) return store.getKv(`members_req:${teamId}`, null) ? `예약했다(${label}). PM 의 지금 턴이 끝나는 대로 더하고 이어서 일한다.` : `팀을 넓혔다(${label}). 같은 PM 대화·작업 폴더로 이어서 일한다. 사용자에게 한 줄로 알린다.`;
          return `팀을 넓혔다(${label}). 지금 세션이 PM 이 되어 같은 작업 폴더에서 이어서 일한다. 사용자에게 한 줄로 알린다.`;
        }
        const c = store.getKv<{ work_type?: WorkType | null } | null>(`compose:${teamId}`, null);
        const task = t.task_id ? store.getTask(t.task_id) : null;
        const pr = store.insertProposal({ org_id: org, project_id: t.project_id, title: t.name, instruction: task?.instruction ?? '', brief: task?.brief ?? t.standing_brief ?? '', template_id: null, roles, priority: t.priority, budget_usd: t.budget_usd, note: reason, size: null, reason, work_type: c?.work_type ?? null, expand_team_id: teamId });
        this.chat({ role: 'po', body: st('「{name}」 팀을 넓히자고 제안합니다: {reason}', { name: t.name, reason: truncate(reason, 300) }), proposal_id: pr.id, team_id: teamId });
        return `확장 카드 ${pr.id} 를 올렸다(${label}). 사용자가 승인하면 같은 팀에 더해진다.`;
      },
      updateMembers: (teamId, members, cancel, reason) => {
        if (!this.own(teamId)) return store.getTeam(teamId) ? OTHER : '없는 팀이다.';
        if (!this.userTurn && !poPermitsOn(store, org)) return '거절: 팀 구성은 사용자가 이번 대화에서 바꾸라고 했을 때만 바로 바꾼다(「총괄이 권한 요청 판단」을 켠 조직은 총괄 판단으로도 가능). 인원을 더하려면 expand_team 으로 확장 카드를 올린다.';
        if (cancel) return `${orch.cancelMembers(teamId, '총괄') ? '예약한 구성 변경을 취소했다' : '예약된 구성 변경이 없다'}. 지금 구성: ${memberText(orch.rolesOf(teamId))}`;
        if (!members?.length) return '거절: members 에 바꾼 뒤의 전체 구성을 적는다.';
        try {
          const cat = listRoles(store);
          const plan = orch.planChange(teamId, members);
          // 검증 역할은 총괄 판단만으로 빼지 않는다
          if (!this.userTurn && orch.rolesOf(teamId).some((r) => isVerify(cat, r)) && !plan.roles.some((r) => isVerify(cat, r))) return '거절: 검증 역할을 모두 빼는 것은 사용자가 이번 대화에서 말했을 때만 한다.';
          if (reason?.trim()) store.addDecision(teamId, 'agent', 'members', st('구성 변경 이유: {reason}', { reason: truncate(reason, 300) }));
          return this.applyMembers(teamId, members);
        } catch (e) { return `거절: ${e instanceof Error ? e.message : String(e)}\n지금 구성: ${memberText(orch.rolesOf(teamId))}`; }
      },
      waitForTeam: (teamId, w) => {
        if (!this.own(teamId)) return store.getTeam(teamId) ? OTHER : '없는 팀이다.';
        if (!orch.waits) return '이 기능을 쓸 수 없다.';
        try {
          const r = orch.waits.register(teamId, { on: w.on, cond: w.until, pr: w.pr, note: w.note }, '총괄');
          return r.status === 'met' ? `이미 충족된 조건이다(${r.text}). 기다리게 하지 않았다 — 이어서 할 일이 있으면 send_to_team 으로 전한다.` : `등록했다: ${r.text}. 풀리면 팀에 자동으로 알리고 이어서 진행한다. 선행 팀이 실패·보관되거나 PR 이 닫히면 사건으로 온다. 직접 지켜보지 않는다.`;
        } catch (e) { return `등록하지 않았다: ${e instanceof Error ? e.message : String(e)}`; }
      },
      cancelWait: (teamId, waitId) => {
        if (!this.own(teamId)) return store.getTeam(teamId) ? OTHER : '없는 팀이다.';
        const n = orch.waits?.cancel(teamId, waitId ?? null, '총괄') ?? 0;
        const left = store.teamWaits(teamId).length;
        return n ? `기다림 ${n}개를 취소했다.${left ? ` 아직 ${left}개를 기다린다.` : ' 팀이 자리가 나는 대로 이어서 진행한다.'}` : '취소할 기다림이 없다.';
      },
      reopenTeam: async (teamId, reason, msg, todo) => {
        if (!this.own(teamId)) return store.getTeam(teamId) ? OTHER : '없는 팀이다.';
        const t = store.getTeam(teamId)!;
        if (t.lifetime !== 'task') return '직속 팀은 복귀 대상이 아니다(직속 팀은 send_to_team 으로 바로 지시한다).';
        if (t.state === 'archived') return '보관(정리)된 팀이라 총괄이 살리지 않는다. 필요하면 사용자에게 끝난 팀 화면의 「업무팀으로 복귀」를 부탁하거나 새 팀을 제안한다.';
        if (!['done', 'failed'].includes(t.state)) return `끝난 팀이 아니다(지금 상태 ${t.state}). send_to_team 으로 지시한다.`;
        const td = msg?.trim() ? this.resolveTodo(todo, { text: msg, msgs: this.currentIds, by: '총괄', team: teamId }) : { ids: [], note: '' };
        if ('error' in td) return `복귀시키지 않았다: ${td.error}`;
        let r: { patch: 'none' | 'applied' | 'failed' };
        try { r = await orch.reopenTask(teamId, '총괄'); } catch (e) { return `복귀하지 못했다: ${e instanceof Error ? e.message : String(e)}`; }
        // 예전 일의 종료 조건은 버린다(다른 조직 회신은 할 일마다 따로 적혀 있어 섞이지 않는다)
        store.setKv(`finishcond:${teamId}`, null);
        store.addDecision(teamId, 'agent', 'reopen_reason', st('총괄 복귀 이유: {reason}', { reason: truncate(reason, 300) }));
        // 사용자 화면에는 대화 한 줄만(알림 소음 없이)
        this.chat({ role: 'event', tone: 'info', body: st('「{name}」 업무팀 복귀(총괄) · {reason}', { name: t.name, reason: truncate(reason, 160) }), team_id: teamId });
        const patchNote = r.patch === 'applied' ? ' 정리 때 보관한 변경도 되살렸다.' : r.patch === 'failed' ? ' 보관한 변경은 자동으로 못 되살렸다(팀이 브랜치에서 이어 간다).' : '';
        if (!msg?.trim()) return `팀을 복귀시켰다(같은 PM 대화·작업 폴더).${patchNote} 이어서 할 일을 send_to_team 으로 전한다.`;
        try { orch.message(teamId, msg + this.todos.tag(org, td.ids), 'po'); this.todos.sent(org, td.ids, teamId, '총괄', '팀 복귀'); } catch (e) { return `복귀는 했지만 지시를 못 전했다: ${e instanceof Error ? e.message : String(e)}`; }
        return `팀을 복귀시키고 지시를 전했다. 같은 PM 대화·작업 폴더로 이어서 일한다.${patchNote}${td.note}`;
      },
      sendToTeam: async (teamId, msg, as, todo, why) => {
        if (!this.own(teamId)) return store.getTeam(teamId) ? OTHER : '없는 팀이다.';
        const ended = store.getTeam(teamId)!;
        if (['done', 'failed', 'archived'].includes(ended.state)) {
          if (as === 'reopen') return this.tools().reopenTeam(teamId, '끝난 팀에 이어서 지시', msg, todo);
          return ended.lifetime === 'task' && ended.state !== 'archived'
            ? '끝난 업무 팀이라 지금은 전하지 않았다. 이어서 시키려면 reopen_team(team_id, reason, message) 또는 send_to_team(as: \'reopen\') 으로 다시 살린 뒤 전한다(같은 PM 대화·작업 폴더 유지).'
            : '끝난 팀이라 전할 수 없다(보관·직속 팀은 복귀 대상 아님).';
        }
        const before = store.getTeam(teamId)!;
        // 일하는 팀을 자꾸 흔들지 않게: 30분 안에 또 끼어들려면 이유를 적는다
        if (orch.isRunning(teamId)) {
          if (this.cutLately(teamId) && !why?.trim()) return '전하지 않았다: 30분 안에 이 팀에 이미 끼어들었다. 급하지 않으면 todo_add 로 「보낼 것」에 두면(team_id) 하던 일이 끝날 때 자동으로 간다. 지금 꼭 전해야 하면 interrupt_reason 에 이유(급함 · 하던 일이 틀리게 됨)를 적어 다시 부른다.';
          store.setKv(`todos:cut:${teamId}`, Date.now());
          if (why?.trim()) store.addDecision(teamId, 'agent', 'interrupt', st('일하는 중에 끼어든 이유: {reason}', { reason: truncate(why, 200) }));
        }
        const asking = before.state === 'waiting_human' && !!before.question && (!parseJson<{ kind?: string } | null>(before.question, null)?.kind || parseJson<{ kind?: string } | null>(before.question, null)?.kind === 'ask');
        // 팀 질문의 답은 새 일이 아니다(todo 를 넣었을 때만 기록)
        const td = this.resolveTodo(todo, { text: msg, msgs: this.currentIds, by: '총괄', team: teamId, auto: !(asking && as !== 'instruction') });
        if ('error' in td) return `전하지 않았다: ${td.error}`;
        const r = orch.message(teamId, msg + this.todos.tag(org, td.ids), 'po', as === 'reopen' ? undefined : as);
        this.todos.sent(org, td.ids, teamId, '총괄');
        const out = (() => {
          if (r === 'queued' && store.getTeam(teamId)?.pause_kind === 'login') return '받아 두었다: 이 팀이 쓰는 AI 계정의 로그인이 풀려 기다리는 중이다. 다시 로그인하면 자동으로 전하고 이어서 일한다. 다시 보내지 마라.';
          if (r === 'queued' && this.hours()?.closed(teamId)) return '받아 두었다: 지금은 조직 운영 시간 밖이라 시작 때 팀에 전한다. 사용자가 지금 하라고 했으면 resume_team 으로 이 팀만 켠다.';
          if (r === 'delivered') return asking ? (as === 'instruction' ? '새 지시로 전달했고 팀이 다시 일한다(팀의 질문은 답하지 않은 채 그대로 남겼다).' : '팀이 올린 질문의 답으로 전달했고 팀이 다시 일한다(새 지시였다면 as: \'instruction\' 으로 보내야 질문이 그대로 남는다).') : before.state === 'waiting_human' ? '전달했고 팀이 다시 일한다.' : '전달했다.';
          if (before.state === 'waiting_human') return '전달만 해 두었다. 이 팀은 사람만 답할 수 있는 질문(예산·명령 승인·임시 권한)을 기다리고 있어, 사용자가 팀 채널 질문 카드에서 답해야 진행된다. 사용자에게 그렇게 알려라.';
          return '팀이 멈춰 있어 재개될 때 전달된다.';
        })();
        return out + td.note;
      },
      todoAdd: (items) => {
        const out: string[] = [];
        for (const { quote, request, ...it } of items) {
          if (it.team_id && !this.own(it.team_id)) { out.push(`- 「${it.title}」 만들지 않음: ${store.getTeam(it.team_id) ? OTHER : '없는 팀이다.'}`); continue; }
          if (it.kind === 'self' && !it.basis) { out.push(`- 「${it.title}」 만들지 않음: 스스로 정한 것은 basis(visible 눈에 보이는 변화 · differs 지시와 다름 · risk 돈·데이터 · rule 계속 쓸 규칙)에 해당할 때만 올린다.`); continue; }
          const from = this.requestOf(request, it.kind, it.title);
          if ('error' in from) { out.push(`- 「${it.title}」 만들지 않음: ${from.error}`); continue; }
          const said = quote && this.currentTexts().some((t) => t.includes(quote.trim().slice(0, 40)));
          const state = it.state === 'done' && it.kind !== 'self' && !said ? 'check' as const : it.state ?? (it.kind === 'self' ? 'done' as const : 'ready' as const);
          const t = this.todos.add(org, { ...it, state, ...(state === 'done' ? { evidence: said ? 'user' : 'self' } : {}), messages: it.messages?.length ? it.messages : this.todos.pick(org, this.currentIds, `${it.title} ${it.why ?? ''}`) }, '총괄');
          if (from.r) this.todos.fromOrg(t.id, from.r);
          out.push(`- #${t.id} [${STATE_KO[t.state]}] ${t.title}${it.state === 'done' && state === 'check' ? ' (끝낼 근거가 없어 「확인 중」으로 두었다)' : ''}`);
        }
        return out.join('\n');
      },
      todoUpdate: (id, p) => {
        const t = this.todos.get(org, id);
        if (!t) return `할 일 #${id} 이(가) 없다.`;
        if (p.team_id && !this.own(p.team_id)) return store.getTeam(p.team_id) ? OTHER : '없는 팀이다.';
        if (p.also?.length) {
          if (p.prod_left === undefined || Object.keys(p).some((k) => !['also', 'prod_left'].includes(k) && p[k as keyof TodoEdit] !== undefined)) return '고치지 않았다: also 는 prod_left 만 여러 개에 함께 정할 때 쓴다.';
          return [...new Set([id, ...p.also])].map((i) => this.tools().todoUpdate(i, { prod_left: p.prod_left })).join('\n');
        }
        if (p.prod_left) {
          const state = p.state ?? t.state;
          if (!['sent', 'doing', 'check'].includes(state)) return `고치지 않았다: #${id} 은(는) 「${STATE_KO[state]}」 이다. prod_left 는 개발 확인까지 끝나 「확인 중」인 것에만 쓴다.`;
          if (p.prod || (t.prod_at && p.prod !== false)) return `고치지 않았다: #${id} 은(는) 이미 운영에 반영됐다.`;
          p = { ...p, state: 'check' };
        }
        if (p.request !== undefined) {
          const r = this.requestOf(p.request, t.kind, t.title);
          if ('error' in r) return `고치지 않았다: ${r.error}`;
          if (r.r) this.todos.fromOrg(id, r.r, { own: !this.todos.originOf(id) }); else this.todos.clearOrigin(id);
        }
        if (p.merge_into) {
          const to = this.todos.get(org, p.merge_into);
          if (!to || to.id === t.id) return `할 일 #${p.merge_into} 이(가) 없다.`;
          const [a, b] = [this.todos.owed(t.id), this.todos.owed(to.id)];
          if (a && b && (a.from !== b.from || a.req !== b.req)) return '합치지 않았다: 서로 다른 요청이라 합치면 한쪽에 결과를 회신할 수 없다. 따로 둔다.';
          this.todos.mergeInto(t, to, '총괄');
          return `#${t.id} 을(를) #${to.id} 「${to.title}」 에 합쳤다.`;
        }
        for (const m of p.messages ?? []) if (store.db.prepare("SELECT 1 FROM po_chat WHERE id = ? AND org_id = ? AND role = 'user'").get(m, org)) this.todos.link(id, 'chat', m);
        if (p.pr) this.todos.link(id, 'pr', p.pr.trim(), this.todos.prs().find((x) => x.url === p.pr!.trim())?.state ?? '');
        if (p.watch) { const w = this.watcher?.list(org).find((x) => x.id === p.watch); if (!w) return `감시 ${p.watch} 이(가) 없다.`; this.todos.link(id, 'watch', w.id, `${w.status}|`); }
        const said = !!p.quote?.trim() && this.currentTexts().some((x) => x.includes(p.quote!.trim().slice(0, 40)));
        let ev = t.evidence;
        if (p.state === 'done') {
          ev = said ? 'user' : this.todos.evidenceOf(t);
          if (!ev) return `끝내지 않았다: #${id} 은(는) 끝났다는 근거가 없다. 팀 완료 보고·병합된 PR(pr 에 주소)·감시 성공(watch) 가운데 하나가 있거나, 사용자가 이번 대화에서 확인했으면 quote 에 그 말을 그대로 넣는다. 확인이 남았으면 state: "check".`;
        }
        if (p.state === 'cancelled' && !p.why?.trim()) return '취소하지 않았다: 취소는 why 에 이유를 적는다.';
        const at = new Date().toISOString();
        const next = this.todos.set(this.todos.get(org, id)!, {
          title: p.title, how: p.how, why: p.why, area: p.area, result: p.result, brief: p.brief, basis: p.basis, kind: p.kind, state: p.state, team_id: p.team_id,
          // 총괄이 직접 「확인 중」으로 두면 결과를 전해도 저절로 끝나지 않는다
          evidence: p.state === 'check' ? null : p.state ? ev : undefined,
          options: p.options ? JSON.stringify(p.options.slice(0, 5)) : undefined, urgent: p.urgent === undefined ? undefined : p.urgent ? 1 : 0, hold: p.hold === undefined ? undefined : p.hold ? 1 : 0,
          auto: 0, dev_at: p.dev === undefined ? undefined : p.dev ? t.dev_at ?? at : null, prod_at: p.prod === undefined ? undefined : p.prod ? t.prod_at ?? at : null, 
          // 다시 「확인 중」으로 두거나 개발 반영을 풀면 배포만 남은 것이 아니다(남았으면 prod_left 를 함께 준다)
          prod_left: p.prod_left !== undefined ? (p.prod_left ? 1 : 0) : p.state === 'check' || p.dev === false ? 0 : undefined,
        }, '총괄', p.state && p.state !== t.state ? undefined : '고침', p.why ?? p.result ?? '');
        return `#${id} [${STATE_KO[next.state]}${next.prod_left ? ' · 운영 배포만 남음' : ''}] ${next.title}`;
      },
      todoList: (o) => this.todos.text(org, o),
      todoOrder: (ids) => { const n = this.todos.order(org, ids, '총괄'); return n ? `「보낼 것」 순서를 바꿨다.\n${this.todos.text(org, { state: 'ready' })}` : '바꿀 「보낼 것」이 없다.'; },
      todoImport: (items, dry) => this.todos.import(org, items, dry),
      setPriority: (teamId, p) => { if (!this.own(teamId)) return OTHER; orch.setPriority(teamId, p, 'agent'); return `우선순위를 ${p}로 바꿨다.`; },
      archiveTeam: async (teamId, reason) => {
        if (!this.own(teamId)) return OTHER;
        try { await orch.closeTask(teamId, '총괄', reason); return '끝난 팀으로 보냈다(보관). worktree 가 있었으면 변경을 패치로 남기고 정리했다.'; }
        catch (e) { return `보내지 못했다: ${e instanceof Error ? e.message : String(e)}`; }
      },
      pauseTeam: async (teamId, reason) => { if (!this.own(teamId)) return OTHER; await orch.pause(teamId, 'user', st('총괄: {reason}', { reason })); return '멈췄다.'; },
      resumeTeam: async (teamId) => {
        if (!this.own(teamId)) return OTHER;
        const t0 = store.getTeam(teamId);
        if (!t0) return '없는 팀이다.';
        if (this.hours()?.closed(teamId) && !this.userTurn) return '거절: 지금은 조직 운영 시간 밖이다. 사용자가 이번 대화에서 켜라고 했을 때만 켠다(시작 때 자동으로 이어서 한다).';
        // 시간 밖 + 질문·종료 대기: 먼저 보내 둔 지시가 있으면 이 팀만 켜고 그것을 전한다
        if (t0.state === 'waiting_human' && this.hours()?.closed(teamId)) {
          if (!orch.deferred(teamId)) return '켜지 않았다: 이 팀은 지금 할 일이 없다(답·지시를 기다리는 중). 먼저 send_to_team 으로 지시를 보내 두고 resume_team 을 부르면 이 팀만 지금 켜서 전한다.';
          await orch.resume(teamId, 'user', st('총괄 재개'));
          const s = store.getTeam(teamId)!.state;
          return s === 'waiting_human' ? '재개하지 못했다: 이 팀은 사람만 답할 수 있는 질문(예산·명령 승인·임시 권한)을 기다리는 중이다. 사용자가 팀 채널 질문 카드에서 답해야 한다.' : `이 팀만 지금 켜서 받아 둔 지시를 전했다(지금 상태 ${s}).`;
        }
        // 질문 대기는 「멈춤」이 아니라 답이 필요한 상태다 → 재개로는 풀리지 않는다(거짓 「재개했다」를 돌려주지 않음)
        if (t0.state === 'waiting_human') {
          return Orchestrator.poCanAnswer(t0.question)
            ? '재개하지 못했다: 이 팀은 질문(또는 업무팀 작업종료 확인)을 기다리는 중이다. send_to_team 으로 답이나 추가 지시를 보내면 바로 이어서 일하고, 끝내려면 finish_team 을 쓴다.'
            : '재개하지 못했다: 이 팀은 사람만 답할 수 있는 질문(예산·명령 승인·임시 권한)을 기다리는 중이다. 사용자가 팀 채널 질문 카드에서 답해야 한다.';
        }
        await orch.resume(teamId, 'user', st('총괄 재개'));
        const t1 = store.getTeam(teamId)!;
        if (t1.state === 'paused' || t1.state === 'waiting_human') return `재개하지 못했다: 지금 상태 ${t1.state}${t1.paused_reason ? `(${t1.paused_reason})` : ''}.`;
        return `재개했다(지금 상태 ${t1.state}).`;
      },
      reportProgress: (doing, etaMin) => {
        this.progress = { doing: truncate(doing.trim(), 200), eta_min: etaMin ?? null, at: new Date().toISOString() };
        bus.changed('po');
        return '화면 「생각 중」 옆에 표시했다. 단계가 바뀌면 다시 알린다.';
      },
      askBrowser: async (a) => {
        const reg = this.deps.mcp?.reg;
        if (!reg?.browser) return '이 조직은 브라우저를 쓰지 않는다.';
        if (a.done) { this.browserAsk = null; return reg.browser.releaseBy(this.orgId, 'po') ? '창을 다시 숨겼다. browser_tabs(list)로 그 탭을 골라 이어 가라.' : '띄워 둔 창이 없다. 그대로 이어 가라.'; }
        if (!a.what?.trim()) return '거절: 사용자가 할 일(what)을 적어라.';
        const page = await reg.browserHere(this.orgId, null).catch(() => null);
        if (!page) return '거절: 사람에게 띄울 페이지가 없다(전용 브라우저에서 연 페이지가 없음). 먼저 browser_navigate 로 그 페이지를 연 뒤 다시 불러라.';
        if (a.done_url && atDone(page.url, a.done_url) && !page.secret) return '거절: 지금 페이지가 이미 done_url 이다. 끝난 뒤에만 닿는 주소를 주거나 done_url 없이 다시 불러라.';
        this.browserAsk = { what: a.what.trim(), page, doneUrl: a.done_url ?? null };
        return '답을 마치면 그 페이지가 맥에 뜨고 대화에 「창 열기」 단추가 붙는다. 무엇을 해 달라는지 답에 짧게 쓰고 지금 답을 마쳐라.';
      },
      pinTeam: (teamId, on) => { if (!this.own(teamId)) return OTHER; orch.pin(teamId, on, 'agent'); return on ? '멈추지 않음으로 설정했다.' : '해제했다.'; },
    };
  }
}

/** 지금 구성을 members 형식에 가깝게 — 총괄이 그대로 고쳐 다시 보낼 수 있게 */
const memberText = (roles: TemplateRole[]) => `${picksExact(roles).map((p) => `${p.role}${(p.count ?? 1) > 1 ? `×${p.count}` : ''}${p.note ? `(덧붙임: ${truncate(p.note, 120)})` : ''}`).join(' + ')} (${roles.length}명)`;

const PO_TOOL_NAMES = ['report_progress', 'todo_add', 'todo_update', 'todo_list', 'todo_order', 'todo_import', 'list_projects', 'list_roles', 'list_templates', 'list_teams', 'get_task_status', 'find_changes', 'read_team_patch', 'get_timeline', 'search_records', 'propose_team', 'system_status', 'learn', 'recall', 'forget', 'create_standing_team', 'update_standing_team', 'end_standing_team', 'scan_git_cleanup', 'git_cleanup', 'send_to_team', 'reopen_team', 'expand_team', 'update_team_members', 'wait_for_team', 'cancel_wait', 'approve_permission', 'deny_permission', 'set_priority', 'pause_team', 'resume_team', 'pin_team', 'archive_team', 'terminal_list', 'terminal_read', 'terminal_check', 'terminal_type', 'terminal_run', 'watch', 'watch_cancel', 'forward_to_org', 'finish_team', 'set_finish_condition', 'ask_browser'].map((n) => `mcp__hivelane__${n}`);

/** 총괄의 Bash 는 진단·조회용. 프로세스 종료·시스템 변경은 사람 몫. */
/** 총괄은 어느 브랜치든 PR 만들기·병합·고치기·닫기를 할 수 있다. 저장소·릴리스 만들기·지우기는 계속 막는다 */
export const PO_GIT_BLOCKED = DEFAULT_BLOCKED.map((p) => (p === '\\bgh\\s+(pr|release|repo)\\s+(create|merge|delete|edit)' ? '\\bgh\\s+(release|repo)\\s+(create|merge|delete|edit|upload)' : p));
export const PO_BLOCKED = ['\\b(kill|pkill|killall)\\b', '\\blaunchctl\\s+(unload|load|bootout|bootstrap|remove|kill|stop|disable)', '\\b(shutdown|reboot|halt)\\b', '\\bdefaults\\s+write\\b', '\\bnpm\\s+(i|install|ci|uninstall)\\b', '\\bbrew\\s+(install|uninstall|upgrade|remove)\\b', '\\btailscale\\s+(up|down|serve|funnel|logout)'];

const memberSchema = z.object({ role: z.string().min(1).max(40).describe('역할 키 또는 이름(list_roles)'), count: z.number().int().min(1).max(5).optional(), note: z.string().max(2000).optional().describe('이 일에 맞춘 덧붙임(프롬프트에만 붙고 권한은 바꾸지 못함)') });
const roleSchema = z.object({ key: z.string(), name: z.string(), model: z.enum(['opus', 'sonnet', 'haiku']), mode: z.enum(['session', 'subagent']), tools: z.enum(['pm', 'write', 'verify', 'read']), prompt: z.string().optional() });

const SCOPE = z.enum(['org', 'all']).optional().describe('기본 org(이 조직). all 은 사용자가 「전체에서」 찾으라고 했을 때만');

const todoKind = z.enum(['order', 'self', 'defect']).describe('order 지시(기본) · self 총괄·팀이 스스로 정한 것 · defect 찾은 결함');
const todoBasis = z.enum(['visible', 'differs', 'risk', 'rule']).describe('self 만(필수): visible 사용자 눈에 보이는 동작·문구·제한값이 달라짐 · differs 지시·시안과 다르거나 범위를 줄임·미룸 · risk 돈·데이터·외부 서비스·되돌리기 어려움 · rule 앞으로 계속 쓸 규칙. 여기 안 들면 올리지 않는다');
const todoReq = z.number().int().min(0).optional().describe('다른 조직이 맡긴 요청을 하는 일이면 그 요청 번호(「[다른 조직에서 전달] (요청 번호 …)」) · 우리 조직 일이면 0. 요청 하나만 온 차례의 지시는 비워도 된다. 결과는 이 표시가 있는 일만 그 조직으로 회신된다');
/** 팀에 보내는 도구가 모두 받는다. 빠지면 서버가 자동으로 기록한다 */
const todoArg = z.object({
  ids: z.array(z.number().int()).max(10).optional().describe('이미 있는 할 일 번호(todo_list)'),
  add: z.array(z.object({ title: z.string().min(2).max(200), why: z.string().max(500).optional(), kind: todoKind.optional(), basis: todoBasis.optional(), area: z.string().max(80).optional(), messages: z.array(z.number().int()).max(20).optional(), request: todoReq })).max(10).optional().describe('새로 만들 할 일. 사용자가 알아볼 제목으로, 지시가 여럿이면 여러 개'),
  none: z.string().min(3).max(200).optional().describe('할 일이 아닌 이유(답·확인 물음 등)'), request: todoReq,
}).optional().describe('필수: 이 지시가 어느 할 일인지 — ids · add · none 가운데 하나. 빠뜨리면 자동 기록되고 정리할 일이 생긴다');

const splitSchema = z.object({
  mode: z.enum(['none', 'members', 'teams']).describe('none = 나누지 않음 · members = 한 팀 안에서 개발 여러 명 · teams = 팀 여러 개(갈래마다 propose_team 한 번)'),
  reason: z.string().min(3).max(500).describe('나누는(나누지 않는) 이유 한두 문장(카드에 보임)'),
  files: z.array(z.string().min(1).max(300)).max(60).optional().describe('이 팀이 고칠 파일·폴더(저장소 기준 상대 경로). teams 는 필수, none 도 알면 적는다'),
  lanes: z.array(z.object({ name: z.string().min(1).max(60), files: z.array(z.string().min(1).max(300)).min(1).max(60) })).max(5).optional().describe('members 만: 갈래마다 이름과 고칠 파일·폴더(서로 겹치지 않게)'),
  shared: z.array(z.string().min(1).max(300)).max(40).optional().describe('members 만: 여러 갈래가 함께 쓰는 파일 — PM 만 고친다'),
  ways: z.number().int().min(2).max(5).optional().describe('teams 만: 모두 몇 갈래'), group: z.string().max(40).optional().describe('teams 의 둘째 갈래부터: 첫 제안 결과로 받은 묶음 id'),
});

function poMcpServer(impl: PoTools, opts: { split?: boolean } = {}) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- SDK 가 도구 배열을 any 스키마로 받는다
  const tools: SdkMcpToolDefinition<any>[] = [
    T('list_projects', '등록된 프로젝트 목록', {}, async () => text(impl.listProjects())),
    T('list_roles', '팀을 조립할 역할 목록(권한·모델·검증 역할) · 구성별 실측 시간 · text 를 주면 비슷한 과거 일 실측과 위험 영역. 팀을 제안하기 전에 먼저', { text: z.string().max(4000).optional().describe('지시 요약(비슷한 일·위험 영역 찾기)') }, async (a) => text(impl.listRoles(a.text))),
    T('list_templates', '추천 구성 프리셋(예전 템플릿) 목록', {}, async () => text(impl.listTemplates())),
    T('list_teams', '팀 목록. state 로 거를 수 있다', { state: z.string().optional() }, async (a) => text(impl.listTeams(a.state))),
    T('get_task_status', '팀 하나의 현황. 기본은 요약(상태·질문·남은 할 일·최근 보고 2개·바뀐 파일 개수와 앞부분). detail: true 면 할 일 전체·최근 요약 4개·바뀐 파일 목록(최대 200개). team_id 없으면 진행 중 전체', { team_id: z.string().optional(), detail: z.boolean().optional() }, async (a) => text(impl.getTaskStatus(a.team_id, a.detail))),
    T('find_changes', '파일 변경 기록 조회(기본: 이 조직)', { path_contains: z.string().optional(), since_hours: z.number().optional(), project: z.string().optional(), scope: SCOPE }, async (a) => text(impl.findChanges(a.path_contains, a.since_hours, a.project, a.scope))),
    T('get_timeline', '기간별 작업 요약(기본: 이 조직)', { from: z.string().optional().describe('ISO 시각'), to: z.string().optional(), project: z.string().optional(), scope: SCOPE }, async (a) => text(impl.getTimeline(a.from, a.to, a.project, a.scope))),
    T('search_records', '대화·요약·파일 기록 전문/의미 검색(기본: 이 조직 + 공통 메모)', { query: z.string(), project: z.string().optional(), scope: SCOPE }, async (a) => text(await impl.searchRecords(a.query, a.project, a.scope))),
    T('forward_to_org', '다른 조직의 총괄에게 말을 전한다. 사용자가 이번 대화에서 그 조직(총괄)에게 전하라고 명시했을 때만. 원문만 넘어가고 기록·첨부는 넘기지 않는다', { org: z.string().describe('조직 이름 또는 id'), message: z.string().min(1).max(4000), todo: todoArg }, async (a) => text(impl.forwardToOrg(a.org, a.message, a.todo))),
    T('propose_team', '팀 구성을 제안한다(사용자가 승인해야 생성)', {
      todo: todoArg, project: z.string().nullable().describe('프로젝트 id 또는 이름'), title: z.string(), instruction: z.string().describe('사용자 원문'), brief: z.string().describe('PM에게 줄 구체적 지시'),
      work_type: z.enum(['ui', 'simple', 'modify', 'major', 'new']).describe('작업 종류(필수): ui = UI 수정 · simple = 단순 기능 수정 · modify = 이미 만든 기능 수정 · major = 만든 기능의 대폭 수정 · new = 새 기능. 기본은 모두 1인이고, major·new 는 구현을 마친 뒤 독립 검토를 한 번 받는다(서버가 챙김). 위험 영역은 종류와 무관하게 검증 역할 필수(PM+개발+QA)'),
      ui_heavy: z.boolean().optional().describe('ui 일 때만: 화면 손질이 크면(레이아웃·스타일 전반·새 화면 구성) true → 디자인 1명, 아니면 개발 1명'),
      members: z.array(memberSchema).max(12).optional().describe('직접 고를 때만: list_roles 의 역할 [{role, count, note}]. 비우면 기본 구성(1인 · 위험 영역은 PM+개발+QA) — 대부분 비운다. 기본보다 많은 인원이면 구체적인 reason 이 없을 때 거절된다. 개발 여러 명은 파일이 겹치지 않는 독립 갈래일 때만'),
      reason: z.string().max(500).optional().describe('이 구성을 고른 이유 한두 문장(카드에 보임). 기본보다 큰 구성이면 필수: 왜 한 명으로 안 되는지 구체적으로. 사용자가 구성을 직접 말했으면 그 말을 적는다'),
      after: z.array(z.object({ team_id: z.string().optional(), proposal_id: z.string().optional().describe('아직 승인 전인 다른 제안(pr-…)의 팀'), until: z.enum(['done', 'pr_merged']).optional().describe('done 완료 보고(기본) · pr_merged PR 병합'), pr: z.number().int().min(1).optional(), note: z.string().max(500).optional() })).max(5).optional().describe('선행 조건: 이것들이 모두 풀린 뒤 시작한다(카드에 보임). 결과가 있어야 시작할 수 있거나 같은 파일을 고쳐 순서가 필요할 때만'),
      size: z.enum(['small', 'normal', 'large']).optional().describe('small = 고칠 위치가 지시서에 있고 정할 것이 없는 작은 일 · normal · large = 여러 단계·큰 기능. 구성은 크기가 아니라 work_type 과 위험 영역으로 정해진다'),
      template_id: z.string().optional().describe('호환: list_templates 의 추천 구성 프리셋. members 가 있으면 무시. 1명보다 큰 프리셋이면 reason 필수'),
      roles: z.array(roleSchema).optional().describe('템플릿 역할을 바꿀 때만'), priority: z.enum(['urgent', 'normal', 'low']).default('normal'),
      budget_usd: z.number().optional().describe('사용자가 상한을 말했을 때만. 없으면 설정 기본값(기본 무제한)'), note: z.string().optional().describe('사용자에게 보일 한두 문장'),
      ...(opts.split ? { split: splitSchema.optional().describe('나누기 정책(필수): 독립된 갈래가 둘 이상인지 판단한 결과') } : {}),
    }, async (a) => text(await impl.proposeSplit({ ...a, project: a.project ?? null, roles: a.roles as TemplateRole[] | undefined }))),
    ...(opts.split ? [T('check_overlap', '고칠 파일·폴더가 진행 중인 팀(브랜치 커밋·커밋 안 한 변경·새 파일)이나 승인 전 제안과 겹치는지, 새 팀을 더 돌릴 자원이 있는지 본다. 나누기 전에 먼저', {
      project: z.string().nullable(), files: z.array(z.string().min(1).max(300)).min(1).max(80),
    }, async (a) => text(await impl.checkOverlap(a.project, a.files)))] : []),
    T('system_status', '맥 전체 CPU·메모리와 누가 쓰고 있는지(출처별 합계: Claude Code 세션·앱·Hivelane 팀, CPU·메모리 상위 프로세스, 작업 디렉토리). 리소스 질문엔 먼저 이것', {}, async () => text(await impl.systemStatus())),
    T('learn', '배운 것을 저장한다(같은 이름이면 고쳐 씀). skill = 해 보고 확인한 절차(언제 쓰는지 + 단계·명령·판단 기준), note = 늘 기억할 사실·선호. 비밀값은 저장 금지', {
      kind: z.enum(['skill', 'note']), name: z.string().min(1).max(80).describe('짧은 이름(예: cpu-원인-찾기)'),
      when_to_use: z.string().max(500).optional().describe('언제 꺼내 쓰는지 한 문장'), body: z.string().min(1).max(20000).describe('마크다운 본문'), source: z.string().max(500).optional().describe('출처(사용자 지시·문서 경로·URL)'),
    }, async (a) => text(impl.learn(a))),
    T('recall', '배운 스킬 본문을 꺼낸다. 해당 상황이면 일하기 전에 먼저', { name: z.string() }, async (a) => text(impl.recall(a.name))),
    T('forget', '배운 것을 지운다(사용자가 잊으라고 할 때, 틀린 것으로 확인됐을 때)', { name: z.string() }, async (a) => text(impl.forget(a.name))),
    T('create_standing_team', '직속 팀을 바로 만든다(승인 카드 없음). 사용자가 이번 대화에서 만들라고 했을 때만. 직속 팀은 평소 대기, 지시·점검 이상 때 깨어나며 사용자가 끝내라고 할 때까지 유지된다', {
      todo: todoArg, name: z.string().min(1).max(60), project: z.string().nullable().describe('프로젝트 id 또는 이름. 없으면 null(모든 프로젝트 읽기)'),
      members: z.array(memberSchema).max(12).optional().describe('역할 조립: list_roles 의 역할 [{role, count, note}]. 운영 점검이면 [{role:"pm"},{role:"ops"}]'),
      work_type: z.enum(['ui', 'simple', 'modify', 'major', 'new']).optional().describe('해당하면: members 가 없을 때 이 종류의 기본 구성(1인 · 위험 영역은 PM+개발+QA)'),
      template_id: z.string().optional().describe('호환: list_templates 에서(운영·점검이면 tpl-ops). members 가 있으면 무시'), brief: z.string().min(1).max(20000).describe('상시 지시서: 맡은 역할·평소 할 일·이상 시 대응·보고 기준'),
      roles: z.array(roleSchema).optional().describe('템플릿 역할을 바꿀 때만'),
      check_command: z.string().max(2000).nullable().optional().describe('선택: 주기 점검 쉘 명령(종료 코드≠0 이면 팀을 깨움). 읽기 명령만'), check_interval_sec: z.number().int().min(30).max(86400).optional(),
    }, async (a) => text(impl.createStanding({ ...a, project: a.project ?? null, roles: a.roles as TemplateRole[] | undefined }))),
    T('update_standing_team', '직속 팀의 이름·상시 지시서·점검 명령/주기·구성(members)·프로젝트·템플릿을 바꾼다. members 는 같은 팀·PM 대화·작업 폴더·브랜치를 이어 가며 팀원만 더하고 뺀다(일하는 중이면 예약되어 다음 대기 때 적용). 프로젝트·템플릿을 바꾸면 이전 작업 폴더 변경은 패치로 보관되고 팀원 대화가 새로 시작된다(일하는 중이면 거절)', {
      team_id: z.string(), name: z.string().max(60).optional(), brief: z.string().max(20000).optional(), check_command: z.string().max(2000).nullable().optional(), check_interval_sec: z.number().int().min(30).max(86400).optional(),
      project: z.string().nullable().optional().describe('바꿀 때만: 프로젝트 id 또는 이름. null 이면 프로젝트 없음'), template_id: z.string().optional().describe('바꿀 때만: list_templates 의 템플릿 id'),
      members: z.array(memberSchema).min(1).max(12).optional().describe('바꾼 뒤의 전체 구성(더할 사람만이 아니라 남길 사람까지 모두) 예: [{role:"pm"},{role:"dev",count:3},{role:"security"},{role:"qa"}]. 빠진 역할은 제거된다. note 를 생략하면 지금 덧붙임 유지. 지금 구성은 get_task_status 로 본다. 사용자가 이번 대화에서 바꾸라고 했을 때'),
      cancel_members: z.boolean().optional().describe('예약된 구성 변경 취소'),
    }, async (a) => { const { team_id, ...rest } = a; return text(await impl.updateStanding(team_id, rest)); }),
    T('read_team_patch', 'worktree 를 정리한 팀이 남긴 변경 패치(diff)를 읽는다. path 를 주면 그 파일만. 정리된 팀이 「무엇을 어떻게 바꿨는지」 물을 때', { team_id: z.string(), path: z.string().optional().describe('저장소 기준 파일 경로') }, async (a) => text(impl.readTeamPatch(a.team_id, a.path))),
    T('scan_git_cleanup', '프로젝트 저장소의 worktree·로컬 브랜치를 살펴 [정리 가능]/[확인 필요]/[남김] 으로 나눈다(지우지 않음). 정리 전에 반드시 먼저 본다', { project: z.string().describe('프로젝트 이름 또는 id') }, async (a) => text(await impl.scanGitCleanup(a.project))),
    T('git_cleanup', 'scan_git_cleanup 의 id 들을 정리한다. 사용자가 이번 대화에서 정리하라고 했을 때만. [남김] 은 절대 안 지우고, [확인 필요] 는 사용자가 버려도 된다고 했을 때 discard_changes: true 로만', {
      project: z.string(), ids: z.array(z.string()).min(1).describe('wt:경로 또는 br:브랜치 — scan 결과 그대로'), discard_changes: z.boolean().optional().describe('커밋 안 한 변경·어디에도 없는 커밋을 버린다 — 사용자 동의 필요'), reason: z.string().describe('사용자 요청 요약'),
    }, async (a) => text(await impl.gitCleanup(a))),
    T('end_standing_team', '직속 팀을 종료(보관)한다. 사용자가 이번 대화에서 그 팀을 끝내라고 명시했을 때만. 그 밖의 이유(한가함·오류·리소스)로는 절대 끝내지 않는다', { team_id: z.string(), reason: z.string().describe('사용자 요청 원문 요약') },
      async (a) => text(await impl.endStanding(a.team_id, a.reason))),
    T('finish_team', '완료를 보고한 업무 팀을 「업무팀 작업종료」로 끝난 팀에 보낸다. 사용자가 이번 대화에서 종료하라고 했을 때만(worktree·브랜치는 남아 다시 복귀 가능)', { team_id: z.string() }, async (a) => text(impl.finishTeam(a.team_id))),
    T('set_finish_condition', '사용자가 이번 대화에서 「~하면 종료해」처럼 미리 말했을 때: 그 팀이 완료 보고를 하면 자동 종료할 조건을 기록한다. condition = 조건 요약(예: dev 에 올리고 인계 문서까지 끝나면), quote = 사용자 원문 그대로(일부). 완료 보고가 오면 조건 충족을 보고 내용으로 판단해 finish_team', { team_id: z.string(), condition: z.string().min(3).max(300), quote: z.string().min(3).max(500) }, async (a) => text(impl.setFinishCondition(a.team_id, a.condition, a.quote))),
    T('send_to_team', '팀 PM 에게 말을 전한다. 팀이 질문(ask_human)에 대한 답을 기다리는 중이면 as 로 밝힌다: answer = 그 질문의 답(기본) · instruction = 질문과 별개의 새 지시(질문은 답하지 않은 채 그대로 남는다). 질문의 답인지 애매하면 instruction 으로 보내고 메시지에 이유를 적는다', { team_id: z.string(), message: z.string(), todo: todoArg, as: z.enum(['answer', 'instruction', 'reopen']).optional().describe('reopen = 끝난 업무 팀이면 다시 살린 뒤 전한다'), interrupt_reason: z.string().max(300).optional().describe('일하는 팀에 30분 안에 다시 끼어들 때 필수: 왜 지금이어야 하나') }, async (a) => text(await impl.sendToTeam(a.team_id, a.message, a.as, a.todo, a.interrupt_reason))),
    T('reopen_team', '끝난 업무 팀(작업종료·실패)을 다시 살려 이어서 일을 시킨다 — 같은 PM 대화·작업 폴더(정리됐으면 브랜치·보관 패치로 복원). 같은 구성으로 새 팀을 만드는 것보다 먼저. 보관(정리)된 팀·직속 팀·다른 조직 팀은 안 됨. message 를 주면 바로 새 지시로 전한다', {
      team_id: z.string(), reason: z.string().min(3).max(500).describe('왜 다시 살리는지(대화에 한 줄로 보임)'), message: z.string().max(20000).optional().describe('바로 전할 새 지시'), todo: todoArg,
    }, async (a) => text(await impl.reopenTeam(a.team_id, a.reason, a.message, a.todo))),
    T('expand_team', '팀을 넓힌다. 1인 팀(PM 없음)이면 PM·QA 등을 같은 팀·같은 작업 폴더에 더하고 지금 세션이 PM 이 되어 맥락을 잇는다. 여러 명인 팀이면 인원만 더한다(일하는 중이면 PM 의 지금 턴이 끝난 뒤). 「[사건] 팀 확장 요청」을 받았거나 한 명으로는 안 될 만큼 커졌을 때(겹치지 않는 갈래가 둘 이상·위험 영역에 닿음·다른 역할이 꼭 필요). 새 기능이라는 이유만으로는 넓히지 않는다. 조직이 「총괄이 권한 요청 판단」을 켰으면 바로, 아니면 사용자 확장 카드. 근거 필수', {
      team_id: z.string(), members: z.array(memberSchema).max(12).default([]).describe('더한 뒤 전체 구성 [{role,count}] — 1인 팀은 비우면 PM+개발+QA, 여러 명인 팀은 전체 구성을 적는다'), reason: z.string().min(5).max(1000).describe('왜 넓히는지(카드에 보임)'),
    }, async (a) => text(impl.expandTeam(a.team_id, a.members, a.reason))),
    T('update_team_members', '만든 뒤 팀의 구성(역할·인원)을 바꾼다(업무·직속 팀). 같은 팀 id·PM 대화·작업 폴더·브랜치와 남는 팀원의 대화는 이어진다. 일하는 중이면 예약되어 업무 팀은 PM 의 지금 턴이 끝난 뒤, 직속 팀은 다음 대기 때 적용. 사용자가 이번 대화에서 바꾸라고 했거나 조직이 「총괄이 권한 요청 판단」을 켰을 때', {
      team_id: z.string(), members: z.array(memberSchema).min(1).max(12).optional().describe('바꾼 뒤의 전체 구성(남길 사람까지 모두). 빠진 역할은 제거된다. 지금 구성은 get_task_status 로 본다'), cancel: z.boolean().optional().describe('예약된 변경 취소'), reason: z.string().max(500).optional(),
    }, async (a) => text(impl.updateMembers(a.team_id, a.members, a.cancel, a.reason))),
    T('wait_for_team', '팀이 다른 팀의 완료 보고나 PR 병합을 기다리게 한다. 풀리면 그 팀에 결과를 알리고 자동으로 이어서 진행한다(사람 기다림·정체로 세지 않음). 서로 기다리게 되면(순환) 거절된다', {
      team_id: z.string().describe('기다릴 팀(뒤에 할 팀)'), on: z.string().optional().describe('먼저 끝나야 하는 팀 id 또는 이름. PR 번호만으로 기다리면 비운다'),
      until: z.enum(['done', 'pr_merged']).optional().describe('done 완료 보고(기본) · pr_merged PR 병합'), pr: z.number().int().min(1).optional().describe('PR 번호(없으면 그 팀이 만드는 PR)'), note: z.string().max(1000).optional().describe('왜 기다리는지·풀리면 이어서 할 일(팀에 그대로 전해짐)'),
    }, async (a) => text(impl.waitForTeam(a.team_id, a))),
    T('cancel_wait', '팀의 「다른 팀 기다림」을 취소한다. 남은 기다림이 없으면 기다리지 않고 이어서 진행한다', { team_id: z.string(), wait_id: z.string().optional().describe('하나만 취소할 때(없으면 전부)') }, async (a) => text(impl.cancelWait(a.team_id, a.wait_id))),
    T('approve_permission', '「[사건] 권한 요청」(팀의 명령 승인·임시 권한)을 승인한다. 조직 설정 「총괄이 권한 요청 판단」이 켜졌을 때 총괄에게 넘어온 것만 된다. 근거 필수. 팀은 바로 이어서 일한다.', {
      team_id: z.string(), reason: z.string().min(5).describe('승인 근거(지시 범위·필요성·위험 없음)'), scope: z.enum(['once', 'task']).default('once').describe('once 이번만 · task 이 작업 동안(같은 명령)'),
    }, async (a) => text(await impl.approvePermission(a.team_id, a.reason, a.scope))),
    T('deny_permission', '「[사건] 권한 요청」을 거절한다(근거 필수). 팀에 이유가 전해진다.', { team_id: z.string(), reason: z.string().min(5) }, async (a) => text(await impl.denyPermission(a.team_id, a.reason))),
    T('todo_add', '할 일을 만든다(여러 개를 한 번에). 바로 보내지 않을 지시 · 총괄이나 팀이 스스로 정한 것 · 찾은 결함. 팀에 바로 보낼 일은 보내기 도구의 todo.add 로 함께 만든다. 질문·잡담·진행 물음은 만들지 않는다', {
      items: z.array(z.object({
        title: z.string().min(2).max(200).describe('사용자가 알아볼 한 줄. 한 메시지에 지시가 여럿이면 항목도 여럿'), kind: todoKind.optional(), basis: todoBasis.optional(),
        state: z.enum(['ready', 'ask', 'check', 'done']).optional().describe('ready 보낼 것(기본) · ask 사용자 답이 필요함(options 에 고를 답) · 스스로 정한 것은 기본 done'),
        how: z.string().max(500).optional().describe('어떻게 처리하기로 했나'), why: z.string().max(500).optional().describe('바로 안 보내는 이유(보낼 것) · 그렇게 정한 이유(스스로 정한 것). 화면에 그대로 보인다'),
        team_id: z.string().optional().describe('보낼 팀 또는 정한 팀'), area: z.string().max(80).optional().describe('같은 영역끼리 묶는 이름(예: 상품 편집 화면)'), brief: z.string().max(20000).optional().describe('보낼 때 팀에 전할 지시 전문'),
        options: z.array(z.string().max(80)).max(5).optional(), urgent: z.boolean().optional().describe('급하거나 하던 일이 틀리게 되는 것만'), messages: z.array(z.number().int()).max(20).optional().describe('나온 사용자 메시지 번호(비우면 이번 메시지)'),
        result: z.string().max(1000).optional(), quote: z.string().max(500).optional().describe('state done 의 근거: 사용자가 이번 대화에서 확인해 준 말 그대로'), request: todoReq,
      })).min(1).max(30),
    }, async (a) => text(impl.todoAdd(a.items))),
    T('todo_update', '할 일을 고친다. 끝냄(done)은 근거가 있어야 한다: 팀 완료 보고·병합된 PR(pr)·감시 성공(watch)은 서버가 확인하고, 사용자 확인은 quote 로 넣는다. 팀 결과를 사용자에게 전하면 저절로 끝남이 되니, 개발 서버 확인 등이 남았으면 같은 턴에 state: "check" 로 둔다', {
      id: z.number().int().positive(), title: z.string().min(2).max(200).optional(), state: z.enum(['ready', 'ask', 'check', 'done', 'cancelled']).optional(), why: z.string().max(500).optional(), how: z.string().max(500).optional(),
      result: z.string().max(1000).optional().describe('지금 상태·결과 한 줄. 보냈거나 확인 중인 할 일의 둘째 줄에 그대로 보이니 짧게 쓰고, 상태가 바뀌면 고친다'), team_id: z.string().nullable().optional(), area: z.string().max(80).optional(), brief: z.string().max(20000).optional(), kind: todoKind.optional(), basis: todoBasis.optional(), options: z.array(z.string().max(80)).max(5).optional(),
      urgent: z.boolean().optional(), hold: z.boolean().optional().describe('true = 자동으로 보내지 않음'), messages: z.array(z.number().int()).max(20).optional().describe('출처 메시지 더하기'), pr: z.string().url().max(300).optional().describe('이어진 PR 주소'), watch: z.string().optional().describe('이어진 감시 id'),
      prod_left: z.boolean().optional().describe('true = 개발 서버 확인까지 끝나 운영 배포만 남음(「확인 중」이 되고 화면에서 「운영 배포 대기」로 따로 묶인다). 개발 확인이 남았거나, 운영에 배포할 것이 없거나(문서·정리 등), 모르면 쓰지 않는다. 잘못 정했으면 false. state: "check" 를 다시 주면 풀리니 그대로 두려면 함께 준다'), also: z.array(z.number().int().positive()).max(300).optional().describe('prod_left 를 함께 정할 다른 번호들'),
      dev: z.boolean().optional().describe('개발 서버에 반영됨'), prod: z.boolean().optional().describe('운영에 반영됨'), quote: z.string().max(500).optional(), merge_into: z.number().int().optional().describe('같은 일이면 이 번호에 합친다'), request: todoReq,
    }, async (a) => { const { id, ...p } = a; return text(impl.todoUpdate(id, p)); }),
    T('todo_list', '할 일 목록. 기본은 안 끝난 것 전부(보낼 것은 순서대로)와 사용자가 아직 확인 안 한 「스스로 정한 것」. 「지금 뭐 남았어?」에는 먼저 이것', {
      state: z.enum(['open', 'ready', 'sent', 'doing', 'check', 'ask', 'done', 'cancelled']).optional(), q: z.string().max(100).optional().describe('찾기(끝난 것까지)'), team_id: z.string().optional(),
    }, async (a) => text(impl.todoList(a))),
    T('todo_order', '「보낼 것」의 순서를 바꾼다(앞에 둘 번호부터. 나머지는 원래 순서). 사용자가 정한 순서는 사용자가 말했을 때만 바꾼다', { ids: z.array(z.number().int()).min(1).max(200) }, async (a) => text(impl.todoOrder(a.ids))),
    T('todo_import', '예전에 따로 적어 온 지시 장부(md 등)를 할 일로 옮긴다. 사용자가 옮기기로 했을 때만. 장부 파일을 직접 읽어 지시와 스스로 정한 것만 넣는다. key 가 같으면 다시 넣지 않으므로 여러 번 불러도 된다. 먼저 dry_run: true 로 확인한다. 옮긴 「보낼 것」은 자동으로 보내지 않는다', {
      items: z.array(z.object({
        key: z.string().min(1).max(80).describe('장부의 줄을 가리키는 고유 이름(예: order-12)'), title: z.string().min(2).max(200), kind: todoKind.optional(), basis: todoBasis.optional(), state: z.enum(['ready', 'sent', 'doing', 'check', 'ask', 'done', 'cancelled']),
        how: z.string().max(500).optional(), why: z.string().max(500).optional(), result: z.string().max(1000).optional(), team_id: z.string().optional(), area: z.string().max(80).optional(), messages: z.array(z.number().int()).max(20).optional(),
        at: z.string().datetime().optional().describe('원래 지시한 시각(ISO)'), ack: z.boolean().optional().describe('스스로 정한 것 가운데 사용자가 이미 확인한 것'),
      })).min(1).max(100), dry_run: z.boolean().default(false),
    }, async (a) => text(impl.todoImport(a.items, a.dry_run))),
    T('set_priority', '팀 우선순위 변경', { team_id: z.string(), priority: z.enum(['urgent', 'normal', 'low']) }, async (a) => text(impl.setPriority(a.team_id, a.priority))),
    T('archive_team', '업무 팀을 「끝난 팀」으로 보낸다(보관). 끝남·실패·멈춤·대기·사람 확인 상태의 업무 팀만 된다(일하는 팀·직속 팀은 안 됨). worktree 가 남아 있으면 변경을 패치로 남기고 정리한다(브랜치는 남김). 사용자가 이 대화에서 그 팀을 닫으라고(끝내라·목록에서 빼라·보관하라) 했을 때만 쓴다. 일을 끝내려고 멈춤·재개를 우회하지 말 것.', { team_id: z.string(), reason: z.string().describe('사용자가 닫으라고 한 말과 이유') }, async (a) => text(await impl.archiveTeam(a.team_id, a.reason))),
    T('pause_team', '팀을 멈춘다(근거 필요)', { team_id: z.string(), reason: z.string() }, async (a) => text(await impl.pauseTeam(a.team_id, a.reason))),
    T('resume_team', '멈춘 팀을 재개', { team_id: z.string() }, async (a) => text(await impl.resumeTeam(a.team_id))),
    T('report_progress', '지금 무엇을 하는지·얼마나 걸릴지 사용자 화면(「생각 중」 옆)에 알린다. 도구를 여러 번 쓰거나 1분 넘게 걸릴 일은 시작하자마자, 그 뒤 단계가 바뀔 때마다 부른다. 대화에 글은 남지 않는다', {
      doing: z.string().min(2).max(200).describe('지금 하는 일 한 줄(예: 「#47 커밋 8개의 DB 변경 확인 중」)'),
      eta_min: z.number().min(0).max(600).optional().describe('남은 예상 분(AI 기준)'),
    }, async (a) => text(impl.reportProgress(a.doing, a.eta_min ?? null))),
    T('ask_browser', '사용자가 이 조직 브라우저 창에서 직접 해야 하는 일(로그인·2단계 인증·캡차)을 부탁한다. 지금 보던 탭이 맥에 뜬다(「창 숨기기」여도). 결정·승인을 묻는 데는 쓰지 않는다. 사용자가 끝냈다고 하면 done: true 로 다시 불러 창을 숨긴다', {
      what: z.string().max(500).optional().describe('사용자가 할 일 한 줄(사이트·이유)'),
      done_url: z.string().url().max(2000).optional().describe('끝나면 닿는 주소. 닿으면 저절로 숨기고 사건으로 알려 준다. 확실할 때만'),
      done: z.boolean().optional().describe('true = 사용자가 끝냈다고 함 → 창을 다시 숨긴다'),
    }, async (a) => text(await impl.askBrowser(a))),
    T('pin_team', '「멈추지 않음」 설정/해제', { team_id: z.string(), on: z.boolean() }, async (a) => text(impl.pinTeam(a.team_id, a.on))),
    T('terminal_list', '사용자의 터미널: 그룹·저장된 서버(SSH·터널)·열린 터미널(id·접속 대상·폴더·실행 중 여부). 서버 상태·로그 질문엔 먼저 이것', {}, async () => text(impl.terminalList())),
    T('terminal_read', '열린 터미널의 최근 출력(글자만). 사용자가 터미널에 띄워 둔 로그·에러를 볼 때', { terminal_id: z.string(), lines: z.number().int().min(1).max(2000).optional() }, async (a) => text(impl.terminalRead(a.terminal_id, a.lines))),
    T('terminal_check', '터미널의 서버(SSH)나 폴더(로컬)에서 읽기만 하는 점검 명령을 따로 실행하고 결과를 받는다(사용자 화면에는 안 찍힘). 허용: uptime·df·free·top -b·ps·systemctl status·journalctl·docker ps/logs·kubectl get/describe/logs·tail·grep·ss·curl -I 등. 바꾸는 명령(재시작·삭제·쓰기·;·&&·>)은 거절된다. target = 열린 터미널 id 또는 저장된 SSH 항목 id(tp-…). SSH 는 사용자가 그 서버에 로그인해 둔 연결이나 키를 쓴다', { target: z.string(), command: z.string().max(1000) }, async (a) => text(await impl.terminalCheck(a.target, a.command))),
    T('terminal_type', '고치는 명령(재시작·배포 등)이 필요할 때: 사용자의 터미널에 명령을 입력만 해 둔다(Enter 는 누르지 않음). 사용자가 확인하고 실행한다. 왜 필요한지 대화에 먼저 설명할 것', { terminal_id: z.string(), command: z.string().max(2000) }, async (a) => text(impl.terminalType(a.terminal_id, a.command))),
    T('terminal_run', '고치는 명령(재시작·배포·설치·설정 바꾸기 등)을 사용자 터미널에서 실행한다. 바로 실행하지 않고 사용자에게 허락 카드를 띄우고, 허락되면 입력+Enter 후 끝날 때까지 기다려 종료 코드와 마지막 출력을 돌려준다(사용자 화면에도 보임). target = 열린 터미널 id 또는 저장된 항목 id(tp-…, 열려 있지 않으면 허락 뒤 연다). reason = 사용자가 카드에서 볼 이유(필수). 한 줄 명령만. 비밀번호 입력 등으로 멈추면 사용자가 직접 해야 한다고 알린다. 읽기만 하는 점검은 terminal_check 를 쓴다', { target: z.string(), command: z.string().min(1).max(2000), reason: z.string().min(3).max(500), timeout_sec: z.number().int().min(5).max(900).optional(), detach: z.boolean().optional().describe('기다리지 않고 실행 — 오래 걸리는 배포·빌드 스크립트. 끝나면 감시 사건으로 결과가 온다'), money: z.boolean().optional().describe('실제로 돈이 나가는 명령이면(내용이 안 보이는 스크립트 포함) true — 늘 사용자에게 묻는다') }, async (a) => text(await impl.terminalRun(a.target, a.command, a.reason, a.timeout_sec, a.detach, a.money))),
    T('watch', 'CI·배포를 엔진이 대신 지켜보게 등록한다. 끝나면 「감시 끝」 사건으로 결과 요약(성공·실패·실패 잡/단계·로그 끝부분)이 온다. 등록 뒤 직접 기다리거나 폴링하지 말고 턴을 끝낸다 → 그동안 사용자 지시를 바로 받는다. kind: gh_run(repo·run_id) · gh_pr(repo·pr 검사) · ecs(cluster·service·region·profile 서비스 안정)', {
      kind: z.enum(['gh_run', 'gh_pr', 'ecs']), label: z.string().max(120), repo: z.string().optional(), run_id: z.string().optional(), pr: z.string().optional(),
      cluster: z.string().optional(), service: z.string().optional(), region: z.string().optional(), profile: z.string().optional(), timeout_min: z.number().int().min(1).max(720).optional(),
      todo_ids: z.array(z.number().int()).max(100).optional().describe('이 배포에 들어간 할 일 번호'), env: z.enum(['dev', 'prod']).optional().describe('배포 감시면 어디에 반영되나 — 성공하면 그 할 일에 개발·운영 표시가 붙는다(검사만 하는 CI 면 비움)'),
    }, async (a) => text(impl.watch(a))),
    T('watch_cancel', '등록한 감시를 취소한다', { id: z.string() }, async (a) => text(impl.watchCancel(a.id))),
  ];
  return createSdkMcpServer({ name: 'hivelane', version: VERSION, tools });
}

/**
 * get_task_status 글 — 기본은 요약(출력 한도를 넘지 않게: 예전엔 5만 자 넘게 나와 파일로 빠지기도 했다), detail 이면 상세(상한 있음).
 */
export function taskStatusText(team: { id: string }, d: NonNullable<ReturnType<Store['teamDetail']>>, detail: boolean, line: (t: never) => string): string {
  const head = `${line(team as never)}\n브랜치 ${d.team.branch ?? '-'}`;
  const todo = d.checklist.filter((c) => !c.done);
  const doneN = d.checklist.length - todo.length;
  const files = d.files.map((f) => f.path);
  const filesN = d.files_total ?? files.length;
  // 「바뀐 파일」은 턴이 끝날 때 모인다 — 긴 턴 동안에는 커밋 전 변경 수(1분마다)로 일하는 중임을 보인다
  const wip = d.team.wip ? ` · 작업 중 변경 ${d.team.wip.n}개(커밋 전 · ${Math.max(0, Math.round((Date.now() - Date.parse(d.team.wip.at)) / 60_000))}분 전 잰 값)` : '';
  if (!detail) {
    return [
      head,
      `할 일: ${doneN}/${d.checklist.length} 완료${todo.length ? `\n남은 일:\n${todo.slice(0, 8).map((c) => `- [ ] ${truncate(c.text, 160)}`).join('\n')}${todo.length > 8 ? `\n… 외 ${todo.length - 8}개` : ''}` : ''}`,
      `질문: ${d.team.question?.text ? truncate(d.team.question.text, 600) : '-'}`,
      `최근 보고:\n${d.summaries.slice(0, 2).map((s) => `[${s.stage}] ${truncate(s.body, 700)}`).join('\n') || '-'}`,
      `바뀐 파일 ${filesN}개${files.length ? `: ${files.slice(0, 10).join(', ')}${files.length > 10 ? ` … (전체는 detail: true)` : ''}` : ''}${wip}`,
    ].join('\n');
  }
  const out = [
    head,
    `할 일:\n${d.checklist.map((c) => `- [${c.done ? 'x' : ' '}] ${truncate(c.text, 300)}`).join('\n') || '(없음)'}`,
    `질문: ${d.team.question?.text ?? '-'}`,
    `최근 요약:\n${d.summaries.slice(0, 4).map((s) => `[${s.stage}] ${truncate(s.body, 1500)}`).join('\n')}`,
    `바뀐 파일 ${filesN}개: ${files.slice(0, 200).join(', ') || '-'}${filesN > 200 ? ` … 외 ${filesN - 200}개(find_changes 로 좁혀 보기)` : ''}${wip}`,
  ].join('\n');
  return out.length > 30_000 ? `${out.slice(0, 30_000)}\n…(길어서 줄임)` : out;
}
