import { restartGate } from '../restart/gate.ts';
import { forAgent } from '../uploads.ts';
import { isOpt, st } from '../i18n.ts';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentDefinition } from '@anthropic-ai/claude-agent-sdk';
import type { AppConfig } from '../config.ts';
import { bus } from '../bus.ts';
import { logger } from '../log.ts';
import type { Notice, Notifier } from '../notify/index.ts';
import { leadNotify, leadOwned, queueFallback } from '../notify/route.ts';
import { moneyCommand } from './moneyAct.ts';
import { logSuper, moneyWhy, poPermitsOn, superBlocked, superOf } from './superPerm.ts';
import { hardReasonAsync, logPermit, PERMIT_WINDOW_MS, type VisibilityFn } from './permits.ts';
import { asksLogin, atDone } from '../mcp/browser.ts';
import type { WinInfo } from '../mcp/chromeHide.ts';
import { CHOICE_LABEL, choicesFor, choiceText, SITE_WARN, roleAccess, type ApprovalChoice, type GateResult, type McpApprovals, type McpRegistry, type SessionMcp, type Who } from '../mcp/index.ts';
import { beginJob, endJob, estimateNudge, firstPlan, markCurrent, planEstimates, planJob, reportProgress } from '../progress.ts';
import { addWorktree, collectChanges, wipCount, isGoneWorktreeError, prepareDeps, pruneWorktrees, removeWorktree, slug, unmergedPaths } from '../projects/git.ts';
import { saveWorktreePatch } from '../projects/archive.ts';
import { ASKER_SQL, effectiveBlocked, GH_RELEASE_APPROVAL, splitApproval, type AgentRow, type Store, type TeamRow } from '../store.ts';
import { matchesAny } from '../util.ts';
import { judgeBash } from '../agents/guard.ts';
import { nowIso, parseJson, truncate } from '../util.ts';
import { descendants, listProcs, signalTree } from '../po/resources.ts';
import { pmPrompt, REVIEW_KEY, reviewerPrompt, rolePrompt } from '../agents/prompts.ts';
import { presetTools, TurnHandle, type TurnResult, type TurnSpec } from '../agents/runner.ts';
import type { HeavySlots } from '../po/slots.ts';
import { expandGrant, IMAGE_TOOL_NAME, imageMcpServer, teamMcpServer, teamToolNames, type TeamTools } from './tools.ts';
import { resultText, type ImageGen } from '../imagegen.ts';
import { todosOf } from '../todos.ts';
import { flushReplies, replyToRequesters, type SelfRepo } from '../xorg.ts';
import type { AccountManager } from '../accounts.ts';
import { isSolo, type MemberPick, type Priority, type Project, type TemplateRole, type ToolPreset, type Zone } from '../../shared/types.ts';
import { bigWork, compositionLabel, picksExact, wantsReview, planChanges, planMembers, roleOf, type MemberPlan } from '../../shared/roles.ts';
import { assemble, BUILTIN_ROLES, checkTeam, getRole, listRoles } from './roles.ts';
import { laneGuard, setLanes, settleSplit, splitCfg, splitPmNote, splitWork, type Room } from '../split.ts';
import type { SplitView } from '../../shared/split.ts';
import { bgPid, bgTasks, stopBgTask } from '../agents/background.ts';

/**
 * PM 도 고칠 수 있나: 쓰기 팀원이 있는 팀이면 PM 에게도 같은 쓰기 도구를 준다(작은 일은 PM 이 직접 고침 — 넘김·재탐색 비용 줄이기).
 * 조사·점검 팀(쓰기 팀원 없음)의 PM 은 읽기만.
 */
/** 1인 팀 도구: 권한 상한(역할 목록 수준)까지. 상한이 없거나 쓰기면 모두(조사·수정·실행·커밋) */
export function soloTools(cap: ToolPreset | undefined): string[] {
  if (cap === 'read') return [...presetTools('read'), 'TodoWrite', 'WebFetch', 'WebSearch'];
  if (cap === 'verify') return [...presetTools('verify'), 'WebFetch', 'WebSearch'];
  return [...presetTools('write'), 'Agent', 'WebFetch', 'WebSearch'];
}

export function pmWrites(roles: Pick<TemplateRole, 'key' | 'tools'>[], envMine: boolean): boolean {
  return envMine || roles.some((r) => r.key !== 'pm' && r.tools === 'write');
}

const log = logger('team');

/** 지금 상태에서는 할 수 없는 요청(HTTP 409) */
/** 이미지 도구가 켜진 팀에 붙이는 안내 */
const IMAGE_NOTE = `

## 이미지 생성
mcp__hivelane__image_generate 로 그림(아이콘·스프라이트·컨셉 아트 등)을 만들 수 있다. 이 맥의 Codex(ChatGPT 구독)가 그리고, 결과 PNG 는 지정한 out_dir(작업 폴더 안)에 저장된다. 셸에서 codex 를 직접 부르지 말고 이 도구를 써라. 하루·호출당 장수 상한이 있으니 필요한 만큼만 만들고, 결과는 Read 로 열어 확인한다. 같은 시리즈는 앞서 만든 이미지를 reference_images 로 넣어 일관성을 맞춘다.`;

export class ConflictError extends Error {}

/** node_modules 를 메인 트리와 공유할 때 막는 의존성 변경 명령 */
export const DEPS_MUTATE = ['\\b(npm|pnpm|yarn|bun)\\s+(i|ci|install|add|remove|uninstall|rm|un|update|up|upgrade|link|prune|dedupe)\\b'];

export interface TurnRunner { runTurn(spec: TurnSpec, handle: TurnHandle): Promise<TurnResult>; /** 뒤에서 도는 작업 때문에 살려 둔 세션 닫기 */ closeLive?(agentId?: string): Promise<void> }

interface Live {
  handle: TurnHandle | null;
  subHandles: Set<TurnHandle>;
  loop: Promise<void> | null;
  pending: string[];
  reported: { status: 'done' | 'failed'; summary: string } | null;
  asked: { question: string; options: string[]; /** 사람에게 띄울 브라우저 탭 */ page?: WinInfo; auto?: boolean; doneUrl?: string | null; kind?: 'approval' | 'tools'; command?: string; tools?: string[]; reason?: string; /** 팀이 실제로 돈이 드는 명령이라고 알림 */ money?: boolean; /** 작업 폴더 밖 쓰기 — 무엇을 어디에(늘 사람이 답함) */ outside?: string } | null;
  /** 사람이 승인한 명령(한 번 실행하면 소진) */
  approved: Set<string>;
  /** 이 작업 동안 허락된 명령(총괄 승인 범위 「이 작업 동안」) */
  approvedTask: Set<string>;
  /** 승인이 필요해 막힌 명령 → 이유(실행한 폴더에 따라 달라지므로 승인 요청 때 그대로 쓴다) */
  needs: Map<string, { why: string; outside?: string }>;
  pausePending: boolean;
  hardPaused: boolean;
  errors: number;
  overlapsSent: Set<string>;
  /** worktree·의존성 준비 중(루프는 아직 없음) */
  starting: boolean;
  /** 사용자가 진행 중인 지시를 취소함 */
  cancelled: boolean;
  /** 팀원 계정의 로그인이 풀려 못 맡긴 일 — PM 턴이 끝나면 팀이 로그인을 기다린다 */
  loginHold: { role: string; instruction: string }[];
}

/** 조직 운영 시간(server/opHours.ts)이 넣는 문지기 — 시간 밖에는 팀을 깨우지 않는다 */
export interface HoursGate {
  /** 이 팀이 지금 운영 시간 밖이라 깨우면 안 되나(팀 예외·「지금만 켜기」면 false) */
  closed(teamId: string): boolean;
  /** 사용자가 이 팀만 지금 켬(하던 일이 끝나면 다시 시간 밖으로) */
  grant(teamId: string): void;
}
/** 팀 사이 선행 조건(server/teams/waits.ts)이 넣는 문지기 — 「다른 팀 기다림」 */
export interface WaitGate {
  /** 아직 안 풀린 선행 조건이 있나 */
  open(teamId: string): boolean;
  label(teamId: string): string;
  /** 풀린 조건 중 아직 팀에 전하지 않은 것 */
  hasNote(teamId: string): boolean;
  takeNote(teamId: string): string;
  release(teamId: string, by: '사용자' | '총괄' | 'PM'): void;
  drop(teamId: string): void;
  changed(teamId: string): void;
  register(teamId: string, s: { on?: string | null; proposal_id?: string | null; cond?: 'done' | 'pr_merged'; pr?: number | null; note?: string }, by: '사용자' | '총괄' | 'PM', o?: { force?: boolean }): { status: 'waiting' | 'met'; text: string };
  cancel(teamId: string, id: string | null, by: '사용자' | '총괄' | 'PM'): number;
}
/** 시간 밖에 받아 둔 것 — DB 에 남겨 재시작 뒤에도 시작 때 처리한다 */
type Deferred = { k: 'message'; text: string; actor: 'user' | 'po'; as?: 'answer' | 'instruction' } | { k: 'answer'; text: string; by: '사용자' | '총괄'; ok?: boolean; task?: boolean; at?: string } | { k: 'wake' | 'pending' | 'run'; text: string };
/** 질문을 물은 시각 — 받아 둔 답이 어느 질문의 것인지 가리는 열쇠 */
const askedAt = (question: string | null): string | undefined => parseJson<{ asked_at?: string } | null>(question, null)?.asked_at;
const HOURS_NOTE = '[플랫폼 · 운영 시간]';
const MEMBERS_NOTE = '[플랫폼 · 구성 변경 예약]';
const LOGIN_RESUME = 'AI 계정에 다시 로그인되어 이어서 진행한다. 할 일 목록과 지금까지의 진행을 확인하고 남은 일을 계속해라.';
const RESTART_RESUME = '서버가 다시 시작되어 이어서 진행한다. 할 일 목록과 지금까지의 진행을 확인하고 남은 일을 계속해라.';
/** 지시를 받아 두고 세워 둔 멈춤(풀리면 받은 것부터 처리) */
const PARKED = ['login', 'restart'];
const HOURS_RESUME = '조직 운영 시간이 시작되어 이어서 진행한다. 할 일 목록과 지금까지의 진행을 확인하고 남은 일을 계속해라.';

/** 로그인이 풀려 끊긴 턴의 지시를 다시 줄 때 앞에 붙이는 말 */
const CUT = '(로그인이 풀려 끊겼던 턴이다. 이미 한 일은 되풀이하지 말고 이어서 해라)';

const MAX_NUDGES = 3;
const MAX_ERROR_RETRY = 2;

export class Orchestrator {
  private live = new Map<string, Live>();
  hours: HoursGate | null = null;
  waits: WaitGate | null = null;
  /** 지금 맥 자원(엔진이 채운다) — 나누기 정책이 여유 없을 때 늘리지 않게 */
  room: (() => Room) | null = null;
  private isClosed(teamId: string): boolean { return !!this.hours?.closed(teamId); }
  constructor(private deps: { cfg: AppConfig; store: Store; runner: TurnRunner; slots: HeavySlots; notifier: Notifier; accounts?: AccountManager; imageGen?: ImageGen; selfRepo?: SelfRepo | null; mcp?: { reg: McpRegistry; approvals: McpApprovals }; permitVisibility?: VisibilityFn }) {}

  /** 이 팀에 이미지 생성 도구를 줄까(설정에서 켜졌고 허용 범위이고 작업 폴더가 있으면) */
  private imageOn(team: TeamRow): boolean {
    return !!team.worktree_path && !!this.deps.imageGen?.allowed(team.id, team.project_id);
  }

  private L(teamId: string): Live {
    let l = this.live.get(teamId);
    if (!l) { l = { handle: null, subHandles: new Set(), loop: null, pending: [], reported: null, asked: null, pausePending: false, hardPaused: false, errors: 0, overlapsSent: new Set(), starting: false, cancelled: false, loginHold: [], approved: new Set(), approvedTask: new Set(), needs: new Map() }; this.live.set(teamId, l); }
    return l;
  }
  isRunning(teamId: string): boolean { const l = this.live.get(teamId); return !!(l?.loop || l?.starting); }
  isPausePending(teamId: string): boolean { return !!this.live.get(teamId)?.pausePending; }
  isHardPaused(teamId: string): boolean { return !!this.live.get(teamId)?.hardPaused; }
  rootPids(teamId: string): number[] {
    const l = this.live.get(teamId);
    const bg = this.teamAgentIds(teamId).map((id) => bgPid(id));
    if (!l) return bg.filter((p): p is number => typeof p === 'number');
    return [...bg, l.handle?.pid, ...[...l.subHandles].map((h) => h.pid)].filter((p, i, a): p is number => typeof p === 'number' && a.indexOf(p) === i);
  }
  private teamAgentIds(teamId: string): string[] { return this.deps.store.teamAgents(teamId).map((a) => a.id); }
  /** 뒤에서 도는 작업 하나만 끈다 */
  async stopBackground(teamId: string, id: string): Promise<boolean> {
    for (const a of this.teamAgentIds(teamId)) { const t = bgTasks(a).find((x) => x.id === id); if (t) { const ok = await stopBgTask(a, id); if (ok) this.deps.store.addMessage({ team_id: teamId, from_label: 'PO 엔진', kind: 'engine', body: st('뒤에서 돌던 작업을 끔 · {cmd}', { cmd: truncate(t.command ?? t.description, 160) }) }); return ok; } }
    return false;
  }
  /** 팀이 끝나 뒤에서 돌던 작업까지 닫는다 */
  private async closeLives(teamId: string): Promise<void> { await Promise.all(this.teamAgentIds(teamId).map((id) => this.deps.runner.closeLive?.(id))); }
  async idle(): Promise<void> { await Promise.all([...this.live.values()].map((l) => l.loop).filter(Boolean)); }

  /* ================= 생성 ================= */

  /** 승인된 제안으로 업무·팀·팀원을 만든다. 시작은 엔진이 한다(queued). */
  createFromProposal(proposalId: string, override: { roles?: TemplateRole[]; priority?: Priority; project_id?: string | null; budget_usd?: number | null } = {}): TeamRow {
    const { store } = this.deps;
    const p = store.getProposal(proposalId);
    if (!p) throw new Error(st('제안을 찾을 수 없습니다'));
    if (p.status !== 'pending') throw new Error(st('이미 처리된 제안입니다'));
    const roles = normalizeRoles(override.roles ?? p.roles);
    const projectId = override.project_id !== undefined ? override.project_id : p.project_id;
    const priority = override.priority ?? p.priority;
    const budget = override.budget_usd !== undefined ? override.budget_usd : p.budget_usd ?? store.getSettings().defaultBudgetUsd;
    if (projectId && !store.getProject(projectId)) throw new ConflictError(st('제안의 프로젝트가 등록되어 있지 않습니다. 카드에서 프로젝트를 고르세요.'));
    return store.db.transaction(() => this.createFromProposalTx(proposalId, p, roles, projectId, priority, budget))();
  }

  private createFromProposalTx(proposalId: string, p: NonNullable<ReturnType<Store['getProposal']>>, roles: TemplateRole[], projectId: string | null, priority: Priority, budget: number | null): TeamRow {
    const { store } = this.deps;
    const task = store.insertTask({ org_id: p.org_id ?? null, project_id: projectId, title: p.title, instruction: p.instruction, brief: p.brief, priority, template_id: p.template_id, budget_usd: budget });
    const team = store.insertTeam({ org_id: p.org_id ?? null, task_id: task.id, project_id: projectId, name: p.title, managed_by: 'po', lifetime: 'task', state: 'queued', priority, budget_usd: budget });
    this.createAgents(team, roles, store.getProject(projectId), false, '');
    store.updateProposal(proposalId, { status: 'approved', task_id: task.id, roles, priority, project_id: projectId, budget_usd: budget });
    const split = settleSplit(store, p.split, roles);
    if (p.reason || p.size || p.work_type || split) store.setKv(`compose:${team.id}`, { reason: p.reason ?? null, size: p.size ?? null, work_type: p.work_type ?? null, ...(split ? { split } : {}), ...(bigWork(p.work_type) ? { review: true } : {}) });
    store.addMessage({ team_id: team.id, from_label: 'PO', to_label: 'PM', kind: 'instruction', body: p.brief });
    todosOf(store).approved(proposalId, team.id); // 이 제안에 걸린 할 일은 그 팀에 보낸 것이 된다
    store.addDecision(team.id, 'user', 'approve', st('팀 구성 승인 · {roles}', { roles: roles.map((r) => `${r.name}(${r.model}${r.mode === 'session' && r.key !== 'pm' ? st('·독립') : ''})`).join(', ') }));
    // 제안에 적힌 선행 조건: 그것이 풀릴 때까지 시작하지 않는다
    for (const w of p.after ?? []) {
      try { this.waits?.register(team.id, { on: w.team_id, proposal_id: w.proposal_id, cond: w.cond, pr: w.pr, note: w.note }, '총괄', { force: true }); }
      catch (e) { store.addDecision(team.id, 'engine', 'wait', st('선행 조건을 등록하지 못함: {why}', { why: e instanceof Error ? e.message : String(e) })); }
    }
    store.addChat({ role: 'event', body: this.waits?.open(team.id) ? st('「{title}」 팀 생성 · {what}', { title: p.title, what: this.waits.label(team.id) }) : st('「{title}」 팀 생성 · {project} · 대기열에 들어감', { title: p.title, project: store.getProject(projectId)?.name ?? st('프로젝트 없음') }), team_id: team.id });
    return team;
  }

  createStanding(input: { org_id?: string | null; name: string; project_id: string | null; template_id: string | null; roles?: TemplateRole[]; brief: string; check_command?: string | null; check_interval_sec?: number | null; readable_team_ids?: string[] }): TeamRow {
    const { store } = this.deps;
    const tplId = store.getTemplate(input.template_id) ? input.template_id : input.roles ? null : 'tpl-ops';
    const roles = normalizeRoles(input.roles ?? store.getTemplate(input.template_id)?.roles ?? store.getTemplate('tpl-ops')!.roles);
    const team = store.insertTeam({
      org_id: input.org_id ?? null, name: input.name, project_id: input.project_id, managed_by: 'user', lifetime: 'standing', standing_brief: input.brief, state: 'idle', priority: 'urgent',
      check_command: input.check_command || null, check_interval_sec: input.check_interval_sec || null, readable_team_ids: JSON.stringify(input.readable_team_ids ?? []),
    });
    this.createAgents(team, roles, store.getProject(input.project_id), true, input.brief);
    store.setKv(`standing_tpl:${team.id}`, tplId);
    store.updateTeam(team.id, { last_heartbeat_at: nowIso() });
    store.addDecision(team.id, 'user', 'create', st('직속 팀 생성'));
    return store.getTeam(team.id)!;
  }

  /** 직속 팀 수정. 프로젝트·템플릿을 바꾸면 작업 폴더를 정리(패치 보관)하고 팀원 대화를 새로 시작한다. */
  async updateStanding(teamId: string, patch: { name?: string; brief?: string; check_command?: string | null; check_interval_sec?: number | null; readable_team_ids?: string[]; project_id?: string | null; template_id?: string }, by = '사용자'): Promise<void> {
    const { store, cfg } = this.deps;
    const t = store.getTeam(teamId);
    if (!t || t.lifetime !== 'standing') throw new Error(st('직속 팀이 아닙니다'));
    const curTpl = store.getKv<string | null>(`standing_tpl:${teamId}`, null);
    const projectChanged = patch.project_id !== undefined && (patch.project_id || null) !== t.project_id;
    const templateChanged = !!patch.template_id && patch.template_id !== curTpl;
    const newProjectId = projectChanged ? (patch.project_id || null) : t.project_id;
    const tpl = templateChanged ? store.getTemplate(patch.template_id!) : null;
    const actor = by === '총괄' ? 'agent' as const : 'user' as const;
    if (projectChanged || templateChanged) {
      if (this.isRunning(teamId) || t.state === 'running') throw new ConflictError(st('일하는 중에는 프로젝트·템플릿을 바꿀 수 없습니다. 멈추거나 끝난 뒤 바꾸세요.'));
      if (projectChanged && newProjectId && !store.getProject(newProjectId)) throw new ConflictError(st('프로젝트를 찾을 수 없습니다'));
      if (templateChanged && !tpl) throw new ConflictError(st('템플릿을 찾을 수 없습니다'));
    }
    store.updateTeam(teamId, {
      ...(patch.name ? { name: patch.name } : {}), ...(patch.brief !== undefined ? { standing_brief: patch.brief } : {}),
      ...(patch.check_command !== undefined ? { check_command: patch.check_command || null } : {}),
      ...(patch.check_interval_sec !== undefined ? { check_interval_sec: patch.check_interval_sec || null } : {}),
      ...(patch.readable_team_ids ? { readable_team_ids: JSON.stringify(patch.readable_team_ids) } : {}),
    });
    if (projectChanged) {
      const oldP = store.getProject(t.project_id);
      // 프로젝트 워크트리였으면 archive 처럼 변경을 패치로 남기고 지운다(standingDir 폴더는 그대로 둔다)
      await this.closeLives(teamId);
      if (oldP && t.worktree_path) {
        const patchFile = await saveWorktreePatch(cfg, t.worktree_path, t.base_sha, t.id).catch((e) => { log.warn(`패치 저장 실패 ${teamId}`, e); return null; });
        await removeWorktree(oldP.path, t.worktree_path);
        store.addCleanupLog({ project_id: t.project_id, team_id: teamId, kind: 'worktree', target: t.worktree_path, branch: t.branch, by, discarded: false, patch_path: patchFile?.path ?? null, patch_files: patchFile?.files ?? 0, note: st('프로젝트 변경으로 정리 · {what}', { what: patchFile ? st('변경 {n}개 파일을 패치로 보관', { n: patchFile.files }) : st('변경 없음') }) });
      }
      store.updateTeam(teamId, { project_id: newProjectId, worktree_path: null, branch: null, base_sha: null });
      store.addDecision(teamId, actor, 'project', st('프로젝트 변경: {from} → {to}', { from: oldP?.name ?? st('없음'), to: store.getProject(newProjectId)?.name ?? st('없음') }));
    }
    if (templateChanged && tpl) {
      const fresh = store.getTeam(teamId)!;
      this.rebuildAgents(fresh, normalizeRoles(tpl.roles));
      this.clearMemberKv(teamId); // 대화가 새로 시작되므로 구성 변경 예약·알림은 뜻이 없다
      store.setKv(`standing_tpl:${teamId}`, tpl.id);
      store.addDecision(teamId, actor, 'template', st('템플릿 변경: {from} → {to}', { from: store.getTemplate(curTpl)?.name ?? curTpl ?? st('알 수 없음'), to: tpl.name }));
    }
    if (projectChanged || templateChanged) {
      for (const a of store.teamAgents(teamId)) store.updateAgent(a.id, { session_id: null });
    }
    if (patch.brief !== undefined || projectChanged || templateChanged) this.refreshPrompts(store.getTeam(teamId)!);
    bus.changed('team');
  }

  /* ----- 만든 뒤 구성 바꾸기(직속·업무 팀) — 템플릿 변경과 달리 대화·작업 폴더를 그대로 이어 간다 ----- */

  private clearMemberKv(teamId: string): void { for (const k of ['members_req', 'members_note']) if (this.deps.store.getKv(`${k}:${teamId}`, null)) this.deps.store.setKv(`${k}:${teamId}`, null); }

  /** 바꾼 뒤 구성을 검증만 한다(바꾸지 않음) — 틀리면 ConflictError */
  planChange(teamId: string, picks: MemberPick[]): MemberPlan {
    const { store } = this.deps;
    const team = store.getTeam(teamId);
    if (!team) throw new ConflictError(st('팀이 없습니다'));
    if (team.state === 'archived' || (team.lifetime === 'task' && ['done', 'failed'].includes(team.state))) throw new ConflictError(st('끝난 팀의 구성은 바꿀 수 없습니다. 먼저 업무팀으로 복귀시키세요.'));
    const p = planMembers(listRoles(store), this.rolesOf(teamId), picks);
    if ('error' in p) throw new ConflictError(p.error);
    // 직속 팀을 만들 때와 달리 위험 영역도 본다: 상시 지시서가 위험 영역이면 검증 역할을 뺄 수 없다
    const task = store.getTask(team.task_id);
    const bad = checkTeam(store, p.roles, `${team.name}\n${task ? `${task.instruction}\n${task.brief}` : team.standing_brief ?? ''}`);
    if (bad) throw new ConflictError(st('안전 규칙: {reason}', { reason: bad }));
    return p;
  }

  /**
   * 구성 바꾸기: 쉬고 있으면 바로, 일하는 중이면 예약(DB 에 남아 재시작에도 유지).
   * 직속 팀은 다음 대기 때, 업무 팀은 지금 턴이 끝나는 대로(PM 에게 하던 단계를 마치고 턴을 끝내라고 알림) 적용하고 이어서 일한다.
   */
  setMembers(teamId: string, picks: MemberPick[], by: '사용자' | '총괄' = '사용자'): { status: 'applied' | 'queued' | 'same'; plan: MemberPlan } {
    const { store } = this.deps;
    const plan = this.planChange(teamId, picks);
    if (!planChanges(plan)) { if (store.getKv(`members_req:${teamId}`, null)) this.cancelMembers(teamId, by); return { status: 'same', plan }; }
    if (this.isRunning(teamId) || ['running', 'reviving'].includes(store.getTeam(teamId)!.state)) {
      store.setKv(`members_req:${teamId}`, { picks, by, at: nowIso() });
      const task = store.getTeam(teamId)!.lifetime === 'task';
      store.addDecision(teamId, by === '총괄' ? 'agent' : 'user', 'members', (task ? st('팀 구성 변경 예약({by}) · 지금 턴이 끝나면 {roles}', { by: st(by), roles: compositionLabel(plan.roles) }) : st('팀 구성 변경 예약({by}) · 다음 대기 때 {roles}', { by: st(by), roles: compositionLabel(plan.roles) })));
      if (task && this.isRunning(teamId)) this.pushNote(teamId, `${MEMBERS_NOTE} 팀 구성을 ${compositionLabel(plan.roles)} 로 바꾸는 것이 예약됐다. 맡긴 일이 돌고 있으면 결과까지 받고, 새 단계를 시작하기 전에 report 없이 턴을 끝내라. 바로 새 구성으로 이어서 진행하게 한다.`);
      bus.changed('team');
      return { status: 'queued', plan };
    }
    this.applyMembers(teamId, plan, by);
    return { status: 'applied', plan };
  }

  /** 예약 취소 — 예약이 없으면 false */
  cancelMembers(teamId: string, by: '사용자' | '총괄' = '사용자'): boolean {
    const { store } = this.deps;
    if (!store.getKv(`members_req:${teamId}`, null)) return false;
    store.setKv(`members_req:${teamId}`, null);
    { const l = this.live.get(teamId); if (l) l.pending = l.pending.filter((x) => !x.startsWith(MEMBERS_NOTE)); }
    store.addDecision(teamId, by === '총괄' ? 'agent' : 'user', 'members', st('팀 구성 변경 예약 취소({by})', { by: st(by) }));
    bus.changed('team');
    return true;
  }

  /** 예약해 둔 구성 변경을 적용한다(턴이 끝났을 때 · 깨우기 직전 · 재시작 뒤). 그사이 규칙에 안 맞게 됐으면 버리고 알린다 */
  private applyReserved(teamId: string, betweenTurns = false): void {
    const { store } = this.deps;
    const r = store.getKv<{ picks: MemberPick[]; by: '사용자' | '총괄' } | null>(`members_req:${teamId}`, null);
    if (!r || (this.isRunning(teamId) && !betweenTurns)) return;
    store.setKv(`members_req:${teamId}`, null);
    const team = store.getTeam(teamId);
    if (!team || team.state === 'archived' || (team.lifetime === 'task' && ['done', 'failed'].includes(team.state))) return;
    try {
      const plan = this.planChange(teamId, r.picks);
      if (planChanges(plan)) this.applyMembers(teamId, plan, r.by);
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      log.warn(`예약한 구성 변경 실패 ${teamId}: ${why}`);
      store.addDecision(teamId, 'engine', 'members', st('예약한 팀 구성 변경을 적용하지 못함: {why}', { why }));
      store.addChat({ org_id: team.org_id ?? undefined, role: 'event', tone: 'warn', team_id: teamId, body: `${team.name} · ${st('예약한 팀 구성 변경을 적용하지 못함: {why}', { why })}` });
      bus.changed('team');
    }
  }

  private applyMembers(teamId: string, plan: MemberPlan, by: '사용자' | '총괄'): void {
    const { store } = this.deps;
    const team = store.getTeam(teamId)!;
    const project = store.getProject(team.project_id);
    const before = this.rolesOf(teamId);
    store.db.transaction(() => {
      const pm = store.agentByRole(teamId, 'pm')!;
      store.updateAgent(pm.id, { role_name: plan.roles.find((r) => r.key === 'pm')!.name });
      for (const r of plan.removed) { const a = store.agentByRole(teamId, r.key); if (a) store.retireAgent(a); }
      for (const r of plan.added) store.insertAgent({ team_id: teamId, role_key: r.key, role_name: r.name, model: r.model, run_mode: r.mode, parent_agent_id: r.mode === 'subagent' ? pm.id : null, system_prompt: rolePrompt(r, project), allowed_tools: presetTools(r.tools) });
      store.setKv(`roles:${teamId}`, plan.roles);
      if (team.lifetime === 'standing') store.setKv(`standing_tpl:${teamId}`, null); // 이제 템플릿 그대로가 아니다(같은 템플릿을 다시 골라 되돌릴 수 있게)
      // PM 에게는 다음 턴에 알린다(깨우지 않음). 그 전에 또 바뀌면 처음 구성과 비교해 한 번에
      const note = store.getKv<{ from: TemplateRole[] } | null>(`members_note:${teamId}`, null);
      if (!note && (team.lifetime === 'standing' || pm.session_id)) store.setKv(`members_note:${teamId}`, { from: before });
      store.addDecision(teamId, by === '총괄' ? 'agent' : 'user', 'members', st('팀 구성 변경({by}) · {from} → {to}', { by: st(by), from: compositionLabel(before), to: compositionLabel(plan.roles) }));
      const names = (l: TemplateRole[]) => l.map((r) => r.name).join(', ');
      store.addMessage({ team_id: teamId, from_label: 'PO 엔진', kind: 'engine', body: [st('팀 구성 변경({by}) · {from} → {to}', { by: st(by), from: compositionLabel(before), to: compositionLabel(plan.roles) }), plan.added.length && st('추가: {names}', { names: names(plan.added) }), plan.removed.length && st('제거: {names}', { names: names(plan.removed) }), st('유지: {names}', { names: names(plan.kept) })].filter(Boolean).join('\n') });
    })();
    this.refreshPrompts(store.getTeam(teamId)!);
    bus.changed('team');
  }

  /** 다음 턴 앞에 붙일 구성 변경 알림(한 번만) */
  private takeMembersNote(teamId: string): string {
    const { store } = this.deps;
    const n = store.getKv<{ from: TemplateRole[] } | null>(`members_note:${teamId}`, null);
    if (!n) return '';
    store.setKv(`members_note:${teamId}`, null);
    const now = this.rolesOf(teamId);
    if (JSON.stringify(now) === JSON.stringify(n.from)) return ''; // 바꿨다가 되돌렸다
    const gone = n.from.filter((r) => !now.some((x) => x.key === r.key));
    const fresh = now.filter((r) => !n.from.some((x) => x.key === r.key));
    const does = (r: TemplateRole) => listRoles(store).find((d) => d.key === roleOf(r))?.description ?? '';
    const line = (r: TemplateRole) => `- ${r.name}(${r.key})${fresh.includes(r) ? ' · 새로 옴' : ''}: ${does(r) || r.tools}${r.key === 'pm' ? '' : r.mode === 'session' ? ' · 독립 세션 → delegate' : ' · 서브에이전트 → Agent'}${r.note ? ` · 덧붙임: ${truncate(r.note, 300)}` : ''}`;
    return `[플랫폼] 팀 구성이 바뀌었다. 지금까지의 대화·작업 폴더·브랜치는 그대로다.${gone.length ? ` 빠진 팀원: ${gone.map((r) => `${r.name}(${r.key})`).join(', ')} — 더는 부를 수 없다.` : ''}\n지금 구성:\n${now.map(line).join('\n')}\n${isSolo(now) ? '이제 팀원 없이 네가 직접 끝까지 한다.' : '앞으로 이 구성으로 나눠 맡기고, 검증 역할이 있으면 알맞은 때 검증을 받아라.'}\n\n`;
  }

  /** 새 역할 구성으로 팀원을 맞춘다: PM 은 그대로 두고 고치며, 같은 역할 키는 고쳐 쓰고, 없어진 역할은 지우고, 새 역할은 만든다. */
  private rebuildAgents(team: TeamRow, roles: TemplateRole[]): void {
    const { store } = this.deps;
    const project = store.getProject(team.project_id);
    store.db.transaction(() => {
      const pmRole = roles.find((r) => r.key === 'pm')!;
      const pm = store.agentByRole(team.id, 'pm')!;
      store.updateAgent(pm.id, { role_name: pmRole.name, model: pmRole.model, session_id: null });
      const existing = new Map(store.teamAgents(team.id).filter((a) => a.role_key !== 'pm').map((a) => [a.role_key, a]));
      for (const r of roles.filter((r) => r.key !== 'pm')) {
        const fields = { role_name: r.name, model: r.model, run_mode: r.mode, parent_agent_id: r.mode === 'subagent' ? pm.id : null, system_prompt: rolePrompt(r, project), allowed_tools: JSON.stringify(presetTools(r.tools)), session_id: null };
        const a = existing.get(r.key);
        if (a) { store.updateAgent(a.id, fields); existing.delete(r.key); }
        else store.insertAgent({ team_id: team.id, role_key: r.key, role_name: r.name, model: r.model, run_mode: r.mode, parent_agent_id: fields.parent_agent_id, system_prompt: fields.system_prompt, allowed_tools: presetTools(r.tools) });
      }
      for (const a of existing.values()) store.deleteAgent(a.id);
      store.setKv(`roles:${team.id}`, roles);
    })();
  }

  /**
   * 도중 확장: 1인 팀(PM 없음)에 PM·QA 등을 더한다. 지금 세션(지금까지의 작업·맥락)은 그대로 PM 이 되고,
   * 같은 작업 폴더에서 새 팀원에게 나눠 맡긴다. 안전 규칙(상한·위험 영역 검증·권한)은 새 팀과 같다.
   */
  /** 확장 구성을 검증만 한다(바꾸지 않음) — 틀리면 ConflictError. 카드 미리보기·직접 적용 공용 */
  planExpand(teamId: string, picks: MemberPick[]): TemplateRole[] {
    const { store } = this.deps;
    const team = store.getTeam(teamId);
    if (!team) throw new Error(st('팀이 없습니다'));
    if (['done', 'failed', 'archived'].includes(team.state)) throw new ConflictError(st('끝난 팀은 넓힐 수 없습니다. 새 업무로 맡기세요.'));
    const cur = this.rolesOf(teamId);
    if (!isSolo(cur)) {
      // 여러 명인 팀: 바꾼 뒤 전체 구성을 받아 더하기만 한다(빼기는 구성 바꾸기로)
      if (!picks.length) throw new ConflictError(st('여러 명인 팀을 넓히려면 더한 뒤의 전체 구성을 적어야 합니다'));
      const p = this.planChange(teamId, picks);
      if (p.removed.length) throw new ConflictError(st('넓히기는 더하기만 합니다. 빠지는 팀원: {names}. 빼려면 구성 바꾸기를 쓰세요.', { names: p.removed.map((r) => r.name).join(', ') }));
      if (!p.added.length) throw new ConflictError(st('이미 그 구성입니다'));
      return p.roles;
    }
    const want = (picks.length ? picks : [{ role: 'pm' }, { role: 'dev' }, { role: 'qa' }]).filter((x) => (x.count ?? 1) > 0).map((x) => ({ ...x }));
    if (!want.some((x) => x.role === 'pm')) want.unshift({ role: 'pm' });
    if (!want.some((x) => x.role !== 'pm')) throw new ConflictError(st('PM 말고 더할 역할이 없습니다'));
    const a = assemble(store, want);
    if ('error' in a) throw new ConflictError(a.error);
    const task = team.task_id ? store.getTask(team.task_id) : null;
    const bad = checkTeam(store, a.roles, `${team.name}\n${task?.instruction ?? ''}\n${task?.brief ?? team.standing_brief ?? ''}`, { standing: team.lifetime === 'standing' });
    if (bad) throw new ConflictError(st('안전 규칙: {reason}', { reason: bad }));
    const pm = store.agentByRole(teamId, 'pm')!;
    // PM 은 지금 세션·모델 그대로(맥락을 잃지 않게) — 이름과 지시문만 PM 으로
    return a.roles.map((r) => (r.key === 'pm' ? { ...r, model: pm.model as TemplateRole['model'] } : r));
  }

  expandTeam(teamId: string, picks: MemberPick[], by: '사용자' | '총괄', reason = ''): TemplateRole[] {
    const { store } = this.deps;
    const roles = this.planExpand(teamId, picks);
    if (!isSolo(this.rolesOf(teamId))) {
      const r = this.setMembers(teamId, picks, by);
      store.setKv(`expand_req:${teamId}`, null);
      // 쉬던 팀은 깨우지 않는다(다음 턴 앞에 알림이 붙는다)
      if (reason) store.addDecision(teamId, by === '총괄' ? 'agent' : 'user', 'expand', st('팀 확장({by}) · {roles}{why}', { by, roles: compositionLabel(r.plan.roles), why: ` · ${truncate(reason, 200)}` }));
      return roles;
    }
    const team = store.getTeam(teamId)!;
    const project = store.getProject(team.project_id);
    const pm = store.agentByRole(teamId, 'pm')!;
    store.db.transaction(() => {
      store.updateAgent(pm.id, { role_name: roles.find((r) => r.key === 'pm')!.name });
      for (const r of roles.filter((r) => r.key !== 'pm')) {
        store.insertAgent({ team_id: teamId, role_key: r.key, role_name: r.name, model: r.model, run_mode: r.mode, parent_agent_id: r.mode === 'subagent' ? pm.id : null, system_prompt: rolePrompt(r, project), allowed_tools: presetTools(r.tools) });
      }
      store.setKv(`roles:${teamId}`, roles);
      const c = store.getKv<{ reason?: string | null; size?: string | null; work_type?: string | null } | null>(`compose:${teamId}`, null);
      store.setKv(`compose:${teamId}`, { ...(c ?? {}), reason: reason ? `${c?.reason ? `${c.reason} → ` : ''}${st('확장')}: ${reason}` : c?.reason ?? null, size: c?.size ?? null, work_type: c?.work_type ?? null, expanded: true });
      store.setKv(`expand_req:${teamId}`, null);
      store.addDecision(teamId, by === '총괄' ? 'agent' : 'user', 'expand', st('팀 확장({by}) · {roles}{why}', { by, roles: compositionLabel(roles), why: reason ? ` · ${truncate(reason, 200)}` : '' }));
    })();
    this.refreshPrompts(store.getTeam(teamId)!);
    bus.changed('team');
    const names = roles.filter((r) => r.key !== 'pm').map((r) => `${r.key}(${r.name}${r.mode === 'session' ? '·독립 세션 → delegate' : '·서브에이전트 → Agent'})`).join(', ');
    const note = `[플랫폼] 팀이 확장됐다(${by} 승인). 이제 너는 이 팀의 PM 이다. 지금까지 한 작업·맥락·작업 폴더(같은 worktree)는 그대로다. 새 팀원: ${names}. 남은 일을 할 일 목록으로 다시 정리하고(set_plan), 나눠 맡기고, 검증 역할에게 확인을 받은 뒤 report 해라.`;
    try { this.message(teamId, note, 'po', 'instruction'); } catch (e) { log.warn(`확장 알림 실패 ${teamId}`, e); }
    return roles;
  }

  private createAgents(team: TeamRow, roles: TemplateRole[], project: Project | null, standing: boolean, brief: string): void {
    const { store } = this.deps;
    const pmRole = roles.find((r) => r.key === 'pm')!;
    const pm = store.insertAgent({ team_id: team.id, role_key: 'pm', role_name: pmRole.name, model: pmRole.model, run_mode: 'session', system_prompt: pmPrompt({ roles, project, standing, standingBrief: brief }), allowed_tools: [] });
    for (const r of roles.filter((r) => r.key !== 'pm')) {
      store.insertAgent({ team_id: team.id, role_key: r.key, role_name: r.name, model: r.model, run_mode: r.mode, parent_agent_id: r.mode === 'subagent' ? pm.id : null, system_prompt: rolePrompt(r, project), allowed_tools: presetTools(r.tools) });
    }
    store.setKv(`roles:${team.id}`, roles);
  }

  /** 끝에 독립 검토를 한 번 받는 팀인가 — 큰 일로 만든 팀만(표시가 없는 예전 팀은 그대로) · 검증 역할이 있는 동안은 그 역할이 대신하고, 빠지면 다시 필요하다 */
  private reviews(teamId: string): boolean {
    const c = this.deps.store.getKv<{ review?: boolean; work_type?: import('../../shared/roles.ts').WorkType | null } | null>(`compose:${teamId}`, null);
    return !!c?.review && wantsReview(listRoles(this.deps.store), c.work_type, this.rolesOf(teamId));
  }
  /** 끝난 독립 검토 수(since 뒤 · 없으면 이 팀 전체) */
  private reviewCount(teamId: string, since = ''): number {
    return (this.deps.store.db.prepare("SELECT count(*) n FROM runs WHERE team_id = ? AND tool IN ('Agent', 'Task') AND command = ? AND status = 'ok' AND started_at >= ?").get(teamId, REVIEW_KEY, since) as { n: number }).n;
  }
  private jobStart(teamId: string): string {
    return (this.deps.store.db.prepare('SELECT started_at FROM team_progress WHERE team_id = ?').get(teamId) as { started_at: string } | undefined)?.started_at ?? '';
  }
  /** 만든 맥락과 분리된 읽기 전용 검토 담당(팀원으로 세지 않는다 · 기록은 담당 세션에 붙는다) */
  private reviewer(team: TeamRow, project: Project | null, lead: AgentRow): NonNullable<TurnSpec['subagents']>[string] {
    const def = getRole(this.deps.store, 'review') ?? BUILTIN_ROLES.find((r) => r.key === 'review')!;
    const role: TemplateRole = { key: REVIEW_KEY, name: '독립 검토', model: def.model, mode: 'subagent', tools: 'read', prompt: def.prompt };
    return { description: '독립 검토(읽기 전용) · 구현과 검사를 마친 뒤 한 번만', prompt: reviewerPrompt(role, project), model: def.model, tools: [...presetTools('read'), 'Bash'], roleAgentId: lead.id, roleName: role.name, readOnly: true };
  }

  /** 지시문은 만들 때 고정하지 않고 턴마다 현재 코드 기준으로 다시 만든다(오래 사는 직속 팀도 규칙 변경을 받는다). */
  private refreshPrompts(team: TeamRow): void {
    const { store } = this.deps;
    const roles = this.rolesOf(team.id);
    if (!roles.length) return;
    const project = store.getProject(team.project_id);
    for (const a of store.teamAgents(team.id)) {
      const want = a.role_key === 'pm'
        ? pmPrompt({ roles, project, standing: team.lifetime === 'standing', standingBrief: team.standing_brief ?? '', review: this.reviews(team.id) })
        : (() => { const r = roles.find((x) => x.key === a.role_key); return r ? rolePrompt(r, project) : a.system_prompt; })();
      if (want !== a.system_prompt) store.updateAgent(a.id, { system_prompt: want });
    }
  }

  /** 팀 작업 환경: 격리(기본) / 내 Claude Code 와 동일 */
  private envFor(team: TeamRow, project: Project | null): { envMine: boolean; userMcp?: boolean; blocked: string[]; approval?: TurnSpec['approval']; extraWritable: string[]; note: string; superRelaxed?: TurnSpec['superRelaxed'] } {
    const base = [...effectiveBlocked(project), ...(project?.deps_strategy === 'symlink' ? DEPS_MUTATE : [])];
    const l = this.L(team.id);
    const taken = {
      take: (cmd: string) => l.approved.delete(cmd) || l.approvedTask.has(cmd),
      denied: (cmd: string, v: { why: string; outside?: string }) => { l.needs.delete(cmd); l.needs.set(cmd, v); if (l.needs.size > 50) l.needs.delete(l.needs.keys().next().value!); },
    };
    // 슈퍼 권한: 돈이 오가는 일만 사람 승인, 나머지 막을·승인 명령은 그대로 실행(안전 하위 옵션 패턴만 계속 막음) · 자동 허용은 기록
    const sup = superOf(this.deps.store, team.org_id);
    if (sup) {
      const org = team.org_id ?? 'o-default';
      const mine = team.env_mode === 'mine';
      const memories = mine ? (project ? project.memory_paths : this.deps.store.listProjects().flatMap((p) => p.memory_paths)) : [];
      return {
        envMine: mine, userMcp: mine && !!this.deps.store.getOrg(org)?.user_mcp, blocked: superBlocked(sup, [...(project?.protected_branches ?? []), project?.base_ref ?? '']), extraWritable: memories,
        approval: { patterns: [], judge: (cmd) => { const h = moneyCommand(cmd); return h && moneyWhy(h); }, ...taken },
        superRelaxed: { patterns: base, log: (cmd) => logSuper(this.deps.store, org, team.id, 'command', cmd) },
        note: `\n\n## 슈퍼 권한(이 조직 · ${sup.until ? `${sup.until.slice(0, 16).replace('T', ' ')} UTC 까지` : '계속'})\n- 돈이 오가는 일(결제·구매·구독·송금·환불·결제 수단·유료 플랜·광고비)만 mcp__hivelane__request_approval 로 사람 승인을 받는다. node x.js·npm run x 처럼 플랫폼이 내용을 알 수 없는 실행은 자동으로 막히지 않으니, 실제로 돈이 나가는 스크립트면 실행 전에 money: true 로 직접 요청한다. 작업 폴더 밖에 쓰는 명령도 같은 방법으로 승인을 받는다. 그 밖의 명령·push·릴리스·배포는 묻지 않고 실행된다(모두 기록된다).${sup.safeDestructive ? '\n- 그래도 강제·삭제 push, 보호 브랜치 push, 루트·홈 rm -rf, DB drop/truncate 는 막힌다.' : ''}${sup.safeSecrets ? '\n- 비밀값·토큰을 밖으로 보내는 명령은 막힌다.' : ''}\n- 임시 권한(request_tools)은 바로 받는다. 위험한 일은 스스로 한 번 더 확인하고 한다.`,
      };
    }
    if (team.env_mode !== 'mine') {
      // 격리 팀: 운영 DB·배포는 그대로 막고, GitHub 릴리스(만들기·올리기·고치기)만 사람 승인 1회 뒤 실행
      const release = base.filter((p) => p === GH_RELEASE_APPROVAL);
      if (!release.length) return { envMine: false, blocked: base, extraWritable: [], approval: { patterns: [], ...taken }, note: '' };
      return {
        envMine: false, blocked: base.filter((p) => p !== GH_RELEASE_APPROVAL), extraWritable: [],
        approval: { patterns: release, ...taken },
        note: '\n\n## GitHub 릴리스\n- `gh release create|upload|edit` 는 mcp__hivelane__request_approval 로 사람 승인을 받은 뒤 같은 명령을 그대로 한 번 실행한다. `gh release delete` 등 막힌 명령은 승인해도 실행되지 않는다(사람이 직접 실행).',
      };
    }
    const { hard, approval } = splitApproval(base);
    const memories = project ? project.memory_paths : this.deps.store.listProjects().flatMap((p) => p.memory_paths);
    // 사용자 Claude Code 의 MCP·플러그인 서버는 조직 옵션을 켰을 때만(claude.ai 계정 연결은 늘 차단)
    const userMcp = !!this.deps.store.getOrg(team.org_id ?? 'o-default')?.user_mcp;
    return {
      envMine: true, userMcp, blocked: hard, extraWritable: memories,
      approval: { patterns: approval, ...taken },
      note: `\n\n## 작업 환경: 사용자의 Claude Code 와 동일\n- 사용자 전역 설정·플러그인·스킬${userMcp ? '·MCP 도구' : ''}를 쓸 수 있다${userMcp ? '' : '(사용자 MCP 서버는 조직 설정에서 허용하지 않아 꺼져 있다)'}. 프로젝트 메모리 폴더(${memories.join(', ') || '없음'})에 기억을 쓸 수 있다.\n- 운영 DB·배포·인프라 명령(${approval.join(' · ') || '없음'})은 mcp__hivelane__request_approval 로 사람 승인을 받은 뒤에만 실행된다. 승인 없이 실행하면 거부된다.\n- 외부 서비스(슬랙·노션·GitHub 등)에 글을 쓰거나 보내는 일은 사용자가 시켰을 때만 한다.`,
    };
  }

  /** 이 팀·역할이 쓸 외부 MCP(조직이 켠 연결 ∩ 역할 권한) */
  private async external(team: TeamRow, roleKey: string, accountId?: string | null): Promise<SessionMcp | null> {
    const m = this.deps.mcp;
    if (!m) return null;
    const roles = this.rolesOf(team.id);
    const role = roles.find((r) => r.key === roleKey) ?? null;
    const w: Who = { orgId: team.org_id ?? 'o-default', teamId: team.id, who: 'team' };
    const s = await m.reg.forSession(w, (service) => roleAccess(role, service, isSolo(roles)), accountId, roleKey).catch((e) => { log.warn('외부 연결 준비 실패', e); return null; });
    if (!s || (!Object.keys(s.servers).length && !s.artifacts)) return null;
    return { ...s, gate: s.gate };
  }

  private withExternal(spec: TurnSpec, ext: SessionMcp | null): TurnSpec {
    if (!ext) return spec;
    const team = spec.team!;
    const w: Who = { orgId: team.org_id ?? 'o-default', teamId: team.id, who: 'team' };
    return {
      ...spec,
      mcpServers: { ...(spec.mcpServers ?? {}), ...ext.servers },
      allowedTools: [...spec.allowedTools, ...ext.allowed],
      systemAppend: spec.systemAppend + ext.note,
      ...(ext.artifacts ? { claudeArtifacts: true } : {}),
      ...(ext.after ? { mcpAfter: ext.after } : {}),
      mcpGate: async (tool, input, signal) => {
        const wait = await ext.before?.(tool, signal, input);
        if (wait) return { allow: false, reason: wait };
        const g = ext.gate(tool, input);
        if (!('ask' in g)) return g.allow ? { allow: true } : { allow: false, reason: g.reason };
        return this.askExternal(w, g.ask, signal);
      },
    };
  }

  /** 외부 연결 쓰기 승인 카드(팀 질문) — 사람이 답할 때까지 그 도구 호출이 기다린다 */
  private async askExternal(w: Who, ask: Extract<GateResult, { ask: unknown }>['ask'], signal: AbortSignal): Promise<{ allow: true } | { allow: false; reason: string }> {
    const { store, notifier } = this.deps;
    const teamId = w.teamId!;
    // 브라우저: 지금 화면 스크린샷을 카드에 붙인다(실패하면 없이)
    const shot = ask.shot ? await ask.shot().catch(() => null) : null;
    const pend = this.deps.mcp!.approvals.wait(w, { ...ask, preview: shot ? `${ask.preview}\n[shot] ${shot}` : ask.preview }, signal);
    const danger = ask.cls === 'danger';
    const text = st('외부 연결 「{label}」에서 `{tool}` 을(를) 실행해도 될까요?{danger}\n\n{preview}', { label: ask.label, tool: ask.tool, danger: danger ? st(' (위험 항목 · 매번 승인)') : st(' (처음 한 번 허락하면 다음부터 자동)'), preview: '```\n' + ask.preview + '\n```' }) + (shot ? `\n\n[${st('지금 화면 보기')}](/api/mcp/browser/${encodeURIComponent(w.orgId)}/shots/${shot})` : '') + (ask.site ? `\n\n${st('이 사이트 모두 허락')}: ${st(SITE_WARN)}` : '');
    const options = choicesFor(ask.cls, ask.site).map((c) => choiceText(c, ask.site));
    const prev = store.getTeam(teamId);
    store.updateTeam(teamId, { state: 'waiting_human', question: JSON.stringify({ text, options, asked_at: nowIso(), kind: 'mcp', approval_id: pend.id }) });
    store.addMessage({ team_id: teamId, from_label: 'PM', to_label: '사용자', kind: 'question', body: text });
    store.addPoEvent('ask_human', teamId, { question: text, kind: 'approval' });
    // 사람만 답할 것 → 팀 알림(그 카드로)
    void notifier.send({ title: st('외부 연결 승인 필요'), body: `${prev?.name ?? ''}: ${ask.label} · ${ask.tool}`, level: 'crit', url: `/#team-${teamId}`, tag: `ask-${teamId}`, scope: `team:${teamId}` });
    const choice = await pend.done;
    const cur = store.getTeam(teamId);
    if (cur && parseJson<{ approval_id?: string } | null>(cur.question, null)?.approval_id === pend.id) store.updateTeam(teamId, { state: 'running', question: null });
    if (choice === 'deny') return { allow: false, reason: st('사람이 거절했습니다: {label} · {tool}. 다른 방법을 찾거나 사람에게 물어라.', { label: ask.label, tool: ask.tool }) };
    return { allow: true };
  }

  /** 사람이 승인한 임시 도구(업무가 끝나면 회수) */
  grants(teamId: string): string[] {
    return this.deps.store.getKv<string[]>(`grant:${teamId}`, []);
  }

  private revokeGrants(teamId: string): void {
    this.L(teamId).approvedTask.clear();
    const g = this.grants(teamId);
    if (!g.length) return;
    this.deps.store.setKv(`grant:${teamId}`, []);
    this.deps.store.addDecision(teamId, 'engine', 'revoke', st('임시 권한 회수: {tools}', { tools: g.join(', ') }));
  }

  rolesOf(teamId: string): TemplateRole[] {
    return this.deps.store.getKv<TemplateRole[]>(`roles:${teamId}`, []);
  }

  /* ================= 시작·루프 ================= */

  /** 엔진이 부른다: queued → running. 서버 재시작 뒤 이어가기도 여기로 온다. */
  async start(teamId: string): Promise<void> {
    const { store } = this.deps;
    const team = store.getTeam(teamId);
    if (!team || this.isRunning(teamId)) return;
    if (this.isClosed(teamId)) { this.holdForHours(teamId); return; }
    if (restartGate.hold) return; // 서버 재시작을 기다리는 중 — 대기열에 그대로 두면 다시 뜬 뒤(또는 취소하면) 엔진이 시작한다
    // 아직 시작한 적 없는 팀은 선행 조건이 풀릴 때까지 시작하지 않는다(일하던 팀은 하던 턴을 이어 간 뒤 다시 기다린다)
    if (this.waits?.open(teamId) && !store.agentByRole(teamId, 'pm')?.session_id) { this.holdForWait(teamId); return; }
    const byHours = this.hoursQueued.delete(teamId);
    const byLogin = this.loginQueued.delete(teamId);
    store.updateTeam(teamId, { state: 'running', started_at: team.started_at ?? nowIso(), error: null, paused_reason: null, pause_kind: null });
    const pm = store.agentByRole(teamId, 'pm')!;
    const l = this.L(teamId);
    l.starting = true;
    l.errors = 0;
    try {
      await this.ensureWorkspace(teamId);
    } catch (e) {
      l.starting = false;
      const msg = e instanceof Error ? e.message : String(e);
      store.updateTeam(teamId, { state: 'failed', error: st('작업 공간 준비 실패: {msg}', { msg }), finished_at: nowIso() });
      this.waits?.changed(teamId);
      store.addDecision(teamId, 'engine', 'fail', st('작업 공간 준비 실패: {msg}', { msg }));
      this.lead(team.org_id, { title: st('팀 시작 실패'), body: `${team.name}: ${msg}`, level: 'crit', url: `/#team-${teamId}` });
      return;
    }
    l.starting = false;
    const fresh = store.getTeam(teamId)!;
    // 준비하는 동안 중단·멈춤됐으면 시작하지 않는다
    if (fresh.state !== 'running' || fresh.pause_kind) { bus.changed('team'); return; }
    const task = store.getTask(fresh.task_id);
    const prompt = pm.session_id
      ? this.waits?.hasNote(teamId) ? '하던 일을 이어서 진행해라. 할 일 목록과 지금까지의 진행을 먼저 확인해라.' : byHours ? HOURS_RESUME : byLogin ? LOGIN_RESUME : '서버가 다시 시작되어 이어서 진행한다. 할 일 목록과 지금까지의 진행을 확인하고 남은 일을 계속해라.'
      : `## 업무\n${task?.title ?? fresh.name}\n\n## 지시(brief)\n${task?.brief || task?.instruction || fresh.standing_brief}\n\n작업 디렉토리: ${fresh.worktree_path}\n먼저 set_plan 으로 할 일을 정해라.`;
    this.kick(teamId, prompt);
    this.replayDeferred(teamId);
  }

  private async ensureWorkspace(teamId: string): Promise<void> {
    const { store, cfg } = this.deps;
    const team = store.getTeam(teamId)!;
    if (team.worktree_path) return;
    const project = store.getProject(team.project_id);
    const pm = store.agentByRole(teamId, 'pm')!;
    if (!project) {
      const dir = join(team.lifetime === 'standing' ? cfg.standingDir : join(cfg.worktreesDir, '_none'), team.id);
      mkdirSync(dir, { recursive: true });
      store.updateTeam(teamId, { worktree_path: dir });
      return;
    }
    store.updateAgent(pm.id, { state: 'busy', current_step: st('worktree 준비 중') });
    const key = team.task_id ?? team.id;
    const wt = await addWorktree(project.path, project.base_ref, join(cfg.worktreesDir, slug(project.name), key), `hivelane/${key}`);
    store.updateTeam(teamId, { worktree_path: wt.path, branch: wt.branch, base_sha: wt.baseSha });
    store.addDecision(teamId, 'engine', 'worktree', `${wt.branch} ← ${project.base_ref} (${wt.baseSha.slice(0, 8)})`);
    store.updateAgent(pm.id, { current_step: st('의존성 준비 중') });
    const deps = await prepareDeps(project.path, wt.path, project.deps_strategy);
    const parts = [deps.linked.length && st('링크 {n}', { n: deps.linked.length }), deps.installed.length && st('설치 {n}', { n: deps.installed.length }), deps.failed.length && st('실패 {dirs}', { dirs: deps.failed.map((f) => f.dir).join(', ') })].filter(Boolean);
    if (parts.length) store.addDecision(teamId, 'engine', 'deps', `node_modules ${parts.join(' · ')}`);
    store.updateAgent(pm.id, { state: 'idle', current_step: st('시작 준비 완료') });
  }

  /** PM 턴 루프를 띄운다(이미 돌고 있으면 메시지로 쌓는다). */
  private kick(teamId: string, prompt: string): void {
    const l = this.L(teamId);
    if (l.loop) { l.pending.push(prompt); l.handle?.flush?.(); return; }
    l.reported = null; l.asked = null; l.pausePending = false; l.loginHold = [];
    l.pending = l.pending.filter((x) => !x.startsWith(HOURS_NOTE) && !x.startsWith(MEMBERS_NOTE)); // 지난 마감·구성 변경 알림은 버린다
    // 새 일이면 진행률을 새로 시작하고, 비슷한 과거 일의 AI 실측을 예상 근거로 붙인다
    try {
      const team = this.deps.store.getTeam(teamId);
      if (team) {
        const asked = this.askerOf(teamId).body;
        const task = this.deps.store.getTask(team.task_id);
        const basis = beginJob(this.deps.store, team, (asked || task?.title || prompt).slice(0, 300));
        if (basis) prompt = `${prompt}\n\n${basis}`;
        else { const nudge = estimateNudge(this.deps.store, teamId); if (nudge) prompt = `${prompt}\n\n${nudge}`; }
      }
    } catch (e) { log.warn('진행률 시작 실패', e); }
    prompt = this.takeMembersNote(teamId) + (this.waits?.takeNote(teamId) ?? '') + prompt;
    l.loop = this.loop(teamId, prompt).catch((e) => {
      log.error(`루프 예외 ${teamId}`, e);
      const t = this.deps.store.getTeam(teamId);
      if (t && t.state === 'running') {
        const msg = e instanceof Error ? e.message : String(e);
        this.deps.store.updateTeam(teamId, { state: t.lifetime === 'standing' ? 'down' : 'waiting_human', error: msg, question: JSON.stringify({ text: st('내부 오류로 멈췄습니다: {msg}', { msg: truncate(msg, 300) }), options: [st('다시 시도'), st('여기서 마무리')], asked_at: nowIso() }) });
      }
    }).finally(() => { l.loop = null; l.handle = null; this.applyReserved(teamId); this.redeliver(teamId); bus.changed('team'); });
  }

  /** 보고를 마치는 순간 온 지시가 묻히지 않게: 턴이 끝났는데 못 전한 지시가 남아 있으면 이어서 전한다 */
  private redeliver(teamId: string): void {
    const l = this.L(teamId);
    const t = this.deps.store.getTeam(teamId);
    const kind = parseJson<{ kind?: string } | null>(t?.question, null)?.kind;
    if (!t || l.loop || restartGate.hold || !((t.state === 'idle' && !t.question) || (t.state === 'waiting_human' && kind === 'close'))) return;
    const own = (x: string) => /^(사용자|총괄) 직접 지시: /.test(x);
    const msgs = l.pending.filter(own);
    if (!msgs.length) return;
    l.pending = l.pending.filter((x) => !own(x));
    this.message(teamId, msgs.map((x) => x.replace(/^\S+ 직접 지시: /, '')).join('\n\n'), msgs.some((x) => x.startsWith('사용자')) ? 'user' : 'po', 'instruction', { silent: true });
  }

  private async loop(teamId: string, firstPrompt: string): Promise<void> {
    const { store } = this.deps;
    const l = this.L(teamId);
    let prompt = firstPrompt;
    for (;;) {
      const team = store.getTeam(teamId);
      if (!team) return;
      let pm = store.agentByRole(teamId, 'pm')!;
      if (restartGate.hold) { this.holdForRestart(teamId, prompt); return; }
      // 역할에 고른 AI 계정 — 바뀌었으면 세션을 끊고 요약으로 새로 시작
      const bound = this.deps.accounts?.bind(pm.id, this.rolesOf(teamId).find((r) => r.key === 'pm')?.account);
      if (bound?.blocked) { this.holdForLogin(teamId, 'pm', prompt); return; }
      if (bound?.reset) { pm = store.agentByRole(teamId, 'pm')!; store.addDecision(teamId, 'engine', 'account', st('PM 계정 → {name} · 대화 기록을 찾지 못해 요약으로 새 세션', { name: bound.account.name })); }
      else if (bound?.changed) store.addDecision(teamId, 'engine', 'account', st('PM 계정 → {name} · 같은 대화로 이어감', { name: bound.account.name }));
      if (this.coolRotate(teamId, pm, 'PM')) pm = store.agentByRole(teamId, 'pm')!;
      const turnAt = nowIso();
      const handle = new TurnHandle();
      l.handle = handle;
      const resume = pm.session_id;
      const spec = this.withExternal({ ...this.pmSpec(team, pm, resume ? prompt : this.bootstrap(team) + prompt, resume), env: bound?.env }, await this.external(team, 'pm', bound?.account.id));
      const res = await this.deps.runner.runTurn(spec, handle);
      l.handle = null;
      if (res.sessionId) store.updateAgent(pm.id, { session_id: res.sessionId });
      if (res.contextTokens > store.getSettings().contextLimitTokens && !bgTasks(pm.id).length) {
        store.updateAgent(pm.id, { session_id: null });
        store.addDecision(teamId, 'engine', 'rotate', st('PM 맥락 {k}k 토큰 → 다음 턴은 새 세션', { k: Math.round(res.contextTokens / 1000) }));
      }
      await this.collect(teamId);
      const after = store.getTeam(teamId)!;

      if (l.cancelled) {
        l.cancelled = false; l.reported = null; l.asked = null; l.pausePending = false;
        store.addMessage({ team_id: teamId, from_label: 'PO 엔진', kind: 'engine', body: st('사용자가 진행 중이던 지시를 취소함') });
        if (after.lifetime === 'standing') { store.updateTeam(teamId, { state: 'idle' }); this.revokeGrants(teamId); }
        else store.updateTeam(teamId, { state: 'waiting_human', question: JSON.stringify({ text: st('진행 중이던 지시를 취소했습니다. 새로 지시하거나 이어서 진행할지 골라 주세요.'), options: [st('계속 진행'), st('여기서 마무리')], asked_at: nowIso() }) });
        return;
      }

      const hoursStop = after.pause_kind === 'hours';
      // 운영 시간 끝에 멈추는 순간 이미 보고·질문을 했으면 그것을 살린다(보고를 잃지 않게)
      if ((handle.pauseRequested || l.pausePending) && hoursStop && (l.reported || l.asked)) {
        l.pausePending = false;
        store.updateTeam(teamId, { paused_reason: null, pause_kind: null });
      } else if (handle.pauseRequested || l.pausePending) {
        l.pausePending = false;
        store.updateTeam(teamId, { state: 'paused' });
        store.addMessage({ team_id: teamId, from_label: 'PO 엔진', kind: 'engine', body: st('일시정지됨 · {reason}', { reason: after.paused_reason ?? '' }) });
        if (hoursStop) {
          // 멈출 때 못 전한 지시·하던 일을 DB 에 남긴다(시작 때 이어서 · 재시작에도 유지)
          for (const text of l.pending.splice(0)) if (!text.startsWith(HOURS_NOTE)) this.defer(teamId, { k: 'pending', text });
          // 질문을 남긴 채 총괄 지시로 일하던 팀: 시작 때 질문 대기로 돌아가 멈추지 않게 「일하던 중」을 적어 둔다
          if (after.lifetime === 'task' && after.question) this.defer(teamId, { k: 'run', text: HOURS_RESUME });
          if (after.lifetime === 'standing') this.defer(teamId, { k: 'wake', text: '조직 운영 시간이 시작됐다. 멈추기 전에 하던 일이 있으면 이어서 진행하고, 없으면 짧게 대기 상태라고 답해라.' });
        }
        return;
      }
      if (l.reported) {
        this.finish(teamId, l.reported);
        return;
      }
      // 받은 할 일이 이 턴이 끝나도록 계획에 없으면 총괄에게(질문을 올렸거나 오류로 끊긴 턴은 세지 않음)
      if (!l.asked && res.ok) try { todosOf(store).turnEnded(teamId, turnAt); } catch (e) { log.warn('할 일 확인 실패', e); }
      if (l.asked) {
        // 「총괄이 권한 요청 판단」을 켠 조직: 명령 승인·임시 권한은 먼저 총괄에게(위험 명령은 늘 사람 · 5분 안에 못 하면 사람)
        const a = l.asked;
        // 조직 설정 또는 슈퍼 권한이 켜진 동안(poPermitsOn) — 슈퍼 권한이 자동 허용하지 못한 것 중 총괄이 판단할 수 있는 것은 총괄에게
        const permitsOn = poPermitsOn(store, after.org_id);
        // 슈퍼 권한일 때 승인으로 오는 돈이 오가는 일 → 늘 사람 · 그 밖은 하드 차단 판정(비밀값·운영·되돌리기 어려운 일은 사람)
        const superOn = !!superOf(store, after.org_id);
        const hit = superOn && a.kind === 'approval' ? moneyCommand(a.command ?? '') : null;
        const hard = a.money ? '하드 차단: 돈이 오가는 일(팀이 실제로 돈이 드는 명령이라고 알림)' : a.outside ? `하드 차단: 작업 폴더 밖에 쓰기 — ${a.outside}` : hit ? `하드 차단: 돈이 오가는 일(${moneyWhy(hit)})` : a.kind && permitsOn ? await this.permitHard(after, a.kind, a.command, a.tools) : null;
        const poReview = !!a.kind && !hard && permitsOn;
        // 사람에게 가는 이유(총괄 도구·사건에 그대로 보인다)
        const block = !a.kind || poReview ? null : hard ? { code: 'hard', detail: hard } : { code: 'off', detail: '옵션 꺼짐(조직 설정 「총괄이 권한 요청 판단」)' };
        // 카드에 무엇이 걸려 사람에게 왔는지 보인다
        if (hard && a.kind === 'approval') a.question += `\n\n${st('사람에게 온 이유')}: ${hard}`;
        const q = { text: a.question, options: a.options, asked_at: nowIso(), ...(a.kind ? { kind: a.kind, command: a.command, tools: a.tools, reason: a.reason } : {}), ...(poReview ? { po_review: true, po_until: new Date(Date.now() + PERMIT_WINDOW_MS).toISOString() } : {}), ...(block ? { po_block: block } : {}), ...(a.page ? { browser: { id: randomUUID().slice(0, 8), url: a.page.url, auto: !!a.auto } } : {}) };
        store.updateTeam(teamId, { state: after.lifetime === 'standing' ? 'idle' : 'waiting_human', question: JSON.stringify(q) });
        store.addMessage({ team_id: teamId, from_label: 'PM', to_label: '사용자', kind: 'question', body: a.question + (a.options.length ? `\n${st('선택지: {options}', { options: a.options.join(' / ') })}` : '') });
        const subject = a.kind === 'tools' ? (a.tools ?? []).join(', ') : a.command ?? '';
        if (poReview) {
          store.addPoEvent('permit_request', teamId, { kind: a.kind, command: a.command, tools: a.tools, reason: a.reason ?? '', until: q.po_until });
          logPermit(store, { team_id: teamId, kind: a.kind!, subject, decision: 'po_review', by: '엔진', reason: a.reason ?? '', scope: null });
          store.addDecision(teamId, 'engine', 'permit', st('권한 요청을 총괄에게 넘김(5분 안에 판단 · 사용자가 먼저 답해도 됨)'));
          return;
        }
        if (a.kind && hard && permitsOn) logPermit(store, { team_id: teamId, kind: a.kind, subject, decision: 'hard', by: '엔진', reason: hard, scope: null });
        const mine = 'browser' in q ? q.browser : null;
        if (mine) this.deps.mcp?.reg.browser?.askHeld(after.org_id ?? 'o-default', teamId, { id: mine.id, page: a.page!, doneUrl: a.doneUrl, auto: mine.auto });
        store.addPoEvent('ask_human', teamId, { question: a.question + (mine?.auto ? '\n(사용자가 맥의 브라우저 창에서 직접 할 일이다. 대신 답하지 말고, 사용자가 끝냈다고 하면 그때 전한다)' : ''), ...(a.kind ? { kind: a.kind } : {}), ...(block ? { human_why: block.detail } : {}) });
        this.deps.notifier.send({ title: mine?.auto ? st('맥에서 직접 할 일') : st('사람 확인 필요'), body: `${after.name}: ${a.question}${mine?.auto ? `\n${st('맥에 창을 띄웁니다. 닫았으면 질문 카드의 「창 열기」로 다시 여세요.')}` : ''}`, level: 'crit', url: `/#team-${teamId}`, tag: `ask-${teamId}`, scope: `team:${teamId}` });
        return;
      }
      // 로그인이 풀림: 장애로 세지 않는다. 같은 지시로 다시 돌면 위의 bind 가 다른 계정으로 바꾸거나 로그인 기다림으로 세운다
      if (bound && await this.deps.accounts!.judge(bound.account.id, res)) {
        store.addDecision(teamId, 'engine', 'account', st('「{name}」 로그인이 풀려 턴이 끊김', { name: bound.account.name }));
        if (!prompt.startsWith(CUT)) prompt = `${CUT}\n${prompt}`;
        continue;
      }
      if (l.loginHold.length) {
        const hs = l.loginHold.splice(0);
        prompt = `맡기지 못했던 일을 다시 맡기고 이어서 진행해라(그 팀원의 AI 계정에 다시 로그인되었다).\n${hs.map((h) => `- ${h.role} 에게 맡기려던 일: ${h.instruction}`).join('\n')}`;
        const stuck = hs.find((h) => this.loginWait(teamId, h.role));
        if (stuck) { this.holdForLogin(teamId, stuck.role, prompt); return; }
        continue;
      }
      if (res.subtype === 'error_max_budget_usd') {
        const q = { text: st('예산 {budget} 에 도달했습니다. 계속할까요?', { budget: `$${after.budget_usd ?? '-'}` }), options: [st('예산 +50% 하고 계속'), st('여기서 마무리')], asked_at: nowIso(), kind: 'budget' };
        store.updateTeam(teamId, { state: 'waiting_human', question: JSON.stringify(q) });
        store.addPoEvent('budget', teamId, { budget: after.budget_usd });
        this.deps.notifier.send({ title: st('예산 상한 도달'), body: `${after.name} · $${after.cost_usd.toFixed(2)}`, level: 'warn', url: `/#team-${teamId}` });
        return;
      }
      if (!res.ok && !res.interrupted) {
        l.errors++;
        const err = res.error ?? res.subtype;
        store.addDecision(teamId, 'engine', 'error', st('PM 턴 오류({n}회): {err}', { n: l.errors, err: truncate(err, 200) }));
        if (after.lifetime === 'standing') {
          const revived = await this.revive(teamId, err);
          if (!revived) return;
          prompt = '오류로 끊겼다가 되살아났다. 하던 일을 이어서 진행해라.';
          continue;
        }
        if (l.errors <= MAX_ERROR_RETRY) { prompt = '직전 턴이 오류로 끊겼다. 할 일 목록을 확인하고 이어서 진행해라.'; continue; }
        const q = { text: st('PM 실행이 계속 실패합니다: {err}', { err: truncate(err, 300) }), options: [st('다시 시도'), st('여기서 마무리')], asked_at: nowIso() };
        store.updateTeam(teamId, { state: 'waiting_human', error: err, question: JSON.stringify(q) });
        store.addPoEvent('error', teamId, { error: err });
        this.lead(after.org_id, { title: st('팀 오류'), body: `${after.name}: ${truncate(err, 200)}`, level: 'crit', url: `/#team-${teamId}` });
        return;
      }
      l.errors = 0;
      // 업무 팀에 예약된 구성 변경: 턴과 턴 사이에 바꾸고 새 구성으로 이어서 한다
      if (after.lifetime === 'task' && store.getKv(`members_req:${teamId}`, null)) {
        this.applyReserved(teamId, true);
        l.pending = l.pending.filter((x) => !x.startsWith(MEMBERS_NOTE));
        const note = this.takeMembersNote(teamId);
        if (note || !this.waits?.open(teamId)) { prompt = `${note}${l.pending.splice(0).join('\n\n') || '하던 일을 이어서 진행해라. 할 일 목록을 확인하고 남은 일을 새 구성으로 진행해라.'}`; continue; }
      }
      l.pending = l.pending.filter((x) => !x.startsWith(HOURS_NOTE)); // 마감 알림은 일하는 도중에만 뜻이 있다(답을 마친 팀을 다시 돌려 진짜 답을 덮지 않게)
      if (l.pending.length) { prompt = l.pending.splice(0).join('\n\n'); continue; }
      if (after.lifetime === 'standing') {
        store.updateTeam(teamId, { state: 'idle' });
        this.revokeGrants(teamId);
        if (res.text.trim()) {
          const asker = this.askerOf(teamId);
          store.addMessage({ team_id: teamId, from_label: 'PM', to_label: asker.from === 'PO' ? 'PO' : '사용자', kind: 'report', body: res.text.trim() });
          const { only, xo } = this.settleTodos(after, { status: 'done', summary: res.text.trim() }, asker);
          if (asker.from === 'PO') store.addPoEvent('team_reply', teamId, { status: 'done', asked: truncate(asker.body, 300), answer: truncate(res.text.trim(), 2500), ...xo });
          this.teamDone(after, asker.from, only, { title: st('{name} 답변', { name: after.name }), body: truncate(res.text.trim(), 300), level: 'good', url: `/#team-${teamId}`, tag: `ans-${teamId}`, scope: `team:${teamId}` });
        }
        store.addSummary({ team_id: teamId, agent_id: pm.id, stage: '보고', body: truncate(res.text.trim() || st('(내용 없음)'), 4000) });
        setLanes(store, teamId, null);
        endJob(store, after, 'done');
        return;
      }
      // 다른 팀을 기다리는 중: 사람을 부르지 않고 조건이 풀릴 때까지 쉰다(자리도 비운다)
      if (this.waits?.open(teamId)) {
        if (after.question) { store.updateTeam(teamId, { state: 'waiting_human', nudges: 0 }); return; }
        this.holdForWait(teamId);
        store.addMessage({ team_id: teamId, from_label: 'PO 엔진', kind: 'engine', body: this.waits.label(teamId) });
        return;
      }
      if (after.nudges < MAX_NUDGES) {
        store.updateTeam(teamId, { nudges: after.nudges + 1 });
        prompt = '아직 report 를 호출하지 않았다. 남은 일을 계속하거나, 끝났으면 report 를 호출해라. 사람의 결정이 필요하면 ask_human 을 호출해라.';
        continue;
      }
      const q = { text: st('PM이 report 없이 멈췄습니다. 마지막 말: {text}', { text: truncate(res.text, 300) }), options: [st('계속 진행'), st('여기서 마무리')], asked_at: nowIso() };
      store.updateTeam(teamId, { state: 'waiting_human', question: JSON.stringify(q), nudges: 0 });
      store.addPoEvent('stall', teamId, { reason: 'no_report' });
      this.lead(after.org_id, { title: st('팀 멈춤(보고 없음)'), body: `${after.name}: ${truncate(res.text, 200)}`, level: 'warn', url: `/#team-${teamId}`, tag: `stall-${teamId}` });
      return;
    }
  }

  private bootstrap(team: TeamRow): string {
    const { store } = this.deps;
    const sums = store.summaries(team.id, 8).reverse();
    const items = store.checklist(team.id);
    const got = todosOf(store).ofTeam(team.id, ['sent', 'doing']);
    const msgs = (store.teamDetail(team.id)?.messages ?? []).slice(-12);
    if (!sums.length && !items.length && msgs.length <= 1) return '';
    return `## 이전 진행 (새 세션으로 이어받음)
${team.lifetime === 'standing' ? `상시 지시서: ${team.standing_brief}\n` : ''}${got.length ? `받은 할 일(set_plan 의 todos 에 쓰는 번호): ${got.map((t) => `#${t.id} ${t.title}`).join(' · ')}\n` : ''}할 일:
${items.map((i) => `- [${i.done ? 'x' : ' '}] ${i.idx}. ${i.text}`).join('\n') || '- (없음)'}
요약:
${sums.map((s) => `- [${s.stage}] ${truncate(s.body, 600)}`).join('\n') || '- (없음)'}
최근 대화:
${msgs.map((m) => `- ${m.from_label}→${m.to_label ?? ''} (${m.kind}): ${truncate(m.body, 300)}`).join('\n')}

`;
  }

  /** 나누기 정책: 갈래를 정한 팀에서 팀원이 남의 파일을 고치지 못하게 한다(fixed = 독립 세션 팀원의 역할) */
  private laneGuardFor(team: TeamRow, wt: string, fixed?: string): NonNullable<TurnSpec['laneGuard']> {
    return (role, path, command) => laneGuard(this.deps.store, team.id, fixed ?? role ?? 'pm', path, wt, command);
  }

  private pmSpec(team: TeamRow, pmIn: AgentRow, prompt: string, resume: string | null): TurnSpec {
    const { store, cfg } = this.deps;
    this.refreshPrompts(team);
    const pm = store.agentByRole(team.id, 'pm') ?? pmIn;
    const project = store.getProject(team.project_id);
    const roles = this.rolesOf(team.id);
    const sessionRoles = roles.filter((r) => r.key !== 'pm' && r.mode === 'session');
    const readable = parseJson<string[]>(team.readable_team_ids, []).length > 0;
    const impl = this.toolsFor(team.id);
    const granted = this.grants(team.id);
    const image = this.imageOn(team);
    const subagents: TurnSpec['subagents'] = {};
    for (const r of roles.filter((r) => r.key !== 'pm' && r.mode === 'subagent')) {
      const a = store.agentByRole(team.id, r.key)!;
      subagents[r.key] = { description: `${r.name} 담당`, prompt: a.system_prompt, model: r.model, tools: [...new Set([...presetTools(r.tools), ...granted, ...(image ? [IMAGE_TOOL_NAME] : [])])], roleAgentId: a.id, roleName: r.name } as AgentDefinition & { roleAgentId: string; roleName: string };
    }
    if (this.reviews(team.id) || (isSolo(roles) && (roles[0]?.cap ?? 'write') === 'write')) subagents[REVIEW_KEY] = this.reviewer(team, project, pm);
    const wt = team.worktree_path ?? cfg.home;
    const l = this.L(team.id);
    // 프로젝트 없는 직속 팀은 등록된 프로젝트를 모두 읽을 수 있다(쓰기는 자기 폴더만)
    const readAll = team.lifetime === 'standing' && !project ? store.listProjects() : [];
    const readNote = readAll.length ? `\n\n## 읽을 수 있는 프로젝트(읽기 전용)\n${readAll.map((p) => `- ${p.name}: ${p.path}`).join('\n')}` : '';
    const env = this.envFor(team, project);
    const split = splitCfg(store, team.org_id).on;
    return {
      agent: pm, team, prompt, cwd: wt, systemAppend: pm.system_prompt + readNote + env.note + (image ? IMAGE_NOTE : '') + (split ? splitPmNote(splitCfg(store, team.org_id), roles, store.getKv<{ split?: SplitView | null } | null>(`compose:${team.id}`, null)?.split) : ''),
      ...(split ? { laneGuard: this.laneGuardFor(team, wt) } : {}),
      allowedTools: [...new Set([...(isSolo(roles) ? soloTools(roles[0]?.cap) : pmWrites(roles, env.envMine) ? [...presetTools('write'), 'Agent'] : presetTools('pm')), ...granted]), ...teamToolNames(sessionRoles.length > 0, readable, !!env.approval, image, split && !isSolo(roles))],
      additionalDirectories: [...(project?.memory_paths ?? []), ...readAll.map((p) => p.path), cfg.uploadsDir],
      writableRoots: [wt, ...env.extraWritable],
      heavyPatterns: project?.heavy_patterns ?? [],
      blockedPatterns: env.blocked,
      envMine: env.envMine,
      userMcp: env.userMcp,
      approval: env.approval,
      superRelaxed: env.superRelaxed,
      mcpServers: { hivelane: teamMcpServer(impl, { sessionRoles: sessionRoles.map((r) => ({ key: r.key, name: r.name })), readableTeams: readable, approval: !!env.approval, image, split: split && !isSolo(roles) }) },
      toolsImpl: impl,
      subagents,
      agentGate: (type) => (type === REVIEW_KEY && subagents[REVIEW_KEY]?.readOnly && this.reviewCount(team.id, this.jobStart(team.id)) >= 2 ? '독립 검토는 이번 일에서 이미 받았다(심각한 결함을 고친 뒤의 확인까지 두 번). 더 되풀이하지 말고, 남은 것은 직접 확인해 보고에 적어라.' : null),
      resume,
      maxBudgetUsd: team.budget_usd ? Math.max(0.5, team.budget_usd - team.cost_usd) + store.sessionCostOf(pm.id, resume ?? null) : null,
      priority: team.priority,
      standing: team.lifetime === 'standing',
      label: 'PM',
      // 보고·질문까지 한 팀은 뒤에서 도는 작업(개발 서버 등)을 기다리지 않는다. 그 전에는 결과를 받아 이어서 일해야 하므로 기다린다
      linger: () => !!(l.reported || l.asked),
      injectContext: () => {
        if (!l.pending.length) return null;
        const msgs = l.pending.splice(0);
        return `사용자 직접 지시가 도착했다. 할 일 목록에 반영하고 따라라:\n${msgs.map((m) => `- ${m}`).join('\n')}`;
      },
    };
  }

  private toolsFor(teamId: string): TeamTools {
    const { store } = this.deps;
    const l = this.L(teamId);
    return {
      todoDone: async (id, result) => {
        const r = todosOf(store).oneDone(teamId, id, result);
        if ('error' in r) return `표시하지 않았다: ${r.error}`;
        if (!r.left) return `#${id} 을(를) 끝냈다고 표시했다. 남은 할 일이 없으면 report 를 호출해라.`;
        const wip = await wipCount(store.getTeam(teamId)?.worktree_path ?? '');
        if (wip === 0) { store.setKv(`todos:gap:${teamId}`, Date.now()); return `#${id} 을(를) 끝냈다고 표시했다. 남은 할 일 ${r.left}개를 이어서 해라.`; }
        return `#${id} 을(를) 끝냈다고 표시했다. 남은 할 일 ${r.left}개를 이어서 해라.${wip ? ` (커밋하지 않은 변경 ${wip}개가 있어 새 할 일은 이어서 보내지 않는다)` : ''}`;
      },
      recordDecision: (p) => todosOf(store).fromTeam(teamId, p),
      setPlan: (items, est, todos, skip) => {
        const { missing } = planEstimates(items, est);
        // 계획에는 항상 단계별 AI 예상 분(플랫폼 강제) — 빠지면 거절하고 되돌려 보낸다
        if (missing.length) return `거절: ${missing.map((i) => `${i}번`).join(', ')} 단계에 AI 예상 분이 없다. 단계마다 AI 예상 분을 넣어 다시 set_plan 해라(est_min 배열 또는 할 일 글에 「~N분」). 사람 작업일이 아니라 AI 가 실제로 일하는 분이다. 과거 실측 근거가 있으면 참고한다.`;
        const td = todosOf(store).planned(teamId, items, todos, skip ?? [], firstPlan(store, teamId));
        if ('error' in td) return td.error;
        planJob(store, store.getTeam(teamId)!, items, est, undefined, td.links);
        const more = td.commit();
        store.addSummary({ team_id: teamId, stage: '기획', body: items.map((x, i) => `${i}. ${x}`).join('\n') }); return `할 일 ${items.length}개를 정했다.${more}`; },
      reportProgress: (pct, doing) => reportProgress(store, teamId, pct, doing),
      checkItem: (index, done) => (store.checkItem(teamId, index, done) && (markCurrent(store, teamId), true) ? `${index}번을 ${done ? '완료' : '미완료'}로 표시했다.` : `${index}번 할 일이 없다.`),
      setStage: (stage) => { store.updateTeam(teamId, { stage }); return `단계를 ${['기획', '구현', '검사', '보고'][stage]}(으)로 바꿨다.`; },
      askHuman: async (question, options, browser) => {
        const reg = this.deps.mcp?.reg;
        // 글자 추측은 보조: 부탁으로 보이면 「창 열기」 단추만 붙이고 저절로 띄우지는 않는다
        const page = reg?.browser && (browser || asksLogin(question)) ? await reg.browserHere(store.getTeam(teamId)?.org_id ?? 'o-default', teamId, browser ? undefined : 30 * 60_000).catch(() => null) : null;
        if (browser && !page) return '거절: 사람에게 띄울 페이지가 없다(전용 브라우저에서 연 페이지가 없음). 먼저 그 페이지를 browser_navigate 로 연 뒤 다시 부르거나, 브라우저가 필요 없는 질문이면 browser 없이 물어라.';
        if (browser?.doneUrl && atDone(page!.url, browser.doneUrl) && !page!.secret) return '거절: 지금 페이지가 이미 done_url 이다. 끝난 뒤에만 닿는 주소를 주거나 done_url 없이 다시 불러라.';
        l.asked = { question, options: browser && !options.length ? [st('다 했어요')] : options, ...(page ? { page, auto: !!browser, doneUrl: browser?.doneUrl ?? null } : {}) };
        return `질문을 올렸다.${browser ? ' 턴이 끝나면 그 페이지가 맥에 뜬다.' : ''} 지금 턴을 끝내라. 답은 다음 메시지로 온다.`;
      },
      requestApproval: (command, reason, money) => {
        const cmd = command.trim();
        // 승인해도 실행할 수 없는(하드 차단) 명령은 묻지 않는다 — 사람이 직접 실행하도록 안내
        const team = store.getTeam(teamId);
        const env = team ? this.envFor(team, store.getProject(team.project_id)) : null;
        const v = env ? judgeBash(cmd, team!.worktree_path ?? this.deps.cfg.home, { writableRoots: [team!.worktree_path ?? this.deps.cfg.home, ...env.extraWritable], blocked: env.blocked, approval: env.approval }) : null;
        if (v?.do === 'block') return `이 명령은 막힌 명령이라 승인해도 실행되지 않는다(패턴: ${matchesAny(cmd, env!.blocked)}). 승인을 묻지 말고, 사람이 직접 실행해야 한다고 명령 전체와 함께 report/ask_human 으로 알려라:\n${cmd}`;
        // 실행 판정과 같은 함수 + 방금 실제로 막힌 기록(cd 로 옮긴 폴더에서 막혔을 수 있다)
        const need = v?.do === 'ask' ? v : l.needs.get(cmd);
        if (env && !money && !need) return '이 명령은 승인 없이 실행할 수 있다(승인 대상이 아님). 그대로 실행해라.';
        const repo = cmd.match(/--repo[=\s]+(\S+)/)?.[1] ?? store.getProject(team?.project_id)?.name ?? '-';
        l.asked = { question: st('이 명령을 실행해도 될까요?\n\n`{command}`\n\n대상 저장소: {repo}\n이유: {reason}\n\n승인은 이 명령 그대로 1번에만 유효합니다.', { command: cmd, repo, reason }), options: [st('승인'), st('거절')], kind: 'approval', command: cmd, reason, ...(money ? { money } : {}), ...(need?.outside ? { outside: need.outside } : {}) };
        return '승인을 요청했다. 지금 턴을 끝내라. 승인되면 다음 메시지로 알려 주니 같은 명령을 그대로(한 글자도 바꾸지 말고) 한 번 실행해라.';
      },
      requestTools: (tools, reason) => {
        const want = expandGrant(tools).filter((t) => t !== 'MultiEdit');
        if (!want.length) return '요청할 수 있는 도구가 없다(Bash·Edit·Write·NotebookEdit·WebFetch·WebSearch 중에서 고른다).';
        // 슈퍼 권한: 묻지 않고 바로(기록)
        const t0 = store.getTeam(teamId);
        if (t0 && superOf(store, t0.org_id)) {
          store.setKv(`grant:${teamId}`, [...new Set([...this.grants(teamId), ...expandGrant(want)])]);
          logSuper(store, t0.org_id ?? 'o-default', teamId, 'tools', `${want.join(', ')} — ${reason}`);
          return `슈퍼 권한으로 임시 권한(${want.join(', ')})을 바로 받았다. 다음 턴부터 쓸 수 있으니 지금 턴을 끝내라.`;
        }
        const standing = store.getTeam(teamId)?.lifetime === 'standing';
        l.asked = {
          question: st('이 팀에 임시 권한을 줄까요?\n\n요청 도구: {tools}\n\n이유: {reason}\n\n승인하면 {until} 팀 전체(PM·팀원)가 이 도구를 씁니다. 막힌 명령·운영 명령 승인 규칙과 쓰기 가능한 폴더는 그대로입니다.', { tools: want.join(', '), reason, until: standing ? st('이번 지시가 끝날 때까지') : st('이 업무가 끝날 때까지') }),
          options: [st('승인'), st('거절')], kind: 'tools', tools: want, reason,
        };
        return '임시 권한을 요청했다. 지금 턴을 끝내라. 승인되면 다음 메시지부터 그 도구를 쓸 수 있다.';
      },
      report: (status, summary) => {
        if (status === 'done' && this.reviews(teamId) && !this.reviewCount(teamId)) {
          // 팀마다 한 번만 되돌린다(그 뒤의 추가 질문·작은 지시까지 매번 막지 않게)
          if (!store.getKv<boolean>(`review_ask:${teamId}`, false)) {
            store.setKv(`review_ask:${teamId}`, true);
            return `아직 보고를 받지 않았다: 이 일은 끝에 독립 검토를 한 번 받는다. Agent 도구를 subagent_type="${REVIEW_KEY}" 로 한 번 부르고, 지적을 확인해 고친 뒤 다시 report 를 호출해라. 바꾼 코드가 없어 검토할 것이 없으면 그 이유를 summary 에 적어 다시 report 를 호출해라(이번에는 받는다).`;
          }
          if (!store.getKv<boolean>(`review_skip:${teamId}`, false)) {
            store.setKv(`review_skip:${teamId}`, true);
            store.addDecision(teamId, 'agent', 'review', st('독립 검토를 받지 않고 끝냄'));
            summary = `${summary}\n\n(${st('독립 검토를 받지 않고 끝냄')})`;
          }
        }
        l.reported = { status, summary };
        return '보고를 받았다. 턴을 끝내라.';
      },
      delegate: (roleKey, instruction) => this.delegate(teamId, roleKey, instruction),
      readTeamRecords: (otherId, q) => this.readTeamRecords(teamId, otherId, q),
      splitWork: (a) => splitWork(store, teamId, this.rolesOf(teamId), a, this.room?.()),
      waitForTeam: (a) => {
        if (!this.waits) return '이 기능을 쓸 수 없다.';
        if (a.cancel) { const n = this.waits.cancel(teamId, null, 'PM'); return n ? `기다림 ${n}개를 취소했다. 이어서 진행해라.` : '기다리는 것이 없다.'; }
        try {
          const r = this.waits.register(teamId, { on: a.team, cond: a.until, pr: a.pr, note: a.reason }, 'PM');
          return r.status === 'met' ? `이미 충족됐다: ${r.text}. 기다리지 말고 이어서 진행해라.` : `등록했다: ${r.text}. 지금 할 수 있는 일이 남았으면 마저 하고, 없으면 report 없이 턴을 끝내라. 조건이 풀리면 플랫폼이 알려 주고 이어서 진행한다. 직접 폴링하지 마라.`;
        } catch (e) { return `등록하지 않았다: ${e instanceof Error ? e.message : String(e)}`; }
      },
      requestExpand: (reason, members) => {
        if (!isSolo(this.rolesOf(teamId)) && !members.length) return `거절: 여러 명인 팀은 members 에 더한 뒤의 전체 구성을 적는다. 지금 구성: ${picksExact(this.rolesOf(teamId)).map((p) => `${p.role}×${p.count ?? 1}`).join(' + ')}`;
        const prev = store.getKv<string | null>(`expand_req:${teamId}`, null);
        if (prev && Date.now() - Date.parse(prev) < 30 * 60_000) return '확장 요청이 이미 총괄에게 가 있다. 판단을 기다리며 지금 일을 계속해라.';
        store.setKv(`expand_req:${teamId}`, nowIso());
        store.addPoEvent('expand_request', teamId, { reason: truncate(reason, 1500), members });
        store.addDecision(teamId, 'agent', 'expand_request', st('팀 확장 요청 · {reason}', { reason: truncate(reason, 200) }));
        store.addMessage({ team_id: teamId, from_label: 'PM', to_label: 'PO', kind: 'question', body: st('팀 확장 요청: {reason}', { reason }) });
        return '확장 요청을 총괄에게 올렸다. 판단을 기다리는 동안 지금 할 수 있는 일을 계속해라(확장되면 다음 메시지로 알려 준다). 확장 없이 끝낼 수 있으면 그대로 끝내도 된다.';
      },
      imageGenerate: async (req, by) => {
        const t = store.getTeam(teamId);
        if (!t || !this.deps.imageGen) return '이미지 생성을 쓸 수 없다.';
        const r = await this.deps.imageGen.generate({ teamId, projectId: t.project_id, worktree: t.worktree_path, by }, req);
        if (r.ok) store.addDecision(teamId, 'engine', 'image', `이미지 ${r.files.length}장 생성(${by}, ${Math.round(r.ms / 1000)}초): ${r.files.map((f) => f.path).join(', ')}`);
        return resultText(r);
      },
    };
  }

  private async delegate(teamId: string, roleKey: string, instruction: string, again = false): Promise<string> {
    const { store, cfg } = this.deps;
    const l = this.L(teamId);
    const team = store.getTeam(teamId)!;
    const agent = store.agentByRole(teamId, roleKey);
    const role = this.rolesOf(teamId).find((r) => r.key === roleKey);
    if (!agent || !role) return `팀원 ${roleKey} 이(가) 없다.`;
    if (l.pausePending) return '팀이 일시정지 중이라 맡기지 않았다.';
    const project = store.getProject(team.project_id);
    const wt = team.worktree_path ?? cfg.home;
    // 독립 세션 팀원은 Codex 계정도 쓸 수 있다
    const bound = this.deps.accounts?.bind(agent.id, role.account, true);
    if (bound?.blocked) {
      l.loginHold.push({ role: roleKey, instruction });
      return `아직 맡기지 못했다: ${role.name} 이(가) 쓰는 AI 계정 「${bound.account.name}」 의 로그인이 풀렸다. 사람에게 이미 알렸으니 다시 묻지 마라. 이 일 없이 할 수 있는 것만 마저 하고 report 없이 턴을 끝내라. 다시 로그인되면 알려 주고 이어서 진행한다.`;
    }
    if (bound?.changed) store.addDecision(teamId, 'engine', 'account', (bound.reset ? st('{role} 계정 → {name} · 대화 기록을 못 찾아 새 세션', { role: role.name, name: bound.account.name }) : st('{role} 계정 → {name} · 같은 대화로 이어감', { role: role.name, name: bound.account.name })));
    const provider = bound?.account.provider ?? 'claude';
    const imgOn = provider === 'claude' && this.imageOn(team);
    if (!bound?.reset) this.coolRotate(teamId, store.getAgent(agent.id) ?? agent, role.name);
    let sessionId = bound?.reset ? null : store.getAgent(agent.id)?.session_id ?? null;
    if (!again) store.addMessage({ team_id: teamId, from_label: 'PM', to_label: role.name, kind: 'handoff', body: instruction });
    const handle = new TurnHandle();
    l.subHandles.add(handle);
    try {
      const env = this.envFor(team, project);
      const specOf = (resume: string | null): TurnSpec => ({
        agent, team, prompt: instruction, cwd: wt, systemAppend: agent.system_prompt + env.note + (imgOn ? IMAGE_NOTE : ''), allowedTools: [...new Set([...presetTools(role.tools), ...this.grants(teamId), ...(imgOn ? [IMAGE_TOOL_NAME] : [])])],
        ...(imgOn ? { mcpServers: { hivelane: imageMcpServer((req) => this.toolsFor(teamId).imageGenerate!(req, role.name)) } } : {}),
        additionalDirectories: [...(project?.memory_paths ?? []), this.deps.cfg.uploadsDir], writableRoots: [wt, ...env.extraWritable], heavyPatterns: project?.heavy_patterns ?? [], blockedPatterns: env.blocked,
        envMine: env.envMine, userMcp: env.userMcp, approval: env.approval, superRelaxed: env.superRelaxed,
        resume, env: bound?.env, priority: team.priority, standing: team.lifetime === 'standing', label: role.name,
        maxBudgetUsd: team.budget_usd ? Math.max(0.5, team.budget_usd - (store.getTeam(teamId)?.cost_usd ?? 0)) + store.sessionCostOf(agent.id, resume) : null,
        provider, toolPreset: role.tools,
        ...(splitCfg(store, team.org_id).on ? { laneGuard: this.laneGuardFor(team, wt, roleKey) } : {}),
      });
      const turn = (resume: string | null, h: TurnHandle) => this.deps.runner.runTurn(specOf(resume), h);
      const ext = provider === 'claude' ? await this.external(team, roleKey, bound?.account.id) : null;
      const turnX = (resume: string | null, h: TurnHandle) => (ext ? this.deps.runner.runTurn(this.withExternal(specOf(resume), ext), h) : turn(resume, h));
      let res = await turnX(sessionId, handle);
      // Codex 는 이어 쓸 대화를 못 찾으면 실패한다 → 한 번만 새 대화로 다시
      if (provider === 'codex' && sessionId && !res.ok && !res.interrupted && !handle.pauseRequested) {
        store.addDecision(teamId, 'engine', 'account', st('{role}(Codex) 이전 대화를 이어 쓰지 못해 새 대화로 다시 실행: {err}', { role: role.name, err: truncate(res.error ?? '', 120) }));
        store.updateAgent(agent.id, { session_id: null });
        sessionId = null;
        const h2 = new TurnHandle();
        l.subHandles.delete(handle); l.subHandles.add(h2);
        res = await turn(null, h2);
        l.subHandles.delete(h2); l.subHandles.add(handle);
      }
      if (res.sessionId) store.updateAgent(agent.id, { session_id: res.sessionId });
      if (res.contextTokens > store.getSettings().contextLimitTokens) store.updateAgent(agent.id, { session_id: null });
      // 로그인이 풀림 → 다른 계정으로 다시 맡기거나(전환) 로그인을 기다린다
      if (bound && !handle.pauseRequested && await this.deps.accounts!.judge(bound.account.id, res)) return await this.delegate(teamId, roleKey, instruction, true);
      const text = res.ok ? res.text || '(내용 없음)' : `실패: ${res.error ?? res.subtype}${res.text ? `\n${res.text}` : ''}`;
      store.addMessage({ team_id: teamId, from_label: role.name, to_label: 'PM', kind: 'report', body: truncate(text, 6000) });
      store.addSummary({ team_id: teamId, agent_id: agent.id, stage: role.tools === 'verify' ? '검사' : '구현', body: truncate(text, 3000) });
      return handle.pauseRequested ? '팀이 일시정지되어 중단됐다. 턴을 끝내라.' : text;
    } finally {
      l.subHandles.delete(handle);
    }
  }

  private readTeamRecords(teamId: string, otherId: string, q: string): string {
    const { store } = this.deps;
    if (store.orgOfTeam(otherId) !== store.orgOfTeam(teamId)) return '다른 조직의 팀 기록은 읽을 수 없다.';
    const allowed = parseJson<string[]>(store.getTeam(teamId)?.readable_team_ids, []);
    if (!allowed.includes(otherId)) return `팀 ${otherId} 의 기록은 읽을 수 없다(허용 목록: ${allowed.join(', ') || '없음'}).`;
    const d = store.teamDetail(otherId);
    if (!d) return '없는 팀이다.';
    const more = (d.files_total ?? 0) - d.files.length;
    const files = d.files.map((f) => f.path.endsWith('/') ? `${f.path} (새 파일 ${f.lines_added}개)` : `${f.path} (+${f.lines_added} -${f.lines_removed})`).join('\n') + (more > 0 ? `\n… 외 ${more}개` : '');
    const msgs = d.messages.filter((m) => !q || m.body.includes(q)).slice(-15).map((m) => `${m.created_at} ${m.from_label}: ${truncate(m.body, 400)}`).join('\n');
    return `# ${d.team.title} (${d.team.state})\n## 요약\n${d.summaries.slice(0, 5).map((s) => `[${s.stage}] ${truncate(s.body, 500)}`).join('\n')}\n## 바뀐 파일\n${files || '(없음)'}\n## 대화\n${msgs}`;
  }

  /** 이번 일을 시킨 쪽: PM 에게 온 마지막 지시의 보낸 이(질문에 대한 답은 세지 않음) */
  private askerOf(teamId: string): { from: string; body: string } {
    const m = this.deps.store.db.prepare(ASKER_SQL.replace('SELECT from_label', 'SELECT from_label, body')).get(teamId) as { from_label: string; body: string } | undefined;
    return { from: m?.from_label ?? '', body: m?.body ?? '' };
  }
  /** 보고로 끝난 할 일을 정리하고, 그 가운데 다른 조직이 맡긴 일의 결과만 그 조직 총괄에게 회신한다(사용자 승인 없음) */
  private settleTodos(team: TeamRow, r: { status: 'done' | 'failed'; summary: string }, asker: { from: string }): { only: boolean; xo: Record<string, unknown> } {
    const { store } = this.deps;
    const td = todosOf(store);
    let ended: { done: number[]; failed: number[] } = { done: [], failed: [] };
    try { ended = td.reported(team.id, r.status, r.summary, asker.from === '사용자', this.L(team.id).pending.join('\n')); } catch (e) { log.warn('할 일 상태 바꾸기 실패', e); }
    try {
      // 지난 보고 뒤에 받은 지시 가운데 할 일 번호가 없는 것(사용자의 짧은 말 등)이 있으면 이 조직 일도 섞인 보고다
      const loose = store.db.prepare(`SELECT 1 FROM messages m WHERE m.team_id = @team AND m.kind = 'instruction' AND m.to_label = 'PM' AND m.from_label IN ('사용자', 'PO')
        AND m.id > coalesce((SELECT max(id) FROM messages WHERE team_id = @team AND kind = 'report' AND id < (SELECT max(id) FROM messages WHERE team_id = @team AND kind = 'report')), 0)
        AND NOT EXISTS (SELECT 1 FROM todo_links l WHERE l.kind IN ('sent', 'msg') AND l.ref = CAST(m.id AS TEXT)) LIMIT 1`).get({ team: team.id });
      const ownAsk = asker.from === '사용자' || !!loose;
      const x = replyToRequesters(store, team, r, ended, { ownAsk, self: this.deps.selfRepo });
      return { only: x.only, xo: x.only ? { xorg: true } : x.replied.length ? { replied: x.replied } : {} };
    } catch (e) { log.warn('조직 간 회신 실패', e); return { only: false, xo: {} }; }
  }
  /** 팀 보고 없이 끝난 요청도 요청한 조직에 알린다(엔진 주기) */
  flushReplies(): void { try { flushReplies(this.deps.store, this.deps.selfRepo); } catch (e) { log.warn('조직 간 회신 실패', e); } }

  private finish(teamId: string, r: { status: 'done' | 'failed'; summary: string }, o: { confirmed?: boolean } = {}): void {
    this.finishInner(teamId, r, o);
    const t = this.deps.store.getTeam(teamId);
    if (t?.lifetime === 'task') this.settled(teamId);
    if (t && ['done', 'failed'].includes(t.state)) void this.closeLives(teamId);
  }
  /** 업무 팀이 끝났다(완료 보고·실패·정리): 자기 기다림은 버리고, 이 팀을 기다리던 팀에 알린다 */
  private settled(teamId: string): void { this.waits?.drop(teamId); this.waits?.changed(teamId); }

  private finishInner(teamId: string, r: { status: 'done' | 'failed'; summary: string }, o: { confirmed?: boolean } = {}): void {
    const { store } = this.deps;
    const team = store.getTeam(teamId)!;
    this.revokeGrants(teamId);
    setLanes(store, teamId, null);
    endJob(store, team, r.status);
    store.addSummary({ team_id: teamId, stage: '최종', body: r.summary });
    // 보고 받는 쪽: 이번 일을 시킨 쪽(사용자가 직접 지시했으면 사용자, 아니면 총괄)
    const asker = this.askerOf(teamId);
    store.addMessage({ team_id: teamId, from_label: 'PM', to_label: asker.from === '사용자' ? '사용자' : 'PO', kind: 'report', body: r.summary });
    // 요청받은 일만 끝났으면(only) 요청한 조직 총괄만 알린다(이 조직 총괄·팀 알림 없음)
    const { only: xorg, xo } = this.settleTodos(store.getTeam(teamId)!, r, asker);
    if (team.lifetime === 'standing') {
      store.updateTeam(teamId, { state: 'idle' });
      // 총괄이 맡긴 일의 답은 총괄에게 사건으로 넘겨 사용자에게 전하게 한다
      if (asker.from === 'PO') store.addPoEvent('team_reply', teamId, { status: r.status, asked: truncate(asker.body, 300), answer: truncate(r.summary, 2500), ...xo });
      const n = { title: st('{name} 답변', { name: team.name }), body: truncate(r.summary, 300), level: r.status === 'done' ? 'good' as const : 'warn' as const, url: `/#team-${teamId}`, tag: `ans-${teamId}`, scope: `team:${teamId}` };
      if (r.status === 'failed') this.lead(team.org_id, { ...n, scope: undefined });
      else this.teamDone(team, asker.from, xorg, n);
      return;
    }
    // 업무 완료 보고는 바로 끝내지 않는다: 사용자가 결과를 보고 「업무팀 작업종료」를 눌러야 끝난 팀으로 간다(더 시킬 일이 있으면 그대로 지시)
    if (r.status === 'done' && !o.confirmed) {
      const q = { text: st('업무를 끝냈다고 보고했습니다. 결과를 확인하고 「업무팀 작업종료」를 누르면 끝난 팀으로 갑니다. 더 할 일이 있으면 그대로 지시하세요.'), options: [st('업무팀 작업종료')], asked_at: nowIso(), kind: 'close' };
      store.updateTeam(teamId, { state: 'waiting_human', stage: 4, question: JSON.stringify(q) });
      store.addDecision(teamId, 'agent', 'done', st('업무 완료 보고 · 종료 확인 대기'));
      store.addPoEvent('report', teamId, { status: 'done', asked_by: asker.from, answer: truncate(r.summary, 2500), awaiting_close: true, ...xo });
      store.addChat({ role: 'event', body: st('「{name}」 업무 완료 보고 · 결과를 확인하고 종료하세요', { name: team.name }), team_id: teamId, tone: 'good', links: [{ label: st('업무팀 작업종료'), href: `action:finish-team:${teamId}` }, { label: st('팀 채널 열기'), href: `#team-${teamId}` }] });
      this.teamDone(team, asker.from, xorg, { title: st('업무 완료 · 종료 확인'), body: `${team.name}\n${truncate(r.summary, 300)}`, level: 'good', url: `/#team-${teamId}`, scope: `team:${teamId}` });
      return;
    }
    store.updateTeam(teamId, { state: r.status, stage: r.status === 'done' ? 4 : team.stage, finished_at: nowIso(), question: null });
    store.updateTask(team.task_id!, { status: r.status, finished_at: nowIso() });
    store.addDecision(teamId, 'agent', r.status, r.status === 'done' ? st('업무 완료 보고') : st('실패 보고'));
    store.addPoEvent('report', teamId, { status: r.status, asked_by: asker.from, answer: truncate(r.summary, 2500), ...xo });
    if (r.status === 'failed') this.lead(team.org_id, { title: st('업무 실패'), body: `${team.name}\n${truncate(r.summary, 300)}`, level: 'crit', url: `/#team-${teamId}` });
    else this.teamDone(team, asker.from, xorg, { title: st('업무 완료'), body: `${team.name}\n${truncate(r.summary, 300)}`, level: 'good', url: `/#team-${teamId}`, scope: `team:${teamId}` });
  }

  /** 총괄 이름의 알림(실패·멈춤·장애) */
  private lead(orgId: string | null | undefined, n: Notice): void { leadNotify(this.deps.store, this.deps.notifier, orgId, n); }

  /**
   * 완료·답 알림 — 「지시한 쪽이 알린다」. 사용자가 직접 시킨 일이면 팀 알림.
   * 총괄이 맡긴 일이면 총괄이 전하므로 팀 알림은 대기(정해진 시간 안에 총괄이 안 전하면 대신 보냄). 설정에서 켜면 팀 알림도 바로.
   * 다른 조직 요청의 결과면 요청 원 조직 총괄만 알린다.
   */
  private teamDone(team: TeamRow, askerFrom: string, xorg: boolean, n: Notice): void {
    if (xorg) return;
    if (!leadOwned(team.lifetime, askerFrom) || this.deps.store.getSettings().leadWorkTeamNotify) { void this.deps.notifier.send(n); return; }
    queueFallback(this.deps.store, team.id, n);
  }

  /**
   * 맥락이 큰 세션을 오래 쉰 뒤 이어 쓰려 하면(캐시가 식어 수십만 토큰을 다시 씀) 요약으로 새 세션 — 큰 맥락 팀의 재개 비용을 줄인다.
   * 총괄에게 「맥락 큼」 사건(새 팀으로 이어가기 권고 포함)을 한 번 남긴다. 바꿨으면 true
   */
  private coolRotate(teamId: string, agent: { id: string; session_id: string | null; context_tokens: number; updated_at: string }, who: string): boolean {
    if (bgTasks(agent.id).length) return false; // 뒤에서 도는 작업이 있는 세션은 그대로 쓴다
    const r = coldBigSession(agent, Date.now());
    if (!r) return false;
    const { store } = this.deps;
    store.updateAgent(agent.id, { session_id: null });
    store.addDecision(teamId, 'engine', 'rotate', st('{who} 맥락 {k}k · {min}분 쉼 → 요약으로 새 세션(이어 쓰면 캐시를 다시 써서 비쌈)', { who, k: Math.round(agent.context_tokens / 1000), min: r.idleMin }));
    store.addPoEvent('context_big', teamId, { who, tokens: agent.context_tokens, idle_min: r.idleMin, note: '큰 맥락 세션을 요약으로 새로 시작했다. 일이 계속 길어지면 새 팀으로 이어가기(지금 결과 요약을 넘겨)를 사용자에게 권할 것' });
    return true;
  }

  /** 턴이 끝날 때마다 변경 파일 수집 + 같은 프로젝트 팀과 겹침 확인. */
  private async collect(teamId: string): Promise<void> {
    const { store } = this.deps;
    const t = store.getTeam(teamId);
    if (!t?.worktree_path || !t.base_sha) return;
    try {
      const [rows, wip] = await Promise.all([collectChanges(t.worktree_path, t.base_sha), wipCount(t.worktree_path).catch(() => null)]);
      await store.replaceFileChanges(teamId, rows);
      store.setWip(teamId, wip);
      if (!t.project_id || !rows.length) return;
      // 겹침은 「일하는 중인 팀끼리」 · 「아직 기준 브랜치에 병합되지 않은 변경」만 본다(끝난 팀·종료 확인 대기 팀·이미 dev 에 들어간 변경은 소음)
      const base = store.getProject(t.project_id)?.base_ref ?? '';
      const unmerged = async (wt: string | null, fallback: string[]) => (wt && base ? await unmergedPaths(wt, base).catch(() => null) : null) ?? new Set(fallback);
      const mine = await unmerged(t.worktree_path, rows.map((r) => r.path));
      if (!mine.size) return;
      const l = this.L(teamId);
      for (const o of store.listTeams(`project_id = '${t.project_id.replace(/'/g, "''")}' AND id != '${teamId.replace(/'/g, "''")}' AND state IN ('running','paused','waiting_human','queued')`)) {
        if (o.state === 'waiting_human' && parseJson<{ kind?: string } | null>(o.question, null)?.kind === 'close') continue;
        const theirs = await unmerged(o.worktree_path, store.teamFiles(o.id).map((f) => f.path));
        const shared = [...theirs].filter((p) => mine.has(p));
        const key = `${o.id}:${shared.sort().join(',')}`;
        if (shared.length && !l.overlapsSent.has(key)) {
          l.overlapsSent.add(key);
          store.addPoEvent('overlap', teamId, { other: o.id, files: shared.slice(0, 20) });
          store.addDecision(teamId, 'engine', 'overlap', st('「{name}」 팀과 같은 파일 {n}개: {files}', { name: o.name, n: shared.length, files: shared.slice(0, 3).join(', ') }));
        }
      }
    } catch (e) { log.warn(`변경 수집 실패 ${teamId}`, e); }
  }

  /* ================= 사람·엔진 조작 ================= */

  async pause(teamId: string, kind: 'engine-soft' | 'user' | 'hours', reason: string): Promise<void> {
    const { store } = this.deps;
    const team = store.getTeam(teamId);
    if (!team) return;
    if (['done', 'failed', 'archived'].includes(team.state)) throw new ConflictError(st('끝난 팀은 멈출 수 없습니다'));
    store.addDecision(teamId, kind === 'user' ? 'user' : 'engine', 'pause', reason);
    const l = this.live.get(teamId);
    // 강한 멈춤 해제가 pause_kind 를 engine-soft 로 바꾸므로 먼저 풀고 이유를 적는다
    if (l?.hardPaused) await this.continueTree(teamId, st('멈춤 요청 처리를 위해 강한 멈춤 해제'));
    store.updateTeam(teamId, { paused_reason: reason, pause_kind: kind });
    if (l?.loop) {
      l.pausePending = true;
      this.deps.slots.cancelTeam(teamId);
      await Promise.all([l.handle?.interrupt(), ...[...l.subHandles].map((h) => h.interrupt())]);
    } else if (['queued', 'waiting_human', 'running', 'idle', 'down', 'reviving'].includes(team.state) || l?.starting) {
      store.updateTeam(teamId, { state: 'paused' });
    }
    // 엔진 멈춤은 총괄을 깨우지 않는다(빨강 구간에 총괄 턴까지 돌면 부하만 늘어난다)
    if (kind === 'engine-soft') this.lead(team.org_id, { title: st('팀 일시정지'), body: `${team.name}: ${reason}`, level: 'warn', url: `/#team-${teamId}`, tag: `pause-${teamId}` });
  }

  /** 강한 멈춤: 프로세스 트리 SIGSTOP. 엔진이 pids 를 넘긴다. */
  /** 강한 멈춤(SIGSTOP)된 프로세스 트리를 깨운다. */
  async continueTree(teamId: string, reason: string): Promise<void> {
    const procs = await listProcs();
    signalTree(descendants(procs, this.rootPids(teamId)), 'SIGCONT');
    this.markHardPaused(teamId, false, reason);
  }

  markHardPaused(teamId: string, on: boolean, reason: string): void {
    const l = this.L(teamId);
    l.hardPaused = on;
    this.deps.store.updateTeam(teamId, { pause_kind: on ? 'engine-hard' : 'engine-soft' });
    this.deps.store.addDecision(teamId, 'engine', on ? 'hard-pause' : 'hard-resume', reason);
  }

  /** 사람이 직접 재개한 팀은 15분 동안 엔진이 자동으로 멈추지 않는다(메모리 한계 제외). */
  private grace = new Map<string, number>();
  static readonly RESUME_GRACE_MS = 15 * 60_000;
  inGrace(teamId: string, now = Date.now()): boolean { const g = this.grace.get(teamId); return g !== undefined && now < g; }
  graceUntil(teamId: string): string | null { const g = this.grace.get(teamId); return g && Date.now() < g ? new Date(g).toISOString() : null; }

  async resume(teamId: string, by: 'engine' | 'user', reason = ''): Promise<void> {
    this.resumeNow(teamId, by, reason);
    this.replayDeferred(teamId);
  }

  private resumeNow(teamId: string, by: 'engine' | 'user', reason: string): void {
    const { store } = this.deps;
    const team = store.getTeam(teamId);
    if (!team) return;
    if (by === 'user') {
      this.grace.set(teamId, Date.now() + Orchestrator.RESUME_GRACE_MS);
      if (this.isClosed(teamId)) this.hours!.grant(teamId); // 시간 밖에 사용자가 재개 = 이 팀만 지금 켜기
    }
    const l = this.L(teamId);
    // 다른 팀을 기다리던 팀을 사람이 재개 = 기다리지 않고 진행
    if (by === 'user' && team.pause_kind === 'deps') this.waits?.release(teamId, '사용자');
    store.addDecision(teamId, by, 'resume', reason || st('재개'));
    store.updateTeam(teamId, { paused_reason: null, pause_kind: null });
    if (l.loop) { l.pausePending = false; if (l.handle) l.handle.pauseRequested = false; return; }
    if (team.state !== 'paused') return;
    l.pending = l.pending.filter((x) => !x.startsWith(HOURS_NOTE));
    if (team.question) { store.updateTeam(teamId, { state: team.lifetime === 'standing' ? 'idle' : 'waiting_human' }); return; }
    if (team.lifetime === 'standing') {
      store.updateTeam(teamId, { state: 'idle' });
      if (l.pending.length) this.wake(teamId, l.pending.splice(0).join('\n\n'));
      return;
    }
    const pm = store.agentByRole(teamId, 'pm');
    if (!team.started_at || !pm?.session_id) { store.updateTeam(teamId, { state: 'queued' }); return; }
    // 운영 시간 시작은 여러 팀이 한꺼번에 풀리므로 대기열로 보내 자원 엔진이 자리에 맞춰 시작한다
    if (by === 'engine' && team.pause_kind === 'hours') { this.hoursQueued.add(teamId); store.updateTeam(teamId, { state: 'queued' }); return; }
    store.updateTeam(teamId, { state: 'running' });
    this.kick(teamId, '일시정지가 풀렸다. 할 일 목록을 확인하고 이어서 진행해라.');
  }

  /* ----- 운영 시간(시간 밖) ----- */

  /** 운영 시간 시작으로 대기열에 들어간 팀(시작 문구용) */
  private hoursQueued = new Set<string>();

  /** 돌고 있지 않은 팀을 「운영 시간 밖」으로 멈춰 둔다(시작 때 자동 재개) */
  holdForHours(teamId: string): void {
    const t = this.deps.store.getTeam(teamId);
    if (t?.question && t.lifetime === 'task' && t.state !== 'paused') this.defer(teamId, { k: 'run', text: HOURS_RESUME });
    this.deps.store.updateTeam(teamId, { state: 'paused', pause_kind: 'hours', paused_reason: st('운영 시간 밖 · 시작 때 자동으로 이어서 합니다') });
  }

  /* ----- 로그인 기다림(AI 계정 로그인이 풀림) ----- */

  /** 다시 로그인되어 대기열에 들어간 팀(시작 문구용) */
  private loginQueued = new Set<string>();

  /** 이 팀이 지금 로그인을 기다려야 하나(PM 계정 · 못 맡긴 팀원의 계정) */
  private loginWait(teamId: string, roleKey = 'pm'): boolean {
    const roles = this.rolesOf(teamId);
    return [...new Set(['pm', roleKey])].some((k) => {
      const r = roles.find((x) => x.key === k);
      return (k === 'pm' || !!r) && !!this.deps.accounts?.waitingOn(r?.account, k !== 'pm');
    });
  }

  /** 새 턴을 시작하지 않고 세워 둔다. 하던 지시·쌓인 지시는 DB 에 남긴다(재시작에도 유지). 팀별 알림·장애 사건은 내지 않는다 — 계정 알림 하나뿐 */
  private holdForLogin(teamId: string, roleKey: string, prompt: string): void {
    const { store } = this.deps;
    const role = this.rolesOf(teamId).find((r) => r.key === roleKey);
    const name = this.deps.accounts!.waitingOn(role?.account, roleKey !== 'pm')?.name ?? '';
    store.setKv(`loginwait:${teamId}`, roleKey);
    this.park(teamId, prompt, 'login', st('「{name}」 로그인 기다림 · 다시 로그인하면 자동으로 이어서 합니다', { name }), LOGIN_RESUME);
  }

  /** 서버 재시작을 기다리며 새 턴을 멈춤 — 다시 뜨거나 취소되면 이어서 한다(releaseRestart) */
  private holdForRestart(teamId: string, prompt: string): void {
    this.park(teamId, prompt, 'restart', st('서버 재시작 기다림 · 다시 시작한 뒤 자동으로 이어서 합니다'), RESTART_RESUME);
  }

  private park(teamId: string, prompt: string, kind: 'login' | 'restart', why: string, resume: string): void {
    const { store } = this.deps;
    const l = this.L(teamId);
    const team = store.getTeam(teamId)!;
    const k = team.lifetime === 'standing' ? 'wake' as const : 'pending' as const;
    // 첫 지시(brief)는 시작할 때 다시 만들어 주므로 남기지 않는다
    const fresh = !store.agentByRole(teamId, 'pm')?.session_id && prompt.replace(`${CUT}\n`, '').startsWith('## 업무');
    for (const text of [...(fresh ? [] : [prompt]), ...l.pending.splice(0)]) if (!text.startsWith(HOURS_NOTE)) this.defer(teamId, { k, text }, true);
    if (team.lifetime === 'task' && team.question) this.defer(teamId, { k: 'run', text: resume });
    l.errors = 0;
    store.updateTeam(teamId, { state: 'paused', pause_kind: kind, paused_reason: why, error: null });
    store.addDecision(teamId, 'engine', 'pause', why);
    store.addMessage({ team_id: teamId, from_label: 'PO 엔진', kind: 'engine', body: why });
    bus.changed('team');
  }

  /** 재시작을 기다리며 멈춘 팀을 푼다(서버가 다시 떴거나 예약을 취소함) */
  releaseRestart(): void {
    const { store } = this.deps;
    for (const t of store.listTeams("state = 'paused' AND pause_kind = 'restart'")) {
      if (this.isRunning(t.id)) continue;
      if (this.isClosed(t.id)) { this.holdForHours(t.id); continue; }
      store.updateTeam(t.id, { state: t.lifetime === 'standing' ? 'idle' : t.question ? 'waiting_human' : 'queued', paused_reason: null, pause_kind: null });
      this.replayDeferred(t.id);
    }
  }

  /**
   * 엔진 틱마다: 다시 쓸 수 있게 된 팀을 푼다. 업무 팀은 대기열로(자원 엔진이 자리에 맞춰 시작),
   * 자리 규칙이 없는 직속 팀은 한 틱에 하나씩 · 빨강 구간에는 기다린다(한꺼번에 몰리지 않게).
   */
  releaseLogins(zone: Zone): void {
    const { store } = this.deps;
    let woke = false;
    for (const t of store.listTeams("state = 'paused' AND pause_kind = 'login'")) {
      if (this.isRunning(t.id) || this.loginWait(t.id, store.getKv<string>(`loginwait:${t.id}`, 'pm'))) continue;
      const closed = this.isClosed(t.id);
      const standing = t.lifetime === 'standing';
      if (standing && !closed) { if (woke || zone === 'red') continue; woke = true; }
      store.setKv(`loginwait:${t.id}`, null);
      if (closed) { this.holdForHours(t.id); continue; }
      store.addDecision(t.id, 'engine', 'resume', st('다시 로그인되어 이어서 진행'));
      const state = standing ? 'idle' : t.question ? 'waiting_human' : 'queued';
      if (state === 'queued') this.loginQueued.add(t.id);
      store.updateTeam(t.id, { state, paused_reason: null, pause_kind: null });
      this.replayDeferred(t.id);
    }
  }

  /* ----- 다른 팀 기다림(선행 조건) ----- */

  /** 사람 기다림(waiting_human)이 아니라 멈춤의 한 종류로 둔다: 질문·알림·정체 경보가 없고 자리를 쓰지 않는다 */
  private holdForWait(teamId: string): void {
    this.deps.store.updateTeam(teamId, { state: 'paused', pause_kind: 'deps', paused_reason: this.waits!.label(teamId), nudges: 0 });
    bus.changed('team');
  }
  refreshWait(teamId: string): void { if (this.deps.store.getTeam(teamId)?.pause_kind === 'deps') this.holdForWait(teamId); }

  /** 총괄·사용자가 기다림을 등록함: 일하는 중이면 알리고, 대기열이면 세워 둔다. 직속 팀·질문 대기는 상태를 그대로 두고 풀리면 전한다 */
  onWaitAdded(teamId: string, text: string): void {
    const t = this.deps.store.getTeam(teamId)!;
    if (this.isRunning(teamId)) { this.pushNote(teamId, `[플랫폼] 총괄이 이 팀을 기다리게 했다: ${text}. 지금 할 수 있는 일을 마저 하고, 그 결과가 있어야 하는 일은 하지 말고 report 없이 턴을 끝내라. 풀리면 알려 주고 이어서 진행한다.`); return; }
    if (t.lifetime === 'task' && (t.state === 'queued' || (t.state === 'paused' && t.pause_kind === 'deps'))) this.holdForWait(teamId);
  }

  pushNote(teamId: string, text: string): void { const l = this.L(teamId); l.pending.push(text.trim()); l.handle?.flush?.(); }

  /** 기다리던 조건이 모두 풀렸다 → 대기열로(자원 엔진이 자리에 맞춰 시작). 직속 팀은 깨운다. 다른 이유로 멈춘 팀은 그대로 두고 재개 때 전한다 */
  continueAfterWait(teamId: string): boolean {
    const { store } = this.deps;
    const t = store.getTeam(teamId);
    if (!t) return false;
    if (t.lifetime === 'standing') { if (t.state !== 'idle' || t.question) return false; this.wake(teamId, '기다리던 조건이 풀렸으니 이어서 할 일을 진행해라.'); return true; }
    if (t.state !== 'paused' || t.pause_kind !== 'deps') return false;
    store.updateTeam(teamId, { state: 'queued', paused_reason: null, pause_kind: null });
    return true;
  }

  deferred(teamId: string): number { return this.deps.store.getKv<Deferred[]>(`hoursq:${teamId}`, []).length; }

  /** 끝난·정리한 팀: 받아 둔 지시를 버린다(나중에 복귀했을 때 옛 지시가 저절로 시작되지 않게) */
  private dropDeferred(teamId: string): void { if (this.deferred(teamId)) this.deps.store.setKv(`hoursq:${teamId}`, []); }

  /** 이 질문에 받아 둔 답(질문은 물은 시각으로 가린다) */
  private heldAnswer(teamId: string, at: string | undefined): Extract<Deferred, { k: 'answer' }> | undefined {
    return this.deps.store.getKv<Deferred[]>(`hoursq:${teamId}`, []).find((x): x is Extract<Deferred, { k: 'answer' }> => x.k === 'answer' && x.at === at);
  }

  /** all: 같은 글이라도 버리지 않는다(실제 지시일 수 있음) */
  private defer(teamId: string, d: Deferred, all = false): void {
    const { store } = this.deps;
    let q = store.getKv<Deferred[]>(`hoursq:${teamId}`, []);
    // 한 질문에는 마지막 답만 남긴다(승인했다가 거절로 바꾸면 거절)
    if (d.k === 'answer') q = q.filter((x) => !(x.k === 'answer' && x.at === d.at));
    if (d.k === 'run' && q.some((x) => x.k === 'run')) return;
    // 총괄이 같은 지시를 다시 보내면 한 번만
    if (d.k === 'message' && d.actor === 'po' && q.some((x) => x.k === 'message' && x.actor === 'po' && x.text === d.text)) return;
    // 점검 이상·연결 끊김처럼 같은 깨우기가 되풀이되면 한 번만
    if (!all && d.k === 'wake' && q.some((x) => x.k === 'wake' && x.text.slice(0, 80) === d.text.slice(0, 80))) return;
    store.setKv(`hoursq:${teamId}`, [...q, d]);
    bus.changed('team');
  }

  /** 시간 밖에 받아 둔 지시·답·깨우기를 처리한다. 아직 시간 밖·멈춤·대기열이면 그대로 둔다(다음 기회에). */
  replayDeferred(teamId: string): number {
    const { store } = this.deps;
    const q = store.getKv<Deferred[]>(`hoursq:${teamId}`, []);
    const team = store.getTeam(teamId);
    if (!q.length || !team || this.isClosed(teamId) || team.state === 'queued' || (team.state === 'paused' && team.pause_kind !== 'deps')) return 0;
    store.setKv(`hoursq:${teamId}`, []);
    if (['done', 'failed', 'archived'].includes(team.state)) return 0;
    // 답을 먼저 — 지시가 팀을 먼저 깨우면 승인·거절이 답으로 처리되지 못한다. 그다음 「일하던 중」, 나머지는 받은 순서대로
    const rank = (d: Deferred) => (d.k === 'answer' ? 0 : d.k === 'run' ? 1 : 2);
    for (const d of [...q].sort((a, b) => rank(a) - rank(b))) {
      try {
        const cur = store.getTeam(teamId)!;
        if (d.k === 'message') this.message(teamId, d.text, d.actor, d.as, { silent: true });
        else if (d.k === 'answer') {
          if (cur.question && !this.isRunning(teamId) && askedAt(cur.question) === d.at) this.answer(teamId, d.text, d.by, { ok: d.ok, task: d.task, silent: true });
          else this.L(teamId).pending.push(`${d.by} 답변(앞선 질문에 대한 것): ${forAgent(this.deps.cfg, d.text)}`); // 그 질문이 이미 없어졌다 → 다른 질문의 답으로 쓰지 않는다
        } else if (d.k === 'run') {
          if (cur.state !== 'waiting_human' || !cur.question || this.isRunning(teamId)) continue;
          store.updateTeam(teamId, { state: 'running', nudges: 0 });
          this.kick(teamId, `${d.text} 네가 올린 질문은 답 없이 그대로 남아 있다. 답을 짐작하지 마라.`);
        }
        else if (cur.lifetime === 'standing') this.wake(teamId, d.text);
        else this.L(teamId).pending.push(d.text);
      } catch (e) { log.warn(`받아 둔 지시 처리 실패 ${teamId}`, e); }
    }
    return q.length;
  }

  /** 일하는 팀에 플랫폼 알림(마감 등) — 지시가 아니므로 지시한 쪽·할 일 목록은 바뀌지 않는다 */
  notice(teamId: string, text: string, shown: string): void {
    this.deps.store.addMessage({ team_id: teamId, from_label: 'PO 엔진', kind: 'engine', body: shown });
    if (this.isRunning(teamId)) this.L(teamId).pending.push(`${HOURS_NOTE} ${text}`);
  }

  /** 브라우저에서 할 일이 끝난 것을 엔진이 확인함(끝난 주소에 닿음) → 답이 온 것처럼 이어서 하게 */
  browserDone(teamId: string, url: string): void {
    const { store } = this.deps;
    if (this.isRunning(teamId) || !store.getTeam(teamId)?.question) return;
    store.addMessage({ team_id: teamId, from_label: 'PO 엔진', to_label: 'PM', kind: 'engine', body: st('브라우저에서 끝난 것을 확인했습니다({url}) · 이어서 진행합니다', { url: truncate(url.replace(/[?#].*$/, ''), 200) }) });
    this.answer(teamId, '(자동 확인) 사용자가 브라우저에서 할 일을 끝냈다. 이어서 진행해라.', '사용자', { silent: true });
  }

  /** 총괄이 대신 답해도 되는 질문인가: PM 질문(ask_human)·완료 뒤 종료 대기. 예산·명령 승인·임시 권한은 사람만 답한다 */
  static poCanAnswer(question: string | null): boolean {
    if (!question) return false;
    const k = parseJson<{ kind?: string } | null>(question, null)?.kind;
    return !k || k === 'ask' || k === 'close';
  }

  answer(teamId: string, text: string, by: '사용자' | '총괄' = '사용자', o: { ok?: boolean; task?: boolean; when?: 'now' | 'start'; silent?: boolean } = {}): 'delivered' | 'queued' {
    const { store } = this.deps;
    const team = store.getTeam(teamId);
    if (!team) throw new Error(st('팀이 없습니다'));
    const q = parseJson<{ kind?: string; command?: string; tools?: string[]; approval_id?: string; po_review?: boolean; browser?: { id: string; url: string } } | null>(team.question, null);
    // 외부 연결 승인 카드: 도구 호출이 기다리고 있다(턴은 도는 중) → 답만 넘긴다
    if (q?.kind === 'mcp' && q.approval_id && this.deps.mcp) {
      // 카드 선택지(이번만·이 작업 동안·이 도구 항상·이 연결 전체 항상·거절·이 도구 항상 거절) — 예전 「승인·이 항목 자동 승인」도 받는다
      const picked = (Object.keys(CHOICE_LABEL) as (keyof typeof CHOICE_LABEL)[]).find((k) => isOpt(k === 'site' ? text.replace(/ \([^()]*\)$/, '') : text, CHOICE_LABEL[k]));
      const choice: ApprovalChoice = picked ?? (isOpt(text, '이 항목 자동 승인') ? 'tool' : isOpt(text, '승인') || /^(승인|허락|ok|yes|approve)/i.test(text.trim()) ? 'once' : 'deny');
      // 승인 답은 「지시」가 아니다(알림 라우팅의 마지막 지시한 쪽을 바꾸지 않게 kind=approval)
      store.addMessage({ team_id: teamId, from_label: by === '총괄' ? 'PO' : '사용자', to_label: 'PM', kind: 'approval', body: text });
      store.addDecision(teamId, by === '총괄' ? 'agent' : 'user', 'answer', truncate(text, 200));
      if (!this.deps.mcp.approvals.answer(q.approval_id, choice, by)) store.updateTeam(teamId, { question: null, state: this.isRunning(teamId) ? 'running' : 'idle' });
      return 'delivered';
    }
    if (!team.question || !['waiting_human', 'paused', 'idle', 'down'].includes(team.state) || this.isRunning(teamId)) throw new ConflictError(st('지금은 답할 질문이 없습니다'));
    // 브라우저에서 할 일을 마쳤다는 답 → 창을 다시 숨긴다
    if (q?.browser) this.deps.mcp?.reg.browser?.release(team.org_id ?? 'o-default', q.browser.id);
    // 운영 시간 밖: 팀을 다시 일하게 하는 답은 받아 두거나(시작 때) 이 팀만 지금 켠다. 끝내는 답은 바로 처리
    const ends = isOpt(text, '여기서 마무리') || (q?.kind === 'close' && isOpt(text, '업무팀 작업종료')) || (q?.kind === 'budget' && text.includes('마무리'));
    if (!ends && this.isClosed(teamId)) {
      if (o.when === 'now' && by === '사용자') {
        this.hours!.grant(teamId);
        if (team.state === 'paused') this.resumeNow(teamId, 'user', st('사용자가 이 팀만 지금 켬'));
      } else {
        store.addMessage({ team_id: teamId, from_label: by === '총괄' ? 'PO' : '사용자', to_label: 'PM', kind: 'reply', body: text });
        this.defer(teamId, { k: 'answer', text, by, ok: o.ok, task: o.task, at: askedAt(team.question) });
        return 'queued';
      }
    }
    // 지금 답했으니 이 질문에 받아 둔 옛 답은 버린다
    if (this.heldAnswer(teamId, askedAt(team.question))) store.setKv(`hoursq:${teamId}`, store.getKv<Deferred[]>(`hoursq:${teamId}`, []).filter((x) => !(x.k === 'answer' && x.at === askedAt(team.question))));
    this.L(teamId).errors = 0;
    if (!o.silent) store.addMessage({ team_id: teamId, from_label: by === '총괄' ? 'PO' : '사용자', to_label: 'PM', kind: 'reply', body: text });
    store.addDecision(teamId, by === '총괄' ? 'agent' : 'user', 'answer', truncate(text, 200));
    if (q?.kind === 'budget') {
      if (text.includes('마무리') || isOpt(text, '여기서 마무리')) { store.updateTeam(teamId, { question: null }); this.finish(teamId, { status: 'failed', summary: st('예산 상한에서 사용자가 마무리를 선택했다. 지금까지 사용 {cost}', { cost: `$${team.cost_usd.toFixed(2)}` }) }); return 'delivered'; }
      store.updateTeam(teamId, { budget_usd: Math.round((team.budget_usd ?? Math.max(1, team.cost_usd)) * 1.5 * 100) / 100 });
    }
    const said0 = /승인|허용|approve|allow|yes|ok|진행/i.test(text) && !/거절|안\s*돼|reject|deny|no\b|취소|cancel/i.test(text);
    const actor = by === '총괄' ? 'agent' : 'user';
    // 총괄에게 넘겼던 권한 요청에 사용자가 먼저 답함 → 사용자 답이 우선(기록)
    if (by === '사용자' && q?.po_review && (q.kind === 'approval' || q.kind === 'tools')) logPermit(store, { team_id: teamId, kind: q.kind, subject: q.kind === 'tools' ? (q.tools ?? []).join(', ') : q.command ?? '', decision: (o.ok ?? said0) ? 'approve' : 'deny', by: '사용자', reason: truncate(text, 300), scope: null });
    if (q?.kind === 'approval' && q.command) {
      const ok = o.ok ?? said0;
      if (ok) { this.L(teamId).approved.add(q.command); if (o.task) this.L(teamId).approvedTask.add(q.command); }
      store.addDecision(teamId, actor, ok ? 'approve' : 'reject', (ok ? st('명령 승인: {command}', { command: truncate(q.command, 200) }) : st('명령 거절: {command}', { command: truncate(q.command, 200) })));
      text = ok ? `승인됨. 이 명령을 그대로(한 글자도 바꾸지 말고) 한 번 실행해라: ${q.command}` : `거절됨: ${text}. 그 명령은 실행하지 말고 다른 방법을 찾거나 report 해라.`;
    }
    if (q?.kind === 'tools' && q.tools?.length) {
      const ok = o.ok ?? said0;
      const tools = expandGrant(q.tools);
      if (ok) store.setKv(`grant:${teamId}`, [...new Set([...this.grants(teamId), ...tools])]);
      store.addDecision(teamId, actor, ok ? 'grant' : 'reject', (ok ? st('임시 권한 승인: {tools}', { tools: q.tools.join(', ') }) : st('임시 권한 거절: {tools}', { tools: q.tools.join(', ') })));
      text = ok ? `승인됨. 임시 권한(${q.tools.join(', ')})을 받았다. 이제 그 도구로 하던 일을 이어서 해라.` : `거절됨: ${text}. 그 도구 없이 할 수 있는 방법을 찾거나 report 해라.`;
    }
    if (q?.kind === 'close' && isOpt(text, '업무팀 작업종료')) { this.finalizeTask(teamId, st('사용자')); return 'delivered'; }
    if (isOpt(text, '여기서 마무리')) { store.updateTeam(teamId, { question: null }); this.finish(teamId, { status: 'done', summary: `${st('사용자가 여기서 마무리를 선택했다.')}\n${store.summaries(teamId, 1)[0]?.body ?? ''}` }, { confirmed: true }); return 'delivered'; }
    store.updateTeam(teamId, { question: null, state: 'running', nudges: 0, paused_reason: null, pause_kind: null });
    const said = forAgent(this.deps.cfg, text) + (q?.browser ? `\n(부탁했던 브라우저 탭: ${q.browser.url} — 창이 떠 있었다면 다시 숨겼다. browser_tabs(list)로 그 탭을 골라 결과를 확인하고 이어 가라)` : '');
    if (team.lifetime === 'standing') { store.updateTeam(teamId, { state: 'idle' }); this.wake(teamId, `${by} 답변: ${said}`); return 'delivered'; }
    this.kick(teamId, `${by} 답변: ${said}`);
    this.replayDeferred(teamId);
    return 'delivered';
  }

  /**
   * 총괄의 권한 판단(approve_permission / deny_permission) — 「총괄이 권한 요청 판단」을 켠 조직에서 총괄에게 넘어온 요청만.
   * 근거 필수 · 범위: once 이번만 / task 이 작업 동안(같은 명령을 이 작업이 끝날 때까지). 승인하면 팀은 바로 이어서 일한다.
   */
  /** 총괄이 판단하면 안 되는 이유(하드 차단) — 프리릴리스 예외는 저장소 공개 여부를 실제로 확인 */
  private permitHard(team: TeamRow, kind: 'approval' | 'tools', command: string | undefined, tools: string[] | undefined): Promise<string | null> {
    const project = this.deps.store.getProject(team.project_id);
    return hardReasonAsync(kind, command, tools, [...(project?.protected_branches ?? []), project?.base_ref ?? '', 'main', 'master', 'prod', 'production'], this.deps.permitVisibility);
  }

  async poPermit(teamId: string, approve: boolean, reason: string, scope: 'once' | 'task' = 'once'): Promise<string> {
    const { store } = this.deps;
    const team = store.getTeam(teamId);
    if (!team) return '팀이 없다.';
    const q = parseJson<{ kind?: 'approval' | 'tools'; command?: string; tools?: string[]; po_review?: boolean; po_until?: string; po_block?: { code: string; detail: string } } | null>(team.question, null);
    if (!q || (q.kind !== 'approval' && q.kind !== 'tools')) return '처리할 수 없다 — 이미 사람이 답했거나 끝났다(이 팀에 기다리는 권한 요청이 없다).';
    if (!q.po_review) {
      // 요청 때 옵션이 꺼져 있었는데 지금은 켜졌으면 다시 판정해 총괄이 처리한다
      const nowOn = poPermitsOn(store, team.org_id);
      const again = q.po_block?.code === 'off' && nowOn ? await this.permitHard(team, q.kind, q.command, q.tools) : 'x';
      if (again !== null) {
        const why = q.po_block?.code === 'off' ? (nowOn ? `하드 차단 — ${again}` : '옵션 꺼짐(조직 설정 「총괄이 권한 요청 판단」)') : q.po_block?.code === 'timeout' ? '시간 초과(총괄이 5분 안에 판단하지 못해 사람에게 넘어감)' : q.po_block?.detail ?? '사람에게 넘어감';
        return `처리할 수 없다 — 사람에게 넘어간 이유: ${why}. 사용자에게 팀 채널에서 답해 달라고 한 줄로 알린다.`;
      }
    }
    if (!reason.trim()) return '근거를 적어야 한다.';
    if (this.isClosed(teamId) && this.heldAnswer(teamId, askedAt(team.question))?.by === '사용자') return '처리할 필요 없다 — 사용자가 이미 답했고, 조직 운영 시간이 시작되면 팀에 전한다(사용자 답이 우선).';
    const subject = q.kind === 'tools' ? (q.tools ?? []).join(', ') : q.command ?? '';
    logPermit(store, { team_id: teamId, kind: q.kind, subject, decision: approve ? 'approve' : 'deny', by: '총괄', reason, scope });
    const sent = this.answer(teamId, approve ? st('총괄 승인({scope}) — 근거: {reason}', { scope: scope === 'task' ? st('이 작업 동안') : st('이번만'), reason }) : st('총괄 거절 — 근거: {reason}', { reason }), '총괄', { ok: approve, task: approve && scope === 'task' });
    if (sent === 'queued') return `${approve ? '승인' : '거절'}을 받아 두었다: ${subject}. 지금은 조직 운영 시간 밖이라 시작 때 팀에 전한다.`;
    return approve ? `승인했다(${scope === 'task' ? '이 작업 동안' : '이번만'}): ${subject}. 팀이 이어서 일한다.` : `거절했다: ${subject}. 팀에 이유를 전했다.`;
  }

  /** 총괄이 정해진 시간 안에 판단 못 한 권한 요청 → 사람에게(팀 알림) */
  permitTimeouts(now = Date.now()): number {
    const { store } = this.deps;
    let n = 0;
    for (const t of store.listTeams("question IS NOT NULL AND state IN ('waiting_human','idle','paused','down')")) {
      const q = parseJson<Record<string, unknown> | null>(t.question, null);
      if (!q?.po_review || !q.po_until || Date.parse(String(q.po_until)) > now) continue;
      if (this.heldAnswer(t.id, askedAt(t.question))) continue; // 운영 시간 밖에 이미 답을 받아 두었다
      store.updateTeam(t.id, { question: JSON.stringify({ ...q, po_review: false, po_block: { code: 'timeout', detail: '시간 초과(총괄이 5분 안에 판단하지 못함)' } }) });
      logPermit(store, { team_id: t.id, kind: String(q.kind), subject: q.kind === 'tools' ? ((q.tools as string[]) ?? []).join(', ') : String(q.command ?? ''), decision: 'handoff', by: '엔진', reason: st('총괄이 5분 안에 판단하지 못함'), scope: null });
      store.addDecision(t.id, 'engine', 'permit', st('총괄이 시간 안에 판단하지 못해 사람에게 넘김'));
      this.deps.notifier.send({ title: st('사람 확인 필요'), body: `${t.name}: ${String(q.text ?? '')}`, level: 'crit', url: `/#team-${t.id}`, tag: `ask-${t.id}`, scope: `team:${t.id}` });
      n++;
    }
    return n;
  }

  /** 사람이 팀 PM 에게 직접 지시. 돌고 있으면 다음 도구 호출 때 끼워 넣는다. */
  message(teamId: string, text: string, actor: 'user' | 'po' = 'user', as?: 'answer' | 'instruction', o: { when?: 'now' | 'start'; silent?: boolean } = {}): 'delivered' | 'queued' {
    const { store } = this.deps;
    let team = store.getTeam(teamId);
    if (!team) throw new Error(st('팀이 없습니다'));
    if (['done', 'failed', 'archived'].includes(team.state)) throw new ConflictError(st('끝난 팀에는 지시할 수 없습니다. 다시 시작하거나 새 업무로 맡기세요.'));
    const who = actor === 'user' ? '사용자' : '총괄';
    const fromLabel = actor === 'user' ? '사용자' : 'PO'; // 기록값은 예전 그대로('PO') — 화면이 「총괄」로 보여 준다
    const l = this.L(teamId);
    // 사람에게 온 질문(예산 포함)이 걸려 있으면 사람의 말은 그 질문의 답이다(답으로 한 번만 남긴다)
    if (!l.loop && team.question && actor === 'user' && ['waiting_human', 'idle', 'down', 'paused'].includes(team.state)) return this.answer(teamId, text, '사용자', o);
    if (!o.silent) {
      const mid = store.addMessage({ team_id: teamId, from_label: fromLabel, to_label: 'PM', kind: 'instruction', body: text });
      // 사용자가 팀에 직접 시킨 일도 할 일로 남긴다(총괄이 보낸 것은 총괄 도구가 남긴다)
      if (actor === 'user') todosOf(store).fromTeamChannel(teamId, mid, text);
    }
    // 운영 시간 밖: 받아 두었다가 시작 때 처리하거나, 사용자가 골랐으면 이 팀만 지금 켠다
    if (!this.isRunning(teamId) && this.isClosed(teamId)) {
      if (o.when !== 'now' || actor !== 'user') { this.defer(teamId, { k: 'message', text, actor, as }); return 'queued'; }
      this.hours!.grant(teamId);
      if (team.state === 'paused' && team.pause_kind !== 'deps') { this.resumeNow(teamId, 'user', st('사용자가 이 팀만 지금 켬')); team = store.getTeam(teamId)!; }
    }
    // 로그인을 기다리는 팀: 받아 두었다가 다시 로그인되면 처리한다
    if (team.state === 'paused' && PARKED.includes(team.pause_kind ?? '')) { this.defer(teamId, { k: 'message', text, actor, as }); return 'queued'; }
    text = forAgent(this.deps.cfg, text);
    // 뒤에서 도는 작업을 기다리는 중이면 끝날 때까지 두지 않고 바로 전한다
    if (l.loop) { l.pending.push(`${who} 직접 지시: ${text}`); l.handle?.flush?.(); return 'delivered'; }
    if (team.lifetime === 'standing') { this.wake(teamId, `${who} 지시: ${text}`); return team.state === 'paused' ? 'queued' : 'delivered'; }
    // 완료 보고 뒤 「업무팀 작업종료」를 기다리던 업무 팀에 총괄이 지시하면 그 지시로 바로 이어서 일한다
    // (예전엔 대기열에만 넣고 아무도 깨우지 않아 지시가 멈춰 있었다). 사람에게 온 질문(예산·승인·권한·ask_human)은 총괄이 대신 답하지 않는다
    const qKind = parseJson<{ kind?: string } | null>(team.question, null)?.kind;
    // PM 질문(ask_human)을 기다리는 업무 팀에 총괄이 말하면 그 질문의 답으로 처리한다(질문 카드는 답변됨, 팀은 바로 이어서 일함)
    if (actor === 'po' && team.state === 'waiting_human' && team.question && (!qKind || qKind === 'ask')) {
      // 총괄이 「새 지시」라고 밝히면 질문은 그대로 두고 지시로 이어서 일하게 한다(예전엔 무조건 질문의 답으로 처리 — 별도 수정 지시가 「진행 승인」으로 처리된 사례)
      if (as === 'instruction') {
        const q = parseJson<{ text?: string } | null>(team.question, null)?.text ?? '';
        store.addChecklistItem(teamId, st('(총괄 지시) {text}', { text: truncate(text, 200) }));
        store.updateTeam(teamId, { state: 'running', nudges: 0, paused_reason: null, pause_kind: null });
        store.addDecision(teamId, 'agent', 'resume', st('총괄 새 지시로 진행(질문은 그대로 남김)'));
        this.kick(teamId, `총괄 직접 지시(새 지시 — 네가 올린 질문 「${truncate(q, 200)}」의 답이 아니다. 질문은 그대로 남아 있고 답은 따로 온다. 답을 짐작해 진행하지 마라): ${text}`);
        return 'delivered';
      }
      this.answer(teamId, text, '총괄');
      return 'delivered';
    }
    const closeWait = team.state === 'waiting_human' && qKind === 'close';
    if (closeWait) {
      store.addChecklistItem(teamId, actor === 'user' ? st('(사용자 지시) {text}', { text: truncate(text, 200) }) : st('(총괄 지시) {text}', { text: truncate(text, 200) }));
      store.updateTeam(teamId, { question: null, state: 'running', nudges: 0, paused_reason: null, pause_kind: null });
      store.addDecision(teamId, actor === 'user' ? 'user' : 'agent', 'resume', st('{who} 지시로 이어서 진행', { who: st(who) }));
      this.kick(teamId, `${who} 직접 지시: ${text}`);
      return 'delivered';
    }
    // 다른 팀을 기다리며 쉬던 팀에 온 지시는 바로 처리한다(기다림은 그대로 — 턴이 끝나면 다시 기다린다)
    if (team.state === 'paused' && team.pause_kind === 'deps' && store.agentByRole(teamId, 'pm')?.session_id) {
      store.addChecklistItem(teamId, actor === 'user' ? st('(사용자 지시) {text}', { text: truncate(text, 200) }) : st('(총괄 지시) {text}', { text: truncate(text, 200) }));
      store.updateTeam(teamId, { state: 'running', nudges: 0, paused_reason: null, pause_kind: null });
      this.kick(teamId, `${who} 직접 지시: ${text}\n(${this.waits?.label(teamId) ?? ''} — 이 기다림은 그대로다. 지시한 일을 마치면 report 없이 턴을 끝내라.)`);
      return 'delivered';
    }
    l.pending.push(`${who} 직접 지시: ${text}`);
    store.addChecklistItem(teamId, actor === 'user' ? st('(사용자 지시) {text}', { text: truncate(text, 200) }) : st('(총괄 지시) {text}', { text: truncate(text, 200) }));
    return 'queued';
  }

  /** 직속 팀 깨우기(사용자 지시·점검 이상). */
  wake(teamId: string, prompt: string): void {
    const { store } = this.deps;
    const team = store.getTeam(teamId);
    if (!team || team.lifetime !== 'standing' || team.state === 'archived') return;
    const l = this.L(teamId);
    if ((team.state === 'paused' && PARKED.includes(team.pause_kind ?? '')) || (!this.isRunning(teamId) && this.isClosed(teamId))) {
      this.defer(teamId, { k: 'wake', text: prompt });
      if (team.state === 'running' || team.state === 'reviving') store.updateTeam(teamId, { state: 'idle' });
      return;
    }
    if (this.isRunning(teamId) || team.state === 'paused') { l.pending.push(prompt); l.handle?.flush?.(); return; }
    this.applyReserved(teamId);
    if (team.state === 'down') l.errors = 0;
    store.updateTeam(teamId, { state: 'running', started_at: team.started_at ?? nowIso(), question: null });
    l.starting = true;
    void this.ensureWorkspace(teamId).then(() => {
      l.starting = false;
      const t = store.getTeam(teamId);
      if (!t || t.state !== 'running') { if (t?.state === 'paused') { if (t.pause_kind === 'hours') this.defer(teamId, { k: 'wake', text: prompt }); else l.pending.push(prompt); } return; }
      this.kick(teamId, prompt);
    }).catch((e) => {
      l.starting = false;
      store.updateTeam(teamId, { state: 'down', error: String(e) });
      this.lead(team.org_id, { title: st('직속 팀 시작 실패'), body: `${team.name}: ${e}`, level: 'crit', url: `/#team-${team.id}` });
    });
  }

  /** 직속 팀 되살리기: 세션 이어가기 실패가 반복되면 새 세션. */
  private async revive(teamId: string, err: string): Promise<boolean> {
    const { store, notifier } = this.deps;
    const team = store.getTeam(teamId)!;
    const l = this.L(teamId);
    store.updateTeam(teamId, { state: 'down', error: truncate(err, 500) });
    leadNotify(store, notifier, team.org_id, { title: st('직속 팀 장애'), body: st('{name}: {err} · 되살리는 중', { name: team.name, err: truncate(err, 200) }), level: 'crit', url: `/#team-${teamId}` });
    store.addPoEvent('standing_down', teamId, { error: err });
    store.updateTeam(teamId, { state: 'reviving' });
    if (l.errors > 3) {
      store.updateTeam(teamId, { state: 'down' });
      leadNotify(store, notifier, team.org_id, { title: st('직속 팀 복구 실패'), body: st('{name}: 3번 연속 실패. 확인이 필요합니다.', { name: team.name }), level: 'crit', url: `/#team-${teamId}` });
      return false;
    }
    if (l.errors >= 2) {
      const pm = store.agentByRole(teamId, 'pm')!;
      store.updateAgent(pm.id, { session_id: null });
      store.addDecision(teamId, 'engine', 'revive', st('이어가기 실패 반복 → 새 세션(지시서 + 최근 요약)'));
    } else store.addDecision(teamId, 'engine', 'revive', st('세션 이어가기로 재시도'));
    store.updateTeam(teamId, { state: 'running', revived_count: team.revived_count + 1, last_heartbeat_at: nowIso() });
    leadNotify(store, notifier, team.org_id, { title: st('직속 팀 복구'), body: st('{name} 다시 가동', { name: team.name }), level: 'good', url: `/#team-${teamId}` });
    return true;
  }

  setPriority(teamId: string, p: Priority, actor: 'user' | 'agent' = 'user'): void {
    const { store } = this.deps;
    const t = store.updateTeam(teamId, { priority: p });
    if (t?.task_id) store.updateTask(t.task_id, { priority: p });
    store.addDecision(teamId, actor, 'priority', st('우선순위 {p}', { p }));
  }
  pin(teamId: string, on: boolean, actor: 'user' | 'agent' = 'user'): void {
    this.deps.store.updateTeam(teamId, { pinned: on ? 1 : 0 });
    this.deps.store.addDecision(teamId, actor, 'pin', on ? st('멈추지 않음') : st('멈추지 않음 해제'));
  }

  /** 직속 팀 종료: 사용자가 직접 또는 총괄에게 시켰을 때만 호출된다. */
  async endStanding(teamId: string, actor: 'user' | 'agent', reason: string): Promise<void> {
    const t = this.deps.store.getTeam(teamId);
    if (!t || t.lifetime !== 'standing') throw new ConflictError(st('직속 팀이 아닙니다'));
    if (t.state === 'archived') return;
    await this.cancel(teamId);
    this.deps.store.addDecision(teamId, actor, 'end', st('직속 팀 종료: {reason}', { reason: truncate(reason, 200) }));
  }

  /** 진행 중인 턴만 멈추고 쌓인 지시를 버린다(팀은 유지). 돌고 있지 않으면 false. */
  async cancelTurn(teamId: string): Promise<boolean> {
    const l = this.live.get(teamId);
    if (!l?.loop) return false;
    l.cancelled = true;
    l.pending = [];
    this.deps.slots.cancelTeam(teamId);
    if (l.hardPaused) await this.continueTree(teamId, st('취소를 위해 강한 멈춤 해제'));
    this.deps.store.addDecision(teamId, 'user', 'cancel_turn', st('진행 중인 지시 취소'));
    await Promise.all([l.handle?.interrupt(), ...[...l.subHandles].map((h) => h.interrupt())]);
    return true;
  }

  async cancel(teamId: string): Promise<void> {
    const { store } = this.deps;
    const l = this.live.get(teamId);
    this.deps.slots.cancelTeam(teamId);
    if (l?.hardPaused) await this.continueTree(teamId, st('중단을 위해 강한 멈춤 해제'));
    if (l?.loop) { l.pausePending = true; await Promise.all([l.handle?.interrupt(), ...[...l.subHandles].map((h) => h.interrupt())]); await l.loop; }
    const t = store.getTeam(teamId);
    if (!t) return;
    await this.closeLives(teamId);
    this.dropDeferred(teamId);
    this.clearMemberKv(teamId);
    if (t.lifetime === 'standing') { store.updateTeam(teamId, { state: 'archived', finished_at: nowIso() }); this.settled(teamId); return; }
    store.updateTeam(teamId, { state: 'failed', finished_at: nowIso(), error: st('사용자가 중단'), paused_reason: null, question: null });
    if (t.task_id) store.updateTask(t.task_id, { status: 'failed', finished_at: nowIso() });
    store.addDecision(teamId, 'user', 'cancel', st('사용자가 중단'));
    this.settled(teamId);
  }

  /** 「업무팀 작업종료」: 완료 보고 뒤 종료 확인을 기다리던 업무 팀을 끝난 팀으로(worktree·브랜치는 남겨 복귀할 수 있다) */
  finalizeTask(teamId: string, by = '사용자'): void {
    const { store } = this.deps;
    const t = store.getTeam(teamId);
    if (!t) throw new ConflictError(st('팀이 없습니다'));
    if (t.lifetime !== 'task') throw new ConflictError(st('직속 팀은 작업종료가 없습니다'));
    if (['done', 'failed', 'archived'].includes(t.state)) return;
    if (this.isRunning(teamId)) throw new ConflictError(st('일하는 중인 팀은 종료할 수 없습니다. 끝난 뒤 다시 누르세요.'));
    if (parseJson<{ kind?: string } | null>(t.question, null)?.kind !== 'close') throw new ConflictError(st('완료를 보고한 업무 팀만 작업종료할 수 있습니다. 다른 팀은 「팀 정리」를 쓰세요.'));
    void this.closeLives(teamId);
    this.revokeGrants(teamId);
    this.dropDeferred(teamId);
    this.clearMemberKv(teamId);
    store.updateTeam(teamId, { state: 'done', stage: 4, finished_at: nowIso(), question: null, paused_reason: null, pause_kind: null });
    if (t.task_id) store.updateTask(t.task_id, { status: 'done', finished_at: nowIso() });
    store.db.prepare("UPDATE agents SET state = 'idle', current_step = '' WHERE team_id = ?").run(teamId);
    store.addMessage({ team_id: teamId, from_label: 'PO 엔진', kind: 'engine', body: st('업무팀 작업종료({by}) · 끝난 팀에서 「업무팀으로 복귀」로 다시 열 수 있습니다', { by }) });
    store.addDecision(teamId, by === st('총괄') ? 'agent' : 'user', 'finish', st('업무팀 작업종료({by})', { by }));
    store.addChat({ role: 'event', body: st('「{name}」 업무팀 작업종료({by})', { name: t.name, by }), team_id: teamId, tone: 'info' });
  }

  /**
   * 끝난 팀 → 다시 업무 팀으로. worktree 를 정리했으면 남겨 둔 브랜치로 다시 만들고, 정리 때 보관한 패치(커밋 안 한 변경)를 되살려 본다.
   * 팀은 사람 지시를 기다리는 상태로 돌아온다(지시하면 같은 PM 대화로 이어서 일함).
   */
  async reopenTask(teamId: string, by = '사용자'): Promise<{ patch: 'none' | 'applied' | 'failed' }> {
    const { store } = this.deps;
    const t = store.getTeam(teamId);
    if (!t) throw new ConflictError(st('팀이 없습니다'));
    if (t.lifetime !== 'task') throw new ConflictError(st('직속 팀은 복귀할 수 없습니다'));
    if (!['done', 'failed', 'archived'].includes(t.state)) throw new ConflictError(st('끝난 팀만 업무팀으로 복귀할 수 있습니다'));
    if (t.worktree_path && !existsSync(t.worktree_path)) {
      // 폴더만 지워지고 git 에는 worktree 로 남아 있으면 같은 브랜치로 다시 만들 수 없다 → 먼저 정리
      const p = store.getProject(t.project_id);
      if (p) await pruneWorktrees(p.path).catch(() => {});
      store.updateTeam(teamId, { worktree_path: null });
    }
    let patch: 'none' | 'applied' | 'failed' = 'none';
    if (!store.getTeam(teamId)!.worktree_path) {
      await this.ensureWorkspace(teamId);
      const p = store.teamPatch(teamId);
      const wt = store.getTeam(teamId)!.worktree_path;
      if (p && wt && existsSync(p)) {
        const { execFile } = await import('node:child_process');
        patch = await new Promise((done) => execFile('git', ['-C', wt, 'apply', '--3way', '--whitespace=nowarn', p], (err) => done(err ? 'failed' : 'applied')));
      }
    }
    store.db.prepare("UPDATE agents SET state = 'idle', current_step = '' WHERE team_id = ?").run(teamId);
    this.dropDeferred(teamId);
    const q = { text: st('끝난 팀에서 업무팀으로 복귀했습니다. 이어서 할 일을 적어 주세요.'), options: [], asked_at: nowIso() };
    store.updateTeam(teamId, { state: 'waiting_human', finished_at: null, error: null, nudges: 0, question: JSON.stringify(q), paused_reason: null, pause_kind: null });
    if (t.task_id) store.updateTask(t.task_id, { status: 'open', finished_at: null });
    const note = patch === 'applied' ? st(' · 정리 때 보관한 변경을 되살림') : patch === 'failed' ? st(' · 보관한 변경은 자동으로 못 되살림(끝난 팀 › 정리 기록에서 변경 보기)') : '';
    store.addMessage({ team_id: teamId, from_label: 'PO 엔진', kind: 'engine', body: st('업무팀으로 복귀({by}){note}', { by, note }) });
    store.addDecision(teamId, by === st('총괄') || by === '총괄' ? 'agent' : 'user', 'reopen', st('업무팀으로 복귀({by})', { by }));
    return { patch };
  }

  /** 「팀 정리」로 끝난 팀에 보낼 수 있는 업무 팀 상태(일하는 중이 아닌 것) */
  static readonly CLOSABLE = ['done', 'failed', 'paused', 'queued', 'waiting_human'];

  /**
   * 업무 팀을 「끝난 팀」으로 보낸다(보관). 실패·멈춤·대기·사람 확인 팀에 쓴다.
   * 남은 턴·자리를 정리하고, worktree 가 있으면 변경을 패치로 남긴 뒤 지운다(브랜치는 남김). 직속 팀·일하는 팀은 거부.
   */
  async closeTask(teamId: string, by = '사용자', reason = ''): Promise<void> {
    const { store } = this.deps;
    const t = store.getTeam(teamId);
    if (!t) throw new ConflictError(st('팀이 없습니다'));
    if (t.lifetime !== 'task') throw new ConflictError(st('직속 팀은 끝난 팀으로 보낼 수 없습니다. 직속 팀 종료를 쓰세요.'));
    if (!Orchestrator.CLOSABLE.includes(t.state)) throw new ConflictError(t.state === 'running' ? st('일하는 중인 팀은 끝난 팀으로 보낼 수 없습니다. 먼저 멈추거나 중단하세요.') : st('이미 끝난 팀입니다'));
    // 남은 루프·자리 정리(멈춘 팀도 강한 멈춤이면 풀어 준 뒤 끊는다)
    const l = this.live.get(teamId);
    this.deps.slots.cancelTeam(teamId);
    if (l?.hardPaused) await this.continueTree(teamId, st('정리를 위해 강한 멈춤 해제'));
    if (l?.loop) { l.pausePending = true; l.pending = []; await Promise.all([l.handle?.interrupt(), ...[...l.subHandles].map((h) => h.interrupt())]); await l.loop; }
    await this.closeLives(teamId);
    this.revokeGrants(teamId);
    this.dropDeferred(teamId);
    this.clearMemberKv(teamId);
    const why = reason.trim() || st('끝난 팀으로 보냄');
    store.updateTeam(teamId, { finished_at: t.finished_at ?? nowIso(), question: null, paused_reason: null, pause_kind: null });
    if (t.task_id) store.updateTask(t.task_id, { status: t.state === 'failed' ? 'failed' : 'done', finished_at: store.getTask(t.task_id)?.finished_at ?? nowIso() });
    store.db.prepare("UPDATE agents SET state = 'stop', current_step = ? WHERE team_id = ?").run(st('끝난 팀'), teamId);
    store.addMessage({ team_id: teamId, from_label: 'PO 엔진', kind: 'engine', body: st('끝난 팀으로 보냄({by}) · {why}', { by, why }) });
    // worktree 가 남아 있으면 기존 정리 흐름(패치 보관 → 삭제)으로 함께 정리하고 archived 로
    if (store.getTeam(teamId)?.worktree_path) await this.archive(teamId, by);
    else store.updateTeam(teamId, { state: 'archived' });
    this.settled(teamId);
    store.addDecision(teamId, by === '총괄' ? 'agent' : 'user', 'close', st('끝난 팀으로 보냄 · {why}', { why }));
  }

  /** worktree 정리(브랜치는 남긴다) 후 보관. */
  async archive(teamId: string, by = '사용자', o: { discarded?: boolean } = {}): Promise<void> {
    const { store, cfg } = this.deps;
    const t = store.getTeam(teamId);
    if (!t) return;
    if (this.isRunning(teamId)) throw new Error(st('돌고 있는 팀은 정리할 수 없습니다. 먼저 중단하세요.'));
    await this.closeLives(teamId);
    const p = store.getProject(t.project_id);
    let patch: { path: string; files: number } | null = null;
    // 폴더가 없거나 git 이 더는 worktree 로 모르면(다른 정리로 이미 지워짐) 「이미 정리됨」으로 보고 보관을 계속한다
    let already = !!t.worktree_path && (!p || !existsSync(t.worktree_path));
    if (p && t.worktree_path && !already) {
      // 지우기 전에 변경을 패치로 남긴다(지운 뒤에도 팀 상세·총괄이 볼 수 있게)
      patch = await saveWorktreePatch(cfg, t.worktree_path, t.base_sha, t.id).catch((e) => { log.warn(`패치 저장 실패 ${teamId}`, e); return null; });
      try { await removeWorktree(p.path, t.worktree_path); }
      catch (e) {
        if (!isGoneWorktreeError(e)) throw e;
        log.warn(`worktree 가 이미 정리됨 ${teamId}: ${t.worktree_path}`);
        already = true; patch = null;
      }
    }
    if (already && t.worktree_path) {
      if (p) await pruneWorktrees(p.path).catch(() => undefined);
      store.addCleanupLog({ project_id: t.project_id, team_id: teamId, kind: 'worktree', target: t.worktree_path, branch: t.branch, by, note: st('폴더가 이미 정리됨(기록만 정리)') });
    } else if (p && t.worktree_path) {
      store.addCleanupLog({ project_id: t.project_id, team_id: teamId, kind: 'worktree', target: t.worktree_path, branch: t.branch, by, discarded: !!o.discarded, patch_path: patch?.path ?? null, patch_files: patch?.files ?? 0, note: patch ? st('변경 {n}개 파일을 패치로 보관', { n: patch.files }) : st('변경 없음') });
    }
    store.updateTeam(teamId, { state: 'archived', worktree_path: null });
    store.addDecision(teamId, 'user', 'archive', st('worktree 정리({by}) · 브랜치 {branch} 는 남김', { by, branch: t.branch ?? '-' }) + (patch ? st(' · 변경 {n}개 파일 패치 보관', { n: patch.files }) : ''));
  }

  /** 서버 시작 시: 돌던 팀은 이어가기 대기열로, 직속 팀은 이어서 깨운다. */
  recover(): void {
    const { store } = this.deps;
    for (const t of store.listTeams("state IN ('running','reviving','down')")) {
      if (t.lifetime === 'standing') { store.updateTeam(t.id, { state: 'idle' }); this.wake(t.id, '서버가 다시 시작되었다. 끊기기 전 하던 일이 있으면 이어서 진행하고, 없으면 짧게 대기 상태라고 답해라.'); }
      else store.updateTeam(t.id, { state: 'queued' });
      store.addDecision(t.id, 'engine', 'recover', st('서버 재시작 후 이어가기'));
    }
    for (const t of store.listTeams("state != 'archived'")) this.applyReserved(t.id);
    this.releaseRestart();
    for (const t of store.listTeams("state = 'paused' AND pause_kind = 'engine-hard'")) store.updateTeam(t.id, { pause_kind: 'engine-soft' });
    store.db.prepare("UPDATE agents SET state = 'idle', current_step = ? WHERE state = 'busy'").run(st('대기'));
    store.db.prepare("UPDATE runs SET status = 'error', ended_at = ? WHERE status = 'running'").run(nowIso());
  }
}

export function normalizeRoles(roles: TemplateRole[]): TemplateRole[] {
  const out = roles.map((r) => ({ ...r, mode: r.key === 'pm' ? 'session' as const : r.mode, tools: r.key === 'pm' ? 'pm' as const : r.tools }));
  if (!out.some((r) => r.key === 'pm')) out.unshift({ key: 'pm', name: 'PM', model: 'opus', mode: 'session', tools: 'pm' });
  const seen = new Set<string>();
  return out.filter((r) => (seen.has(r.key) ? false : (seen.add(r.key), true)));
}

/** 큰 맥락(30만 토큰 이상) 세션을 60분 넘게 쉬었나 — 그러면 이어 쓰지 말고 요약으로 새로(캐시 유효 시간 밖) */
export function coldBigSession(a: { session_id: string | null; context_tokens: number; updated_at: string }, now: number, o: { tokens?: number; idleMin?: number } = {}): { idleMin: number } | null {
  if (!a.session_id || a.context_tokens < (o.tokens ?? 300_000)) return null;
  const idleMin = Math.round((now - Date.parse(a.updated_at)) / 60_000);
  return idleMin >= (o.idleMin ?? 60) ? { idleMin } : null;
}
