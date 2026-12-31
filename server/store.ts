import { systemLang } from './i18n.ts';
import { agentPhase } from './agents/phase.ts';
import { bgTasks } from './agents/background.ts';
import { leadOwned } from './notify/route.ts';
import { jobSpent, progressView } from './progress.ts';
import { riskAreas, seedRoles } from './teams/roles.ts';
import type { DB } from './db/index.ts';
import { offload } from './db/offload.ts';
import { bus, type AgentEventRow, type ChatRow } from './bus.ts';
import { newId, nowIso, parseJson } from './util.ts';
import { costStep } from './costRecalc.ts';
import {
  DEFAULT_SETTINGS,
  type AgentDetail, type AgentState, type KnowledgeCounts, type KnowledgeView, type AgentView, type ChatView, type Model, type Priority, type Project,
  type MemberPick, type ProposalView, type RunMode, type Settings, type TeamDetail, type OrgView, type ImageGenRecord, type TeamState, type TeamTemplate, type TeamView, type TemplateRole,
  type CleanupLogView, type FinishedTeamView, type TurnActivity, type TeamWaitView,
} from '../shared/types.ts';

/* ---------- 행 타입 ---------- */
export interface TeamRow {
  org_id: string | null;
  id: string; task_id: string | null; project_id: string | null; name: string; managed_by: 'po' | 'user'; lifetime: 'task' | 'standing';
  standing_brief: string; check_command: string | null; check_interval_sec: number | null; last_check_at: string | null; last_check_ok: number | null;
  readable_team_ids: string; worktree_path: string | null; branch: string | null; base_sha: string | null; state: TeamState; stage: number;
  paused_reason: string | null; pause_kind: string | null; pinned: number; priority: Priority; question: string | null; nudges: number;
  cost_usd: number; budget_usd: number | null; error: string | null; last_activity_at: string | null; last_heartbeat_at: string | null;
  revived_count: number; created_at: string; updated_at: string; started_at: string | null; finished_at: string | null;
  env_mode: 'isolated' | 'mine';
}
export interface AgentRow {
  id: string; team_id: string | null; role_key: string; role_name: string; model: Model; run_mode: RunMode; parent_agent_id: string | null;
  session_id: string | null; state: AgentState; current_step: string; system_prompt: string; allowed_tools: string; cost_usd: number;
  tokens_in: number; tokens_out: number; context_tokens: number; created_at: string; updated_at: string;
}
export interface TaskRow {
  id: string; project_id: string | null; title: string; instruction: string; brief: string; priority: Priority; status: string;
  template_id: string | null; budget_usd: number | null; created_at: string; updated_at: string; finished_at: string | null;
}
interface ProjectRow { org_id: string | null; id: string; name: string; path: string; base_ref: string; deps_strategy: string; heavy_patterns: string; blocked_patterns: string; memory_paths: string; default_template_id: string | null; git_mode: string | null; protected_branches: string | null }
interface ProposalRow { split?: string | null; org_id: string | null; id: string; project_id: string | null; title: string; instruction: string; brief: string; template_id: string | null; roles: string; priority: Priority; budget_usd: number | null; note: string; status: 'pending' | 'approved' | 'rejected'; task_id: string | null; created_at: string; decided_at: string | null; size?: string | null; reason?: string | null; work_type?: string | null; expand_team_id?: string | null; after_teams?: string | null }

/** 조직 기능 전부터 있던 모든 것이 들어가는 조직(이관 뒤엔 조직 A). 지우거나 보관할 수 없다 */
/**
 * 「이번 일을 시킨 쪽」 = PM 에게 온 마지막 **지시**(instruction)의 보낸 이.
 * 질문에 대한 답(승인·임시 권한·예산·사람 확인 — kind reply/approval)은 지시가 아니라 시킨 쪽을 바꾸지 않는다.
 * (예전엔 reply 도 세어, 총괄이 맡긴 일에 사용자가 「승인」만 눌러도 완료 보고가 사용자에게 가고 총괄 사건이 안 생겼다)
 */
export const ASKER_SQL = "SELECT from_label FROM messages WHERE team_id = ? AND to_label = 'PM' AND kind = 'instruction' ORDER BY id DESC LIMIT 1";

export const DEFAULT_ORG = 'o-default';
/** team_id 로 조직이 따라가는 기록 표 */
export const TEAM_ORG_TABLES = ['agents', 'messages', 'work_summaries', 'file_changes', 'fts_map', 'po_events', 'po_decisions', 'po_chat', 'cleanup_log', 'image_gen_log', 'todos'] as const;
interface OrgRow { id: string; name: string; color: string; icon: string | null; weight: number; urgent_first: number; guarantee: number; po_brief: string; po_model: string | null; po_account: string | null; user_mcp?: number; po_permits?: number; auto_approve: number | null; default_budget_usd: number | null; sort: number; archived: number }
function toOrg(r: OrgRow): OrgView {
  return { id: r.id, name: r.name, color: r.color, icon: r.icon, weight: r.weight, urgent_first: !!r.urgent_first, guarantee: !!r.guarantee, po_brief: r.po_brief, po_model: (r.po_model as Model | null) ?? null, po_account: r.po_account, user_mcp: !!r.user_mcp, po_permits: !!r.po_permits, auto_approve: r.auto_approve === null ? null : !!r.auto_approve, default_budget_usd: r.default_budget_usd, sort: r.sort, archived: !!r.archived };
}

export const DEFAULT_HEAVY = [
  '\\bjest\\b', '\\bvitest\\b', '\\btsc\\b', 'next build', 'nest build', 'docusaurus build', 'node --test', 'playwright test',
  '\\b(npm|pnpm|yarn|bun)\\s+(run\\s+)?(build|test|typecheck|lint|e2e)\\b', '\\bnpm\\s+t\\b', '\\bnpx\\s+(jest|vitest|tsc|playwright)\\b',
];
export const DEFAULT_BLOCKED = [
  // git 전역 옵션(-C dir, -c k=v, --git-dir=…, --no-pager)을 건너뛴 뒤의 하위 명령까지 본다
  '\\bgit\\b(\\s+(-C|-c)\\s+\\S+|\\s+--?[\\w-]+(=\\S+)?)*\\s+(commit|push|rebase|merge|cherry-pick|tag|stash|switch|update-ref|am|revert|pull|fetch|gc|prune|filter-branch|replace|notes)\\b',
  '\\bgit\\b(\\s+(-C|-c)\\s+\\S+|\\s+--?[\\w-]+(=\\S+)?)*\\s+reset\\s+(--hard|--keep|--merge)',
  '\\bgit\\b(\\s+(-C|-c)\\s+\\S+|\\s+--?[\\w-]+(=\\S+)?)*\\s+(checkout|restore)\\s+(-f|--force|-b|-B|--orphan|--source)',
  '\\bgit\\b(\\s+(-C|-c)\\s+\\S+|\\s+--?[\\w-]+(=\\S+)?)*\\s+branch\\s+(-f|-d|-D|-m|-M|--force|--delete|--move)',
  '\\bgit\\b(\\s+(-C|-c)\\s+\\S+|\\s+--?[\\w-]+(=\\S+)?)*\\s+clean\\b',
  '\\bgit\\b(\\s+(-C|-c)\\s+\\S+|\\s+--?[\\w-]+(=\\S+)?)*\\s+worktree\\s+(add|remove|prune|move)\\b',
  '\\bgh\\s+(pr|release|repo)\\s+(create|merge|delete|edit)',
  'db:prod', 'prod:sync', '--profile\\s+\\S*prod', '\\bterraform\\s+(apply|destroy)',
  '\\brm\\s+-rf?\\s+(/|~|\\$HOME)(\\s|$)', '\\bsudo\\b', 'npm\\s+publish',
];

/** GitHub 릴리스 만들기·파일 올리기·고치기 — 푸시 허용 프로젝트에서 사람 승인 뒤 1회 실행 */
export const GH_RELEASE_APPROVAL = '\\bgh\\s+release\\s+(create|upload|edit)\\b';
const GIT_PRE = '\\bgit\\b(\\s+(-C|-c)\\s+\\S+|\\s+--?[\\w-]+(=\\S+)?)*\\s+';
/** 기본 막을 명령 중 git·gh 관련(커밋·푸시 허용 프로젝트에서는 아래 GIT_PUSH_BLOCKED 로 바꾼다) */
export const isGitDefault = (p: string) => p.startsWith('\\bgit\\b') || p.startsWith('\\bgh\\s');
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** 커밋·푸시 허용 프로젝트에서도 막는 것: 보호 브랜치 푸시, 강제·삭제 푸시, PR 병합·닫기, 저장소·릴리스 조작, 공유 ref·worktree 조작 */
export function gitPushBlocked(protectedBranches: string[]): string[] {
  const prot = protectedBranches.filter(Boolean).map(esc).join('|') || 'prod|main|master';
  return [
    `${GIT_PRE}push\\b[^|;&]*(\\s(-f|-d)\\b|--force|--delete|--mirror|--prune|\\s\\+\\S)`,
    `${GIT_PRE}push\\b[^|;&]*[\\s:](refs/heads/)?(${prot})(\\s|$|[;&|])`,
    `${GIT_PRE}(update-ref|filter-branch|replace|notes)\\b`,
    `${GIT_PRE}worktree\\s+(add|remove|prune|move)\\b`,
    `${GIT_PRE}clean\\b`,
    '\\bgh\\s+(pr\\s+(merge|close)|repo\\s+(create|delete|edit|rename|archive)|release\\s+delete\\b|api\\b[^|;&]*-X\\s*(DELETE|PUT|PATCH))',
    // 릴리스 만들기·올리기·고치기는 막지 않고 사람 승인 1회 뒤 실행(isApprovable). 지우기는 위에서 하드 차단
    GH_RELEASE_APPROVAL,
  ];
}
/** 「내 환경」 팀에서는 막지 않고 사람 승인 뒤 실행하는 명령(운영 DB·배포·인프라) */
/** 운영 DB·배포·클라우드 프로필·인프라·패키지 배포 계열의 막을 명령이면 승인 대상(패턴 글자가 아니라 종류로 판정 → 프로젝트마다 바꾼 패턴도 그대로) */
export const isApprovable = (p: string): boolean => p === GH_RELEASE_APPROVAL || /db:prod|prod:sync|--profile|terraform|npm\\s\+publish|npm\s+publish/.test(p);
export function splitApproval(blocked: string[]): { hard: string[]; approval: string[] } {
  return { hard: blocked.filter((p) => !isApprovable(p)), approval: blocked.filter((p) => isApprovable(p)) };
}

export interface FileRow { path: string; change_type: string; lines_added: number; lines_removed: number }
/** 팀 상세에 담는 바뀐 파일 수(수만 개면 화면을 열 때마다 십수 MB 를 보냈다) */
const FILES_SHOWN = 500;

/** 팀이 실제로 쓰는 막을 명령 */
export function effectiveBlocked(p: Project | null): string[] {
  if (!p) return [];
  if (p.git_mode !== 'push') return p.blocked_patterns;
  return [...p.blocked_patterns.filter((x) => !isGitDefault(x)), ...gitPushBlocked(p.protected_branches)];
}

export class Store {
  constructor(readonly db: DB) {}
  /** 작업 중 변경(커밋 안 한 변경 수) — 메모리에만(엔진이 1분마다 git status 로 채움) */
  private wip = new Map<string, { n: number; at: string }>();
  /** 바뀌었으면 true(화면 갱신) */
  setWip(teamId: string, n: number | null): boolean {
    const cur = this.wip.get(teamId);
    if (n == null) { if (!cur) return false; this.wip.delete(teamId); bus.changed('team'); return true; }
    this.wip.set(teamId, { n, at: nowIso() });
    if (cur?.n === n) return false;
    bus.changed('team');
    return true;
  }
  /** 이 목록에 없는 팀의 작업 중 변경을 지운다(끝난 팀) */
  keepWip(live: Set<string>): void { for (const id of [...this.wip.keys()]) if (!live.has(id)) this.setWip(id, null); }
  getWip(teamId: string): { n: number; at: string } | null { return this.wip.get(teamId) ?? null; }

  /* ---------- settings ---------- */
  getSettings(): Settings {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = 'app'").get() as { value: string } | undefined;
    const saved = parseJson<Partial<Settings>>(row?.value, {});
    return { ...DEFAULT_SETTINGS, lang: systemLang(), ...saved, engine: { ...DEFAULT_SETTINGS.engine, ...(saved.engine ?? {}) }, embedding: { ...DEFAULT_SETTINGS.embedding, ...(saved.embedding ?? {}) }, accountSwitch: { ...DEFAULT_SETTINGS.accountSwitch, ...(saved.accountSwitch ?? {}) } };
  }
  saveSettings(patch: Partial<Settings>): Settings {
    const cur = this.getSettings();
    const next: Settings = { ...cur, ...patch, engine: { ...cur.engine, ...(patch.engine ?? {}) }, embedding: { ...cur.embedding, ...(patch.embedding ?? {}) }, accountSwitch: { ...cur.accountSwitch, ...(patch.accountSwitch ?? {}) } };
    this.db.prepare("INSERT INTO settings (key, value) VALUES ('app', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(next));
    bus.changed('settings');
    return next;
  }
  /** 모든 팀(끝난·보관 포함) id → 보여 줄 이름(업무 팀은 업무 제목) */
  teamNames(): Record<string, string> {
    const rows = this.db.prepare('SELECT t.id, t.name, k.title FROM teams t LEFT JOIN tasks k ON k.id = t.task_id').all() as { id: string; name: string; title: string | null }[];
    return Object.fromEntries(rows.map((r) => [r.id, r.title?.trim() || r.name]));
  }
  getKv<T>(key: string, fallback: T): T {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
    return parseJson(row?.value, fallback);
  }
  setKv(key: string, value: unknown): void {
    this.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value));
  }

  /* ---------- projects ---------- */
  /** orgId 를 주면 그 조직 프로젝트만 */
  listProjects(orgId?: string | null): Project[] {
    const rows = orgId ? this.db.prepare('SELECT * FROM projects WHERE org_id = ? ORDER BY name').all(orgId) : this.db.prepare('SELECT * FROM projects ORDER BY name').all();
    return (rows as ProjectRow[]).map(toProject);
  }

  /* ---------- 조직 ---------- */
  listOrgs(all = false): OrgView[] {
    return (this.db.prepare(`SELECT * FROM orgs ${all ? '' : 'WHERE archived = 0'} ORDER BY sort, created_at`).all() as OrgRow[]).map(toOrg);
  }
  getOrg(id: string | null | undefined): OrgView | null {
    if (!id) return null;
    const r = this.db.prepare('SELECT * FROM orgs WHERE id = ?').get(id) as OrgRow | undefined;
    return r ? toOrg(r) : null;
  }
  insertOrg(o: { name: string; color?: string; icon?: string | null; id?: string }): OrgView {
    const id = o.id ?? newId('o');
    const sort = ((this.db.prepare('SELECT max(sort) m FROM orgs').get() as { m: number | null }).m ?? 0) + 1;
    this.db.prepare('INSERT INTO orgs (id, name, color, icon, sort, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, o.name, o.color ?? '#2f80ed', o.icon ?? null, sort, nowIso());
    bus.changed('org');
    return this.getOrg(id)!;
  }
  updateOrg(id: string, patch: Partial<Omit<OrgView, 'id'>>): OrgView | null {
    const cols: string[] = [];
    const vals: unknown[] = [];
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      cols.push(`${k} = ?`);
      vals.push(typeof v === 'boolean' ? (v ? 1 : 0) : v);
    }
    if (cols.length) this.db.prepare(`UPDATE orgs SET ${cols.join(', ')} WHERE id = ?`).run(...vals, id);
    bus.changed('org');
    return this.getOrg(id);
  }
  /** 팀·프로젝트가 속한 조직 */
  orgOfTeam(teamId: string | null | undefined): string {
    return (teamId && (this.db.prepare('SELECT org_id FROM teams WHERE id = ?').get(teamId) as { org_id: string | null } | undefined)?.org_id) || DEFAULT_ORG;
  }
  /** 팀(과 그 팀의 기록)을 다른 조직으로 옮긴다 */
  moveTeamToOrg(teamId: string, orgId: string): void {
    this.db.transaction(() => {
      for (const t of ['teams']) this.db.prepare(`UPDATE ${t} SET org_id = ? WHERE id = ?`).run(orgId, teamId);
      for (const t of TEAM_ORG_TABLES) this.db.prepare(`UPDATE ${t} SET org_id = ? WHERE team_id = ?`).run(orgId, teamId);
      this.db.prepare('UPDATE tasks SET org_id = ? WHERE id = (SELECT task_id FROM teams WHERE id = ?)').run(orgId, teamId);
    })();
    bus.changed('team');
  }
  /** 프로젝트와 그 프로젝트의 팀·기록을 다른 조직으로 */
  moveProjectToOrg(projectId: string, orgId: string): void {
    this.db.transaction(() => {
      this.db.prepare('UPDATE projects SET org_id = ? WHERE id = ?').run(orgId, projectId);
      for (const t of ['tasks', 'proposals', 'scripts']) this.db.prepare(`UPDATE ${t} SET org_id = ? WHERE project_id = ?`).run(orgId, projectId);
      for (const tm of this.db.prepare('SELECT id FROM teams WHERE project_id = ?').all(projectId) as { id: string }[]) this.moveTeamToOrg(tm.id, orgId);
    })();
    bus.changed('project');
  }
  getProject(id: string | null | undefined): Project | null {
    if (!id) return null;
    const r = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as ProjectRow | undefined;
    return r ? toProject(r) : null;
  }
  findProjectByName(name: string): Project | null {
    const r = this.db.prepare('SELECT * FROM projects WHERE lower(name) = lower(?) OR id = ?').get(name, name) as ProjectRow | undefined;
    return r ? toProject(r) : null;
  }
  insertProject(pin: Omit<Project, 'id' | 'git_mode' | 'protected_branches' | 'org_id'> & Partial<Pick<Project, 'git_mode' | 'protected_branches' | 'org_id'>>): Project {
    const p: Omit<Project, 'id'> = { git_mode: 'none', protected_branches: ['prod', 'main', 'master'], ...pin };
    const id = newId('p');
    const ts = nowIso();
    this.db.prepare(`INSERT INTO projects (id, name, path, base_ref, deps_strategy, heavy_patterns, blocked_patterns, memory_paths, default_template_id, git_mode, protected_branches, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, p.name, p.path, p.base_ref, p.deps_strategy, JSON.stringify(p.heavy_patterns), JSON.stringify(p.blocked_patterns), JSON.stringify(p.memory_paths), p.default_template_id, p.git_mode, JSON.stringify(p.protected_branches), ts, ts);
    if (p.org_id) this.db.prepare('UPDATE projects SET org_id = ? WHERE id = ?').run(p.org_id, id);
    bus.changed('project');
    return this.getProject(id)!;
  }
  updateProject(id: string, patch: Partial<Omit<Project, 'id' | 'path'>>): Project | null {
    const cur = this.getProject(id);
    if (!cur) return null;
    const n = { ...cur, ...patch };
    this.db.prepare(`UPDATE projects SET name=?, base_ref=?, deps_strategy=?, heavy_patterns=?, blocked_patterns=?, memory_paths=?, default_template_id=?, git_mode=?, protected_branches=?, updated_at=? WHERE id=?`)
      .run(n.name, n.base_ref, n.deps_strategy, JSON.stringify(n.heavy_patterns), JSON.stringify(n.blocked_patterns), JSON.stringify(n.memory_paths), n.default_template_id, n.git_mode, JSON.stringify(n.protected_branches), nowIso(), id);
    bus.changed('project');
    return n;
  }
  deleteProject(id: string): boolean {
    const used = this.db.prepare("SELECT count(*) c FROM teams WHERE project_id = ? AND state NOT IN ('done','failed','archived')").get(id) as { c: number };
    if (used.c > 0) return false;
    this.db.prepare('UPDATE teams SET project_id = NULL WHERE project_id = ?').run(id);
    this.db.prepare('UPDATE tasks SET project_id = NULL WHERE project_id = ?').run(id);
    this.db.prepare('DELETE FROM projects WHERE id = ?').run(id);
    bus.changed('project');
    return true;
  }

  /* ---------- templates ---------- */
  listTemplates(): TeamTemplate[] {
    return (this.db.prepare('SELECT * FROM team_templates ORDER BY builtin DESC, created_at').all() as { id: string; name: string; description: string; roles: string; builtin: number }[])
      .map((r) => ({ id: r.id, name: r.name, description: r.description, roles: parseJson<TemplateRole[]>(r.roles, []), builtin: !!r.builtin }));
  }
  getTemplate(id: string | null | undefined): TeamTemplate | null {
    if (!id) return null;
    return this.listTemplates().find((t) => t.id === id) ?? null;
  }
  upsertTemplate(t: Omit<TeamTemplate, 'builtin'> & { builtin?: boolean }): TeamTemplate {
    const ts = nowIso();
    this.db.prepare(`INSERT INTO team_templates (id, name, description, roles, builtin, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, description = excluded.description, roles = excluded.roles, updated_at = excluded.updated_at`)
      .run(t.id, t.name, t.description, JSON.stringify(t.roles), t.builtin ? 1 : 0, ts, ts);
    bus.changed('template');
    return { ...t, builtin: !!t.builtin };
  }
  deleteTemplate(id: string): void {
    this.db.prepare('DELETE FROM team_templates WHERE id = ? AND builtin = 0').run(id);
    bus.changed('template');
  }

  /* ---------- tasks ---------- */
  insertTask(t: { org_id?: string | null; project_id: string | null; title: string; instruction: string; brief: string; priority: Priority; template_id: string | null; budget_usd: number | null }): TaskRow {
    const id = newId('t');
    const ts = nowIso();
    this.db.prepare(`INSERT INTO tasks (id, project_id, title, instruction, brief, priority, status, template_id, budget_usd, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)`)
      .run(id, t.project_id, t.title, t.instruction, t.brief, t.priority, t.template_id, t.budget_usd, ts, ts);
    if (t.org_id && !t.project_id) this.db.prepare('UPDATE tasks SET org_id = ? WHERE id = ?').run(t.org_id, id);
    return this.getTask(id)!;
  }
  getTask(id: string | null | undefined): TaskRow | null {
    if (!id) return null;
    return (this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as TaskRow | undefined) ?? null;
  }
  updateTask(id: string, patch: Partial<Pick<TaskRow, 'status' | 'priority' | 'brief' | 'finished_at' | 'budget_usd'>>): void {
    const keys = Object.keys(patch) as (keyof typeof patch)[];
    if (!keys.length) return;
    this.db.prepare(`UPDATE tasks SET ${keys.map((k) => `${k} = @${k}`).join(', ')}, updated_at = @updated_at WHERE id = @id`).run({ ...patch, updated_at: nowIso(), id });
  }

  /* ---------- proposals ---------- */
  insertProposal(p: Omit<ProposalView, 'id' | 'status' | 'task_id' | 'project_name' | 'template_name' | 'org_id' | 'risk'> & { org_id?: string | null }): ProposalView {
    const id = newId('pr');
    this.db.prepare(`INSERT INTO proposals (id, project_id, title, instruction, brief, template_id, roles, priority, budget_usd, note, status, created_at, size, reason, work_type, expand_team_id, after_teams, split) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, p.project_id, p.title, p.instruction, p.brief, p.template_id, JSON.stringify(p.roles), p.priority, p.budget_usd, p.note, nowIso(), p.size ?? null, p.reason ?? null, p.work_type ?? null, p.expand_team_id ?? null, p.after?.length ? JSON.stringify(p.after) : null, p.split ? JSON.stringify(p.split) : null);
    if (p.org_id && !p.project_id) this.db.prepare('UPDATE proposals SET org_id = ? WHERE id = ?').run(p.org_id, id);
    bus.changed('proposal');
    return this.getProposal(id)!;
  }
  getProposal(id: string): ProposalView | null {
    const r = this.db.prepare('SELECT * FROM proposals WHERE id = ?').get(id) as ProposalRow | undefined;
    return r ? this.toProposalView(r) : null;
  }
  listProposals(status?: string): ProposalView[] {
    const rows = (status
      ? this.db.prepare('SELECT * FROM proposals WHERE status = ? ORDER BY created_at DESC LIMIT 50').all(status)
      : this.db.prepare('SELECT * FROM proposals ORDER BY created_at DESC LIMIT 50').all()) as ProposalRow[];
    return rows.map((r) => this.toProposalView(r));
  }
  updateProposal(id: string, patch: Partial<{ roles: TemplateRole[]; priority: Priority; project_id: string | null; budget_usd: number | null; brief: string; title: string; status: string; task_id: string; work_type: string | null }>): void {
    const cols: string[] = [];
    const vals: unknown[] = [];
    for (const [k, v] of Object.entries(patch)) { cols.push(`${k} = ?`); vals.push(k === 'roles' ? JSON.stringify(v) : v); }
    if (patch.status && patch.status !== 'pending') { cols.push('decided_at = ?'); vals.push(nowIso()); }
    if (!cols.length) return;
    this.db.prepare(`UPDATE proposals SET ${cols.join(', ')} WHERE id = ?`).run(...vals, id);
    bus.changed('proposal');
  }
  private toProposalView(r: ProposalRow): ProposalView {
    return {
      id: r.id, org_id: r.org_id, project_id: r.project_id, project_name: this.getProject(r.project_id)?.name ?? null, title: r.title, instruction: r.instruction, brief: r.brief,
      template_id: r.template_id, template_name: this.getTemplate(r.template_id)?.name ?? null, roles: parseJson<TemplateRole[]>(r.roles, []),
      priority: r.priority, budget_usd: r.budget_usd, note: r.note, status: r.status, task_id: r.task_id,
      size: (r.size as ProposalView['size']) ?? null, reason: r.reason ?? null, risk: riskAreas(`${r.title}\n${r.instruction}\n${r.brief}`),
      work_type: (r.work_type as ProposalView['work_type']) ?? null, expand_team_id: r.expand_team_id ?? null, after: parseJson<ProposalView['after']>(r.after_teams ?? null, null), split: parseJson<ProposalView['split']>(r.split ?? null, null),
    };
  }

  /* ---------- teams ---------- */
  insertTeam(t: Partial<TeamRow> & { name: string }): TeamRow {
    const id = t.id ?? newId(t.lifetime === 'standing' ? 's' : 'tm');
    const ts = nowIso();
    this.db.prepare(`INSERT INTO teams (id, task_id, project_id, name, managed_by, lifetime, standing_brief, check_command, check_interval_sec, readable_team_ids, worktree_path, branch, base_sha, state, stage, pinned, priority, budget_usd, created_at, updated_at)
      VALUES (@id, @task_id, @project_id, @name, @managed_by, @lifetime, @standing_brief, @check_command, @check_interval_sec, @readable_team_ids, @worktree_path, @branch, @base_sha, @state, 0, @pinned, @priority, @budget_usd, @ts, @ts)`).run({
      id, task_id: t.task_id ?? null, project_id: t.project_id ?? null, name: t.name, managed_by: t.managed_by ?? 'po', lifetime: t.lifetime ?? 'task',
      standing_brief: t.standing_brief ?? '', check_command: t.check_command ?? null, check_interval_sec: t.check_interval_sec ?? null,
      readable_team_ids: t.readable_team_ids ?? '[]', worktree_path: t.worktree_path ?? null, branch: t.branch ?? null, base_sha: t.base_sha ?? null,
      state: t.state ?? 'queued', pinned: t.pinned ?? 0, priority: t.priority ?? 'normal', budget_usd: t.budget_usd ?? null, ts,
    });
    // 프로젝트가 없으면 만든 쪽(총괄·화면)의 조직으로
    if (t.org_id && !t.project_id) this.db.prepare('UPDATE teams SET org_id = ? WHERE id = ?').run(t.org_id, id);
    bus.changed('team');
    return this.getTeam(id)!;
  }
  getTeam(id: string | null | undefined): TeamRow | null {
    if (!id) return null;
    return (this.db.prepare('SELECT * FROM teams WHERE id = ?').get(id) as TeamRow | undefined) ?? null;
  }
  listTeams(where = "state != 'archived'", orgId?: string | null): TeamRow[] {
    if (orgId) return this.db.prepare(`SELECT * FROM teams WHERE (${where}) AND org_id = ? ORDER BY created_at DESC`).all(orgId) as TeamRow[];
    return this.db.prepare(`SELECT * FROM teams WHERE ${where} ORDER BY created_at DESC`).all() as TeamRow[];
  }
  updateTeam(id: string, patch: Partial<TeamRow>): TeamRow | null {
    const keys = Object.keys(patch).filter((k) => k !== 'id');
    if (keys.length) {
      this.db.prepare(`UPDATE teams SET ${keys.map((k) => `${k} = @${k}`).join(', ')}, updated_at = @__ts WHERE id = @__id`).run({ ...patch, __ts: nowIso(), __id: id });
      if (patch.state) this.progressClock(id, patch.state === 'running' && !patch.question);
      bus.changed('team');
    }
    return this.getTeam(id);
  }
  /** 진행률 시계: 팀이 일하는 동안만 「일한 시간」이 흐른다(사람 기다림·멈춤·대기 중엔 멈춤) */
  progressClock(teamId: string, running: boolean, now = Date.now()): void {
    const p = this.db.prepare('SELECT active_ms, run_since, done_at FROM team_progress WHERE team_id = ?').get(teamId) as { active_ms: number; run_since: number | null; done_at: string | null } | undefined;
    if (!p || p.done_at) return;
    if (running && p.run_since == null) this.db.prepare('UPDATE team_progress SET run_since = ? WHERE team_id = ?').run(now, teamId);
    else if (!running && p.run_since != null) this.db.prepare('UPDATE team_progress SET active_ms = active_ms + ?, run_since = NULL WHERE team_id = ?').run(Math.max(0, now - p.run_since), teamId);
  }
  addTeamCost(id: string, usd: number): void {
    if (!usd) return;
    this.db.prepare('UPDATE teams SET cost_usd = cost_usd + ?, updated_at = ? WHERE id = ?').run(usd, nowIso(), id);
  }
  touchTeam(id: string): void {
    this.db.prepare('UPDATE teams SET last_activity_at = ? WHERE id = ?').run(nowIso(), id);
  }

  /* ---------- agents ---------- */
  insertAgent(a: { org_id?: string | null; team_id: string | null; role_key: string; role_name: string; model: Model; run_mode: RunMode; parent_agent_id?: string | null; system_prompt: string; allowed_tools: string[] }): AgentRow {
    const id = newId('a');
    const ts = nowIso();
    this.db.prepare(`INSERT INTO agents (id, team_id, role_key, role_name, model, run_mode, parent_agent_id, system_prompt, allowed_tools, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, a.team_id, a.role_key, a.role_name, a.model, a.run_mode, a.parent_agent_id ?? null, a.system_prompt, JSON.stringify(a.allowed_tools), ts, ts);
    if (a.org_id && !a.team_id) this.db.prepare('UPDATE agents SET org_id = ? WHERE id = ?').run(a.org_id, id);
    return this.getAgent(id)!;
  }
  getAgent(id: string | null | undefined): AgentRow | null {
    if (!id) return null;
    return (this.db.prepare('SELECT * FROM agents WHERE id = ?').get(id) as AgentRow | undefined) ?? null;
  }
  teamAgents(teamId: string): AgentRow[] {
    return this.db.prepare("SELECT * FROM agents WHERE team_id = ? AND role_key NOT LIKE '~%' ORDER BY created_at, rowid").all(teamId) as AgentRow[];
  }
  agentByRole(teamId: string, roleKey: string): AgentRow | null {
    return (this.db.prepare('SELECT * FROM agents WHERE team_id = ? AND role_key = ?').get(teamId, roleKey) as AgentRow | undefined) ?? null;
  }
  /** 조직의 총괄 행(조직마다 하나) */
  poAgent(orgId: string = DEFAULT_ORG): AgentRow | null {
    return (this.db.prepare("SELECT * FROM agents WHERE team_id IS NULL AND role_key = 'po' AND org_id = ? ORDER BY created_at LIMIT 1").get(orgId) as AgentRow | undefined) ?? null;
  }
  updateAgent(id: string, patch: Partial<AgentRow>): void {
    const keys = Object.keys(patch).filter((k) => k !== 'id');
    if (!keys.length) return;
    this.db.prepare(`UPDATE agents SET ${keys.map((k) => `${k} = @${k}`).join(', ')}, updated_at = @__ts WHERE id = @__id`).run({ ...patch, __ts: nowIso(), __id: id });
    bus.changed('agent');
  }
  /** 구성에서 빠진 팀원: 세션만 끊고 행·활동 기록은 남긴다(역할 키를 비워 같은 역할이 다시 들어올 수 있게) */
  retireAgent(a: AgentRow): void { this.updateAgent(a.id, { role_key: `~${a.role_key}~${a.id}`, session_id: null, state: 'stop', current_step: '', context_tokens: 0 }); }
  formerAgents(teamId: string): AgentRow[] {
    return this.db.prepare("SELECT * FROM agents WHERE team_id = ? AND role_key LIKE '~%' ORDER BY updated_at DESC").all(teamId) as AgentRow[];
  }
  /** 팀원 행만 지운다. agents 를 가리키는 외래키는 없어 기록(agent_events·runs·messages)은 팀 id 로 그대로 남는다. */
  deleteAgent(id: string): void {
    this.db.prepare('DELETE FROM agents WHERE id = ?').run(id);
    bus.changed('agent');
  }
  /**
   * 결과의 total_cost_usd(세션 누적액) → 이번 턴에 새로 쓴 돈(증분). 세션 기준을 함께 갱신한다.
   * 같은 세션이면 이번 − 이전, 세션이 바뀌거나 누적액이 줄면 이번 값 전체(server/costRecalc.ts costStep).
   */
  costDelta(agentId: string, session: string | null, total: number): number {
    const r = this.db.prepare('SELECT cost_session, cost_session_total FROM agents WHERE id = ?').get(agentId) as { cost_session: string | null; cost_session_total: number } | undefined;
    const d = costStep(r ? { session: r.cost_session, total: r.cost_session_total } : null, session, total);
    if (r) this.db.prepare('UPDATE agents SET cost_session = ?, cost_session_total = ? WHERE id = ?').run(session, Math.max(0, total || 0), agentId);
    return d;
  }
  /** 이 세션을 이어갈 때 SDK 가 셀 누적액의 시작점(예산 상한 계산용) */
  sessionCostOf(agentId: string, session: string | null): number {
    if (!session) return 0;
    const r = this.db.prepare('SELECT cost_session, cost_session_total FROM agents WHERE id = ?').get(agentId) as { cost_session: string | null; cost_session_total: number } | undefined;
    return r && r.cost_session === session ? r.cost_session_total : 0;
  }
  addAgentUsage(id: string, u: { cost: number; inTok: number; outTok: number; context: number }): void {
    this.db.prepare('UPDATE agents SET cost_usd = cost_usd + ?, tokens_in = tokens_in + ?, tokens_out = tokens_out + ?, context_tokens = ?, updated_at = ? WHERE id = ?')
      .run(u.cost, u.inTok, u.outTok, u.context, nowIso(), id);
  }

  /* ---------- messages / events / runs ---------- */
  addMessage(m: { team_id: string | null; from_label: string; to_label?: string | null; kind: string; body: string }): number {
    const team = this.getTeam(m.team_id);
    const r = this.db.prepare('INSERT INTO messages (project_id, task_id, team_id, from_label, to_label, kind, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(team?.project_id ?? null, team?.task_id ?? null, m.team_id, m.from_label, m.to_label ?? null, m.kind, m.body, nowIso());
    const id = Number(r.lastInsertRowid);
    this.index('message', String(id), m.body, team);
    bus.changed('message');
    return id;
  }
  addAgentEvent(e: { agent_id: string; team_id: string | null; kind: string; name?: string | null; body: string }): AgentEventRow {
    const ts = nowIso();
    const r = this.db.prepare('INSERT INTO agent_events (agent_id, team_id, kind, name, body, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(e.agent_id, e.team_id, e.kind, e.name ?? null, e.body, ts);
    const row: AgentEventRow = { id: Number(r.lastInsertRowid), agent_id: e.agent_id, team_id: e.team_id, kind: e.kind, name: e.name ?? null, body: e.body, created_at: ts };
    bus.emitEvent({ type: 'agent_event', agentId: e.agent_id, teamId: e.team_id, event: row });
    return row;
  }
  startRun(r: { agent_id: string; team_id: string | null; tool_use_id: string; tool: string; command: string | null }): void {
    this.db.prepare("INSERT INTO runs (agent_id, team_id, tool_use_id, tool, command, status, started_at) VALUES (?, ?, ?, ?, ?, 'running', ?)").run(r.agent_id, r.team_id, r.tool_use_id, r.tool, r.command, nowIso());
  }
  endRun(toolUseId: string, status: 'ok' | 'error' | 'denied', waitedMs?: number): void {
    this.db.prepare("UPDATE runs SET status = ?, ended_at = ?, waited_ms = waited_ms + ? WHERE tool_use_id = ? AND status = 'running'").run(status, nowIso(), waitedMs ?? 0, toolUseId);
  }
  addRunWait(toolUseId: string, ms: number): void {
    this.db.prepare('UPDATE runs SET waited_ms = waited_ms + ? WHERE tool_use_id = ?').run(ms, toolUseId);
  }

  /* ---------- checklist ---------- */
  setChecklist(teamId: string, items: string[], est?: (number | null)[], todos?: number[][]): void {
    const ts = nowIso();
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM checklist WHERE team_id = ?').run(teamId);
      const ins = this.db.prepare('INSERT INTO checklist (team_id, idx, text, done, updated_at, est_min, todo_ids) VALUES (?, ?, ?, 0, ?, ?, ?)');
      items.forEach((t, i) => ins.run(teamId, i, t, ts, est?.[i] ?? null, todos?.[i]?.length ? JSON.stringify(todos[i]) : null));
    })();
    bus.changed('checklist');
  }
  addChecklistItem(teamId: string, text: string): void {
    const n = (this.db.prepare('SELECT coalesce(max(idx), -1) + 1 n FROM checklist WHERE team_id = ?').get(teamId) as { n: number }).n;
    this.db.prepare('INSERT INTO checklist (team_id, idx, text, done, updated_at) VALUES (?, ?, ?, 0, ?)').run(teamId, n, text, nowIso());
    bus.changed('checklist');
  }
  checkItem(teamId: string, idx: number, done: boolean): boolean {
    const r = this.db.prepare('UPDATE checklist SET done = ?, updated_at = ? WHERE team_id = ? AND idx = ?').run(done ? 1 : 0, nowIso(), teamId, idx);
    bus.changed('checklist');
    return r.changes > 0;
  }
  checklist(teamId: string): { idx: number; text: string; done: boolean; est_min: number | null; act_start: number | null }[] {
    return (this.db.prepare('SELECT idx, text, done, est_min, act_start FROM checklist WHERE team_id = ? ORDER BY idx').all(teamId) as { idx: number; text: string; done: number; est_min: number | null; act_start: number | null }[]).map((r) => ({ ...r, done: !!r.done }));
  }

  /* ---------- file changes / summaries ---------- */
  private filing = new Map<string, Promise<void>>();
  /**
   * 팀의 「바뀐 파일」을 새 목록에 맞춘다. 달라진 것만 고치고, 많으면 나눠서 하며 사이사이 다른 요청을 받는다.
   * (예전엔 하나만 바뀌어도 전부 지우고 다시 넣어, 수만 개인 팀은 턴이 끝날 때마다 몇 초씩 서버가 멈췄다)
   */
  replaceFileChanges(teamId: string, rows: FileRow[]): Promise<void> {
    const before = this.filing.get(teamId);
    const p = before ? before.then(() => this.fileChanges(teamId, rows)) : this.fileChanges(teamId, rows);
    const done = p.catch(() => undefined).finally(() => { if (this.filing.get(teamId) === done) this.filing.delete(teamId); });
    this.filing.set(teamId, done);
    return p;
  }
  private async fileChanges(teamId: string, rows: FileRow[]): Promise<void> {
    const team = this.getTeam(teamId);
    const ts = nowIso();
    const key = (r: FileRow) => `${r.path}|${r.change_type}|${r.lines_added}|${r.lines_removed}`;
    const cur = this.db.prepare('SELECT id, path, change_type, lines_added, lines_removed FROM file_changes WHERE team_id = ?').all(teamId) as (FileRow & { id: number })[];
    const old = new Map(cur.map((r) => [r.path, key(r)]));
    const next = new Map(rows.map((r) => [r.path, r]));
    const changed = [...next.values()].filter((r) => old.get(r.path) !== key(r));
    // 같은 경로가 두 번 들어 있던 옛 기록도 하나로 줄인다
    const kept = new Set<string>();
    const gone = cur.filter((r) => { const n = next.get(r.path); if (n && key(n) === key(r) && !kept.has(r.path)) { kept.add(r.path); return false; } return true; });
    if (!changed.length && !gone.length) return;
    // 폴더 한 줄로 접힌 것의 옛 색인은 그대로 둔다: 수만 건이라 지우는 것은 따로 정한 때 한꺼번에
    const folds = rows.filter((r) => r.path.endsWith('/')).map((r) => r.path);
    const folded = (p: string) => folds.some((f) => p.startsWith(f));
    const del = this.db.prepare('DELETE FROM file_changes WHERE id = ?');
    await this.chunks(gone, (r) => { del.run(r.id); if (!folded(r.path)) this.unindex('file', `${teamId}:${r.path}`); });
    const ins = this.db.prepare('INSERT INTO file_changes (project_id, task_id, team_id, path, change_type, lines_added, lines_removed, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    await this.chunks(changed, (r) => {
      ins.run(team?.project_id ?? null, team?.task_id ?? null, teamId, r.path, r.change_type, r.lines_added, r.lines_removed, ts);
      this.unindex('file', `${teamId}:${r.path}`); // 접혔다 풀린 폴더는 옛 색인이 남아 있다
      this.index('file', `${teamId}:${r.path}`, r.path.endsWith('/') ? `${r.path} (새 파일 ${r.lines_added}개)` : `${r.path} (${r.change_type} +${r.lines_added} -${r.lines_removed})`, team);
    });
    bus.changed('files');
  }
  /** 많은 줄 고치기: 한 번에 약 50ms 씩 묶어 하고 사이에 다른 일을 받는다. 적으면 그 자리에서 끝난다 */
  private async chunks<T>(xs: T[], fn: (x: T) => void): Promise<void> {
    for (let i = 0; i < xs.length;) {
      const t = performance.now();
      this.db.transaction(() => { do fn(xs[i++]!); while (i < xs.length && (i % 10 || performance.now() - t < 50)); })();
      if (i < xs.length) await new Promise((r) => setImmediate(r));
    }
  }

  /** 검색 색인에서 지운다(FTS·벡터·위치 표). */
  unindex(sourceType: string, sourceId: string): void {
    const rows = this.db.prepare('SELECT rowid FROM fts_map WHERE source_type = ? AND source_id = ?').all(sourceType, sourceId) as { rowid: number }[];
    for (const r of rows) {
      this.db.prepare('DELETE FROM search_fts WHERE rowid = ?').run(r.rowid);
      try { this.db.prepare('DELETE FROM search_vec WHERE rowid = ?').run(BigInt(r.rowid)); } catch { /* 벡터 표가 없을 수 있다 */ }
      this.db.prepare('DELETE FROM fts_map WHERE rowid = ?').run(r.rowid);
    }
  }

  /** 보관 기간: 끝난 지 오래된 팀의 세부 기록과 처리된 총괄 사건을 지운다(요약·대화·변경 기록은 남긴다). */
  async prune(days = 14): Promise<{ events: number; runs: number; poEvents: number }> {
    const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
    const old = "SELECT id FROM teams WHERE state IN ('done','failed','archived') AND coalesce(finished_at, updated_at) < ?";
    // 찾기(수십만 줄 훑기)는 본 스레드 밖에서, 지우기는 번호로 나눠서
    const drop = async (table: string, where: string, ...args: string[]) => {
      const ids = await offload(this.db, 'slow').all<{ id: number }>(`SELECT id FROM ${table} WHERE ${where}`, ...args);
      const del = this.db.prepare(`DELETE FROM ${table} WHERE id = ?`);
      await this.chunks(ids, (r) => { del.run(r.id); });
      return ids.length;
    };
    return {
      events: await drop('agent_events', `(team_id IN (${old})) OR (team_id IS NULL AND created_at < ?)`, cutoff, cutoff),
      runs: await drop('runs', `(team_id IN (${old})) OR (team_id IS NULL AND started_at < ?)`, cutoff, cutoff),
      poEvents: await drop('po_events', 'handled_at IS NOT NULL AND created_at < ?', cutoff),
    };
  }
  /* ---------- 정리 기록 ---------- */
  addCleanupLog(r: { project_id: string | null; team_id: string | null; kind: 'worktree' | 'branch'; target: string; branch?: string | null; by: string; discarded?: boolean; patch_path?: string | null; patch_files?: number; note?: string | null }): number {
    const x = this.db.prepare('INSERT INTO cleanup_log (at, project_id, team_id, kind, target, branch, by, discarded, patch_path, patch_files, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(nowIso(), r.project_id, r.team_id, r.kind, r.target, r.branch ?? null, r.by, r.discarded ? 1 : 0, r.patch_path ?? null, r.patch_files ?? 0, r.note ?? null);
    return Number(x.lastInsertRowid);
  }
  cleanupLog(o: { offset?: number; limit?: number; projectId?: string | null; teamId?: string | null; orgId?: string | null } = {}): { items: CleanupLogView[]; total: number } {
    const where = '(@p IS NULL OR c.project_id = @p) AND (@t IS NULL OR c.team_id = @t) AND (@o IS NULL OR c.org_id = @o)';
    const args = { p: o.projectId ?? null, t: o.teamId ?? null, o: o.orgId ?? null };
    const total = (this.db.prepare(`SELECT count(*) n FROM cleanup_log c WHERE ${where}`).get(args) as { n: number }).n;
    const rows = this.db.prepare(`SELECT c.*, p.name project_name, t.name team_name FROM cleanup_log c LEFT JOIN projects p ON p.id = c.project_id LEFT JOIN teams t ON t.id = c.team_id WHERE ${where} ORDER BY c.id DESC LIMIT @lim OFFSET @off`)
      .all({ ...args, lim: Math.min(200, o.limit ?? 50), off: o.offset ?? 0 }) as (Omit<CleanupLogView, 'discarded' | 'patch'> & { discarded: number; patch_path: string | null })[];
    return { total, items: rows.map(({ patch_path, ...r }) => ({ ...r, discarded: !!r.discarded, patch: !!patch_path })) };
  }
  cleanupLogRow(id: number): { patch_path: string | null; team_id: string | null } | undefined {
    return this.db.prepare('SELECT patch_path, team_id FROM cleanup_log WHERE id = ?').get(id) as { patch_path: string | null; team_id: string | null } | undefined;
  }
  /** 팀 worktree 를 지울 때 남긴 마지막 패치 */
  teamPatch(teamId: string): string | null {
    return (this.db.prepare("SELECT patch_path FROM cleanup_log WHERE team_id = ? AND kind = 'worktree' AND patch_path IS NOT NULL ORDER BY id DESC LIMIT 1").get(teamId) as { patch_path: string } | undefined)?.patch_path ?? null;
  }
  /** 끝난 팀 전체(보관 포함) — 검색·거르기·쪽 나누기 */
  finishedTeams(o: { q?: string; state?: string; projectId?: string | null; offset?: number; limit?: number; orgId?: string | null }): { items: FinishedTeamView[]; total: number } {
    const states = o.state && ['done', 'failed', 'archived'].includes(o.state) ? [o.state] : ['done', 'failed', 'archived'];
    const where = `t.lifetime = 'task' AND t.state IN (${states.map(() => '?').join(',')}) AND (? IS NULL OR t.project_id = ?) AND (? IS NULL OR t.org_id = ?) AND (? = '' OR t.name LIKE ? OR coalesce(k.title, '') LIKE ?)`;
    const q = (o.q ?? '').trim();
    const args = [...states, o.projectId ?? null, o.projectId ?? null, o.orgId ?? null, o.orgId ?? null, q, `%${q}%`, `%${q}%`];
    const from = 'FROM teams t LEFT JOIN tasks k ON k.id = t.task_id LEFT JOIN projects p ON p.id = t.project_id';
    const total = (this.db.prepare(`SELECT count(*) n ${from} WHERE ${where}`).get(...args) as { n: number }).n;
    const rows = this.db.prepare(`SELECT t.id, t.name, coalesce(k.title, t.name) title, t.project_id, p.name project_name, t.state, t.finished_at, t.created_at, t.cost_usd, t.branch, t.worktree_path,
        (SELECT 1 FROM cleanup_log c WHERE c.team_id = t.id AND c.patch_path IS NOT NULL LIMIT 1) has_patch,
        (SELECT body FROM work_summaries w WHERE w.team_id = t.id ORDER BY w.id DESC LIMIT 1) summary
      ${from} WHERE ${where} ORDER BY coalesce(t.finished_at, t.updated_at) DESC LIMIT ? OFFSET ?`).all(...args, Math.min(200, o.limit ?? 50), o.offset ?? 0) as (Omit<FinishedTeamView, 'worktree' | 'patch'> & { worktree_path: string | null; has_patch: number | null })[];
    return { total, items: rows.map(({ worktree_path, has_patch, ...r }) => ({ ...r, summary: r.summary ? r.summary.replace(/\s+/g, ' ').slice(0, 200) : null, worktree: !!worktree_path, patch: !!has_patch })) };
  }
  finishedCount(orgId?: string | null): { done: number; failed: number; archived: number } {
    const rows = (orgId
      ? this.db.prepare("SELECT state, count(*) n FROM teams WHERE lifetime = 'task' AND state IN ('done','failed','archived') AND org_id = ? GROUP BY state").all(orgId)
      : this.db.prepare("SELECT state, count(*) n FROM teams WHERE lifetime = 'task' AND state IN ('done','failed','archived') GROUP BY state").all()) as { state: string; n: number }[];
    const n = (k: string) => rows.find((r) => r.state === k)?.n ?? 0;
    return { done: n('done'), failed: n('failed'), archived: n('archived') };
  }
  teamFiles(teamId: string, limit = -1): FileRow[] {
    return this.db.prepare('SELECT path, change_type, lines_added, lines_removed FROM file_changes WHERE team_id = ? ORDER BY path LIMIT ?').all(teamId, limit) as FileRow[];
  }
  addSummary(s: { team_id: string | null; agent_id?: string | null; stage: string; body: string }): void {
    const team = this.getTeam(s.team_id);
    const r = this.db.prepare('INSERT INTO work_summaries (project_id, task_id, team_id, agent_id, stage, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(team?.project_id ?? null, team?.task_id ?? null, s.team_id, s.agent_id ?? null, s.stage, s.body, nowIso());
    this.index('summary', String(r.lastInsertRowid), `[${s.stage}] ${s.body}`, team);
  }
  summaries(teamId: string, limit = 50): { stage: string; body: string; created_at: string }[] {
    return this.db.prepare('SELECT stage, body, created_at FROM work_summaries WHERE team_id = ? ORDER BY id DESC LIMIT ?').all(teamId, limit) as { stage: string; body: string; created_at: string }[];
  }

  /** 검색 색인(FTS5). 벡터 색인은 search 모듈이 따로 붙인다. */
  index(sourceType: string, sourceId: string, text: string, team: TeamRow | null): void {
    if (!text.trim()) return;
    const r = this.db.prepare('INSERT INTO search_fts (text, source_type, source_id, project_id, task_id, team_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(text, sourceType, sourceId, team?.project_id ?? null, team?.task_id ?? null, team?.id ?? null, nowIso());
    this.db.prepare('INSERT INTO fts_map (rowid, source_type, source_id, team_id) VALUES (?, ?, ?, ?)').run(r.lastInsertRowid, sourceType, sourceId, team?.id ?? null);
    bus.emit('indexed', { sourceType, sourceId, text, teamId: team?.id ?? null, projectId: team?.project_id ?? null });
  }

  /* ---------- 총괄 학습 ---------- */
  /** orgId 를 주면 그 조직 것 + 공통 메모(org_id NULL). 없으면 전부(설정 화면) */
  listKnowledge(orgId?: string | null): KnowledgeView[] {
    if (orgId) return this.db.prepare('SELECT * FROM po_knowledge WHERE org_id = ? OR org_id IS NULL ORDER BY kind DESC, name').all(orgId) as KnowledgeView[];
    return this.db.prepare('SELECT * FROM po_knowledge ORDER BY kind DESC, name').all() as KnowledgeView[];
  }
  /** 조직마다 그 조직 것만 센 수 + 공통(org_id NULL). 전체 합은 어느 화면에도 쓰이지 않아 주지 않는다. rev 는 목록이 바뀌면 달라진다(열어 둔 목록 다시 받기) */
  knowledgeCounts(): KnowledgeCounts {
    const rows = this.db.prepare('SELECT org_id o, count(*) n, max(updated_at) at FROM po_knowledge GROUP BY org_id').all() as { o: string | null; n: number; at: string }[];
    const byOrg: Record<string, number> = Object.fromEntries(this.listOrgs().map((o) => [o.id, 0]));
    for (const r of rows) if (r.o !== null && r.o in byOrg) byOrg[r.o] = r.n;
    return { byOrg, common: rows.find((r) => r.o === null)?.n ?? 0, rev: rows.map((r) => `${r.o ?? ''}:${r.n}:${r.at}`).join('|') };
  }

  /** orgId 를 주면 그 조직 것을 먼저, 없으면 공통 메모에서 찾는다 */
  getKnowledge(idOrName: string, orgId?: string | null): KnowledgeView | null {
    if (orgId) return (this.db.prepare('SELECT * FROM po_knowledge WHERE (id = ? OR name = ?) AND (org_id = ? OR org_id IS NULL) ORDER BY org_id IS NULL LIMIT 1').get(idOrName, idOrName, orgId) as KnowledgeView | undefined) ?? null;
    return (this.db.prepare('SELECT * FROM po_knowledge WHERE id = ? OR name = ?').get(idOrName, idOrName) as KnowledgeView | undefined) ?? null;
  }
  /** 같은 이름이면 고쳐 쓴다. orgId 를 주면 그 조직 기억으로(공통 메모는 고치지 않고 조직 것을 새로 만든다) */
  saveKnowledge(k: { kind: 'skill' | 'note'; name: string; when_to_use?: string; body: string; source?: string }, orgId: string | null = DEFAULT_ORG): { row: KnowledgeView; created: boolean } {
    const cur = (this.db.prepare('SELECT * FROM po_knowledge WHERE name = ? AND org_id IS ?').get(k.name, orgId) as KnowledgeView | undefined) ?? null;
    const ts = nowIso();
    let id: string;
    if (cur) {
      id = cur.id;
      this.db.prepare('UPDATE po_knowledge SET kind = ?, when_to_use = ?, body = ?, source = ?, updated_at = ? WHERE id = ?').run(k.kind, k.when_to_use ?? cur.when_to_use, k.body, k.source ?? cur.source, ts, cur.id);
    } else {
      id = newId('k');
      this.db.prepare('INSERT INTO po_knowledge (id, org_id, kind, name, when_to_use, body, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(id, orgId, k.kind, k.name, k.when_to_use ?? '', k.body, k.source ?? '', ts, ts);
    }
    const row = this.getKnowledge(id)!;
    this.unindex('knowledge', row.id);
    this.index('knowledge', row.id, `[총괄 ${row.kind === 'skill' ? '스킬' : '메모'}] ${row.name}: ${row.when_to_use}\n${row.body}`, null);
    bus.changed('knowledge');
    return { row, created: !cur };
  }
  updateKnowledge(id: string, patch: Partial<Pick<KnowledgeView, 'name' | 'when_to_use' | 'body' | 'kind' | 'org_id'>>): KnowledgeView | null {
    const cur = this.getKnowledge(id);
    if (!cur) return null;
    const n = { ...cur, ...patch };
    this.db.prepare('UPDATE po_knowledge SET kind = ?, name = ?, when_to_use = ?, body = ?, org_id = ?, updated_at = ? WHERE id = ?').run(n.kind, n.name, n.when_to_use, n.body, patch.org_id !== undefined ? patch.org_id : cur.org_id ?? null, nowIso(), cur.id);
    const row = this.getKnowledge(cur.id)!;
    this.unindex('knowledge', row.id);
    this.index('knowledge', row.id, `[총괄 ${row.kind === 'skill' ? '스킬' : '메모'}] ${row.name}: ${row.when_to_use}\n${row.body}`, null);
    bus.changed('knowledge');
    return row;
  }
  /** onlyOrg 를 주면 그 조직 것만 지운다(총괄은 공통 메모를 못 지움) */
  deleteKnowledge(idOrName: string, onlyOrg?: string): boolean {
    const cur = this.getKnowledge(idOrName, onlyOrg);
    if (!cur || (onlyOrg && cur.org_id !== onlyOrg)) return false;
    this.db.prepare('DELETE FROM po_knowledge WHERE id = ?').run(cur.id);
    this.unindex('knowledge', cur.id);
    bus.changed('knowledge');
    return true;
  }
  touchKnowledge(id: string): void { this.db.prepare('UPDATE po_knowledge SET uses = uses + 1, last_used_at = ? WHERE id = ?').run(nowIso(), id); }

  /* ---------- 총괄 ---------- */
  addPoEvent(type: string, teamId: string | null, payload: Record<string, unknown> = {}, orgId?: string | null): number {
    const team = this.getTeam(teamId);
    const r = this.db.prepare('INSERT INTO po_events (type, team_id, task_id, payload, created_at, org_id) VALUES (?, ?, ?, ?, ?, ?)').run(type, teamId, team?.task_id ?? null, JSON.stringify(payload), nowIso(), orgId ?? team?.org_id ?? null);
    bus.emit('po_event', Number(r.lastInsertRowid));
    return Number(r.lastInsertRowid);
  }
  /** orgId 를 주면 그 조직 총괄이 처리할 사건만 */
  pendingPoEvents(orgId?: string | null): { id: number; type: string; team_id: string | null; task_id: string | null; payload: string; created_at: string; org_id?: string | null }[] {
    if (orgId) return this.db.prepare('SELECT * FROM po_events WHERE handled_at IS NULL AND org_id = ? ORDER BY id').all(orgId) as { id: number; type: string; team_id: string | null; task_id: string | null; payload: string; created_at: string }[];
    return this.db.prepare('SELECT * FROM po_events WHERE handled_at IS NULL ORDER BY id').all() as { id: number; type: string; team_id: string | null; task_id: string | null; payload: string; created_at: string }[];
  }
  markPoEventsHandled(ids: number[]): void {
    const st = this.db.prepare('UPDATE po_events SET handled_at = ? WHERE id = ?');
    const ts = nowIso();
    this.db.transaction(() => ids.forEach((id) => st.run(ts, id)))();
  }
  addDecision(teamId: string | null, actor: 'engine' | 'agent' | 'user', action: string, reason: string): void {
    this.db.prepare('INSERT INTO po_decisions (team_id, actor, action, reason, created_at) VALUES (?, ?, ?, ?, ?)').run(teamId, actor, action, reason, nowIso());
    bus.changed('decision');
  }
  /** org_id 를 안 주면 팀·제안 카드의 조직(없으면 기본 조직)으로 */
  addChat(c: { role: 'user' | 'po' | 'event'; body: string; proposal_id?: string | null; links?: { label: string; href: string }[]; tone?: string | null; team_id?: string | null; org_id?: string | null; activity?: TurnActivity | null }): ChatRow {
    const ts = nowIso();
    const act = c.activity ? JSON.stringify(c.activity) : null;
    const r = this.db.prepare('INSERT INTO po_chat (role, body, proposal_id, links, tone, team_id, created_at, org_id, activity) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(c.role, c.body, c.proposal_id ?? null, c.links ? JSON.stringify(c.links) : null, c.tone ?? null, c.team_id ?? null, ts, c.org_id ?? null, act);
    const org = (this.db.prepare('SELECT org_id FROM po_chat WHERE id = ?').get(r.lastInsertRowid) as { org_id: string | null }).org_id;
    const row: ChatRow = { id: Number(r.lastInsertRowid), role: c.role, body: c.body, proposal_id: c.proposal_id ?? null, links: c.links ? JSON.stringify(c.links) : null, tone: c.tone ?? null, team_id: c.team_id ?? null, created_at: ts, org_id: org, activity: act };
    bus.emitEvent({ type: 'chat', row });
    this.indexChat(row.id, c.role, c.body, c.team_id ?? null);
    return row;
  }
  /** 총괄 대화도 검색 대상으로(내 말·총괄 답·이벤트 줄) */
  private indexChat(id: number, role: string, body: string, teamId: string | null): void {
    if (!body.trim() || body.trim() === '-') return;
    const who = role === 'user' ? '사용자 → 총괄' : role === 'po' ? '총괄 답' : '총괄 기록';
    this.index('chat', String(id), `[${who}] ${body}`, teamId ? this.getTeam(teamId) : null);
  }
  /** 예전 총괄 대화를 한 번 색인(이 기능 전 기록). 이미 한 곳 다음부터 */
  backfillChatIndex(): number {
    const upto = this.getKv<number>('chat_indexed_upto', 0);
    const rows = this.db.prepare('SELECT id, role, body, team_id FROM po_chat WHERE id > ? AND id NOT IN (SELECT CAST(source_id AS INTEGER) FROM fts_map WHERE source_type = ?) ORDER BY id').all(upto, 'chat') as { id: number; role: string; body: string; team_id: string | null }[];
    for (const r of rows) this.indexChat(r.id, r.role, r.body, r.team_id);
    const max = (this.db.prepare('SELECT max(id) m FROM po_chat').get() as { m: number | null }).m ?? 0;
    this.setKv('chat_indexed_upto', max);
    return rows.length;
  }
  chat(limit = 200, beforeId?: number, orgId: string = DEFAULT_ORG): ChatView[] {
    const rows = (beforeId
      ? this.db.prepare('SELECT * FROM po_chat WHERE id < ? AND org_id = ? ORDER BY id DESC LIMIT ?').all(beforeId, orgId, limit)
      : this.db.prepare('SELECT * FROM po_chat WHERE org_id = ? ORDER BY id DESC LIMIT ?').all(orgId, limit)) as ChatRow[];
    return rows.reverse().map(toChatView);
  }

  /* ---------- views ---------- */
  agentView(a: AgentRow): AgentView {
    return { id: a.id, team_id: a.team_id, role_key: a.role_key, role_name: a.role_name, model: a.model, run_mode: a.run_mode, state: a.state, current_step: a.current_step, cost_usd: a.cost_usd, tokens_in: a.tokens_in, tokens_out: a.tokens_out, session_id: a.session_id };
  }
  /* ---------- 읽음 표시 ---------- */
  /** 읽음 기능이 처음 생길 때: 그전 기록은 모두 읽은 것으로 둔다(옛 답변으로 알림 폭탄 방지). */
  initSeenBaseline(): void {
    if (this.getKv<boolean>('seen:init', false)) return;
    for (const t of this.listTeams()) this.markTeamSeen(t.id);
    this.markPoSeen();
    this.setKv('seen:init', true);
  }
  /**
   * 「지시한 쪽이 알린다」 화면 표시: 총괄이 맡긴 일의 결과(총괄에게 간 보고)는 안 읽음으로 세지 않는다(총괄이 전함).
   * 예외 — 설정 「총괄이 맡긴 일의 팀 알림」을 켰거나, 「총괄 대신 알림」이 나간 팀은 예전처럼 센다.
   */
  teamShowsAll(teamId: string): boolean { return this.getSettings().leadWorkTeamNotify || this.getKv<boolean>(`unread:force:${teamId}`, false); }
  private unreadFilter(teamId: string): string { return this.teamShowsAll(teamId) ? '' : " AND (to_label IS NULL OR to_label != 'PO')"; }
  /** 이번 일을 마지막으로 시킨 쪽(PM 에게 온 마지막 지시·답) */
  askerFrom(teamId: string): string { return (this.db.prepare(ASKER_SQL).get(teamId) as { from_label: string } | undefined)?.from_label ?? ''; }
  /** 총괄이 맡긴 일이라 팀 쪽 화면 표시를 줄이는가(종료 확인 대기·실패 등은 총괄이 전한다) */
  leadQuiet(t: TeamRow): boolean { return !this.teamShowsAll(t.id) && leadOwned(t.lifetime, this.askerFrom(t.id)); }
  teamUnread(teamId: string): number {
    const seen = this.getKv<number>(`seen:team:${teamId}`, 0);
    return (this.db.prepare(`SELECT count(*) n FROM messages WHERE team_id = ? AND id > ? AND kind IN ('report','question') AND from_label = 'PM'${this.unreadFilter(teamId)}`).get(teamId, seen) as { n: number }).n;
  }
  poUnread(orgId?: string): number {
    const seen = this.getKv<number>(orgId ? `seen:po:${orgId}` : 'seen:po', this.getKv<number>('seen:po', 0));
    if (orgId) return (this.db.prepare("SELECT count(*) n FROM po_chat WHERE id > ? AND role = 'po' AND org_id = ?").get(seen, orgId) as { n: number }).n;
    return this.listOrgs().reduce((a, o) => a + this.poUnread(o.id), 0);
  }
  markTeamSeen(teamId: string, upToId?: number): void {
    const max = upToId ?? ((this.db.prepare('SELECT max(id) m FROM messages WHERE team_id = ?').get(teamId) as { m: number | null }).m ?? 0);
    if (this.getKv<boolean>(`unread:force:${teamId}`, false)) this.setKv(`unread:force:${teamId}`, false);
    if (max > this.getKv<number>(`seen:team:${teamId}`, 0)) { this.setKv(`seen:team:${teamId}`, max); bus.changed('seen'); }
  }
  markPoSeen(upToId?: number, orgId?: string): void {
    const max = upToId ?? ((this.db.prepare('SELECT max(id) m FROM po_chat').get() as { m: number | null }).m ?? 0);
    const keys = orgId ? [`seen:po:${orgId}`] : ['seen:po', ...this.listOrgs().map((o) => `seen:po:${o.id}`)];
    let changed = false;
    for (const k of keys) if (max > this.getKv<number>(k, this.getKv<number>('seen:po', 0))) { this.setKv(k, max); changed = true; }
    if (changed) bus.changed('seen');
  }
  /** 알림 다시 보낼 목록: 안 본 답변 중 가장 오래된 시각 포함 */
  unreadDigest(): { items: { kind: 'team' | 'po'; id: string | null; name: string; count: number; oldest: string }[] } {
    const items: { kind: 'team' | 'po'; id: string | null; name: string; count: number; oldest: string }[] = [];
    for (const t of this.listTeams("state != 'archived'")) {
      const seen = this.getKv<number>(`seen:team:${t.id}`, 0);
      const r = this.db.prepare(`SELECT count(*) n, min(created_at) o FROM messages WHERE team_id = ? AND id > ? AND kind IN ('report','question') AND from_label = 'PM'${this.unreadFilter(t.id)}`).get(t.id, seen) as { n: number; o: string | null };
      if (r.n) items.push({ kind: 'team', id: t.id, name: this.getTask(t.task_id)?.title ?? t.name, count: r.n, oldest: r.o! });
    }
    // 총괄 답은 조직마다 읽음 표시가 따로다(화면이 조직별로 seen:po:<조직> 을 올린다). 예전 하나짜리 seen:po 로 세면 읽은 답도 계속 「안 읽음」이 된다
    const base = this.getKv<number>('seen:po', 0);
    for (const o of this.listOrgs()) {
      const seenPo = this.getKv<number>(`seen:po:${o.id}`, base);
      const p = this.db.prepare("SELECT count(*) n, min(created_at) o FROM po_chat WHERE id > ? AND role = 'po' AND org_id = ?").get(seenPo, o.id) as { n: number; o: string | null };
      if (p.n) items.push({ kind: 'po', id: o.id, name: this.listOrgs().length > 1 ? `PO · ${o.name}` : 'PO', count: p.n, oldest: p.o! });
    }
    return { items };
  }

  /** 아직 안 풀린 선행 조건(다른 팀 기다림) */
  teamWaits(teamId: string): TeamWaitView[] {
    const rows = this.db.prepare("SELECT w.*, t.name AS tname, p.title AS ptitle, j.name AS jname FROM team_waits w LEFT JOIN teams t ON t.id = w.dep_team_id LEFT JOIN proposals p ON p.id = w.dep_proposal_id LEFT JOIN projects j ON j.id = w.project_id WHERE w.team_id = ? AND w.status IN ('waiting','blocked') ORDER BY w.created_at, w.id").all(teamId) as { id: string; dep_team_id: string | null; cond: TeamWaitView['cond']; pr_number: number | null; status: string; why: string; tname: string | null; ptitle: string | null; jname: string | null }[];
    return rows.map((r) => ({ id: r.id, team_id: r.dep_team_id, name: r.tname ?? r.ptitle ?? r.jname ?? '-', cond: r.cond, pr: r.pr_number, blocked: r.status === 'blocked', why: r.why }));
  }

  teamView(t: TeamRow): TeamView {
    const task = this.getTask(t.task_id);
    const agents = this.teamAgents(t.id).map((a) => this.agentView(a));
    const busy = agents.find((a) => a.state === 'busy');
    return {
      finishCondition: this.getKv<{ text: string; quote: string; at: string } | null>(`finishcond:${t.id}`, null),
      id: t.id, org_id: t.org_id, task_id: t.task_id, project_id: t.project_id, project_name: this.getProject(t.project_id)?.name ?? null, name: t.name, title: task?.title ?? t.name,
      managed_by: t.managed_by, lifetime: t.lifetime, state: t.state, stage: t.stage, priority: t.priority, pinned: !!t.pinned, paused_reason: t.paused_reason, pause_kind: t.pause_kind,
      question: parseJson(t.question, null), cost_usd: t.cost_usd, budget_usd: t.budget_usd, branch: t.branch, worktree_path: t.worktree_path, error: t.error,
      started_at: t.started_at, finished_at: t.finished_at, created_at: t.created_at, last_activity_at: t.last_activity_at, last_heartbeat_at: t.last_heartbeat_at,
      revived_count: t.revived_count, standing_brief: t.standing_brief, check_command: t.check_command, check_interval_sec: t.check_interval_sec,
      last_check_at: t.last_check_at, last_check_ok: t.last_check_ok == null ? null : !!t.last_check_ok, readable_team_ids: parseJson<string[]>(t.readable_team_ids, []), agents,
      template_id: t.lifetime === 'standing' ? this.getKv<string | null>(`standing_tpl:${t.id}`, null) : task?.template_id ?? null,
      ...(t.lifetime === 'standing' || !['done', 'failed', 'archived'].includes(t.state) ? {
        members: this.getKv<TemplateRole[]>(`roles:${t.id}`, []).map(({ prompt: _p, ...r }) => r),
        members_pending: this.getKv<{ picks: MemberPick[]; by: string; at: string } | null>(`members_req:${t.id}`, null),
      } : {}),
      busy_note: busy ? `${busy.role_name}: ${busy.current_step}` : null,
      background: agents.flatMap((a) => bgTasks(a.id)),
      busy_phase: (() => { const pm = agents.find((a) => a.role_key === 'pm'); return pm ? agentPhase(pm.id) : null; })(),
      wip: this.getWip(t.id),
      waiting_on: this.teamWaits(t.id),
      compose_reason: this.getKv<{ reason?: string | null } | null>(`compose:${t.id}`, null)?.reason ?? null,
      split: this.getKv<{ split?: TeamView['split'] } | null>(`compose:${t.id}`, null)?.split ?? null,
      work_type: (this.getKv<{ work_type?: string | null } | null>(`compose:${t.id}`, null)?.work_type as TeamView['work_type']) ?? null,
      unread: this.teamUnread(t.id),
      lead_quiet: this.leadQuiet(t),
      env_mode: t.env_mode === 'mine' ? 'mine' : 'isolated',
      progress: progressView(this, t),
      last_msg: (() => { const m = this.db.prepare("SELECT body, kind, to_label, created_at FROM messages WHERE team_id = ? AND from_label = 'PM' AND kind IN ('report','question') ORDER BY id DESC LIMIT 1").get(t.id) as { body: string; kind: string; to_label: string | null; created_at: string } | undefined; return m ? { body: m.body.slice(0, 400), kind: m.kind, to: m.to_label, at: m.created_at } : null; })(),
    };
  }
  teamDetail(id: string): TeamDetail | null {
    const t = this.getTeam(id);
    if (!t) return null;
    return {
      team: this.teamView(t),
      messages: this.db.prepare('SELECT id, from_label, to_label, kind, body, created_at FROM messages WHERE team_id = ? ORDER BY id DESC LIMIT 300').all(id).reverse() as TeamDetail['messages'],
      checklist: this.checklist(id),
      files: this.teamFiles(id, FILES_SHOWN),
      files_total: (this.db.prepare('SELECT count(*) n FROM file_changes WHERE team_id = ?').get(id) as { n: number }).n,
      decisions: this.db.prepare('SELECT id, actor, action, reason, created_at FROM po_decisions WHERE team_id = ? ORDER BY id DESC LIMIT 100').all(id) as TeamDetail['decisions'],
      summaries: this.summaries(id, 30),
      spent: jobSpent(this, id),
      former: this.formerAgents(id).map((a) => ({ ...this.agentView(a), role_key: a.role_key.split('~')[1] ?? a.role_key })),
      images: (this.db.prepare('SELECT * FROM image_gen_log WHERE team_id = ? ORDER BY id DESC LIMIT 30').all(id) as (Omit<ImageGenRecord, 'files' | 'ok'> & { files: string; ok: number })[]).map((r) => ({ ...r, files: parseJson<string[]>(r.files, []), ok: !!r.ok })),
    };
  }
  agentDetail(id: string): AgentDetail | null {
    const a = this.getAgent(id);
    if (!a) return null;
    return {
      agent: { ...this.agentView(a), system_prompt: a.system_prompt, allowed_tools: parseJson<string[]>(a.allowed_tools, []) },
      events: (this.db.prepare('SELECT id, kind, name, body, created_at FROM agent_events WHERE agent_id = ? ORDER BY id DESC LIMIT 400').all(id) as AgentDetail['events']).reverse(),
      runs: this.db.prepare('SELECT id, tool, command, status, waited_ms, started_at, ended_at FROM runs WHERE agent_id = ? ORDER BY id DESC LIMIT 200').all(id) as AgentDetail['runs'],
    };
  }

  /* ---------- push ---------- */
  addPushSub(endpoint: string, keys: unknown, device: string): void {
    this.db.prepare('INSERT INTO push_subscriptions (endpoint, keys, device, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET keys = excluded.keys, device = excluded.device').run(endpoint, JSON.stringify(keys), device, nowIso());
  }
  pushSubs(): { endpoint: string; keys: string; device: string }[] {
    return this.db.prepare('SELECT endpoint, keys, device FROM push_subscriptions').all() as { endpoint: string; keys: string; device: string }[];
  }
  removePushSub(endpoint: string): void {
    this.db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(endpoint);
  }

  /* ---------- resource samples ---------- */
  addSample(s: { cpu: number; mem: number; load: number; zone: string; perTeam: Record<string, unknown> }): void {
    this.db.prepare('INSERT INTO resource_samples (taken_at, cpu_pct, mem_pct, load_avg, zone, per_team) VALUES (?, ?, ?, ?, ?, ?)').run(nowIso(), s.cpu, s.mem, s.load, s.zone, JSON.stringify(s.perTeam));
  }
  pruneSamples(): void {
    this.db.prepare("DELETE FROM resource_samples WHERE taken_at < strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-1 day')").run();
  }
}

function toProject(r: ProjectRow): Project {
  return {
    id: r.id, org_id: r.org_id, name: r.name, path: r.path, base_ref: r.base_ref, deps_strategy: r.deps_strategy as Project['deps_strategy'],
    heavy_patterns: parseJson(r.heavy_patterns, []), blocked_patterns: parseJson(r.blocked_patterns, []), memory_paths: parseJson(r.memory_paths, []), default_template_id: r.default_template_id,
    git_mode: r.git_mode === 'push' ? 'push' : 'none', protected_branches: parseJson(r.protected_branches, ['prod', 'main', 'master']),
  };
}
function toChatView(r: ChatRow): ChatView {
  return { id: r.id, org_id: r.org_id ?? null, role: r.role as ChatView['role'], body: r.body, proposal_id: r.proposal_id, links: parseJson(r.links, []), tone: r.tone, team_id: r.team_id, created_at: r.created_at, activity: r.activity ? parseJson<TurnActivity | null>(r.activity, null) : null };
}

export const BUILTIN_TEMPLATES: TeamTemplate[] = [
  { id: 'tpl-solo', name: '1인 개발(기본)', description: '모든 작업의 기본 · 큰 수정·새 기능은 끝에 독립 검토 1회', builtin: true, roles: [
    { key: 'pm', name: '개발', model: 'opus', mode: 'session', tools: 'pm', role: 'dev', cap: 'write' }] },
  { id: 'tpl-dev', name: '기본 개발팀', description: '위험 영역(운영·결제·DB 등)처럼 검증 역할이 따로 필요한 일', builtin: true, roles: [
    { key: 'pm', name: 'PM', model: 'opus', mode: 'session', tools: 'pm' },
    { key: 'dev', name: '개발', model: 'sonnet', mode: 'subagent', tools: 'write' },
    { key: 'qa', name: 'QA', model: 'sonnet', mode: 'subagent', tools: 'verify' }] },
  { id: 'tpl-big', name: '큰 기능 팀', description: '되돌림이 잦고 검증·리뷰가 따로 필요한 큰 작업 · 1인으로 안 되는 이유가 있을 때만', builtin: true, roles: [
    { key: 'pm', name: 'PM', model: 'opus', mode: 'session', tools: 'pm' },
    { key: 'dev', name: '개발', model: 'sonnet', mode: 'session', tools: 'write' },
    { key: 'qa', name: 'QA', model: 'sonnet', mode: 'subagent', tools: 'verify' },
    { key: 'review', name: '리뷰어', model: 'opus', mode: 'subagent', tools: 'read' }] },
  { id: 'tpl-research', name: '조사팀', description: '원인 분석·코드 탐색 (쓰기 없음)', builtin: true, roles: [
    { key: 'pm', name: 'PM', model: 'opus', mode: 'session', tools: 'pm' },
    { key: 'explore', name: '탐색', model: 'haiku', mode: 'subagent', tools: 'read' }] },
  { id: 'tpl-ops', name: '운영 점검팀', description: '직속 팀용 · 읽기와 점검 명령만', builtin: true, roles: [
    { key: 'pm', name: 'PM', model: 'sonnet', mode: 'session', tools: 'pm' },
    { key: 'ops', name: '점검', model: 'sonnet', mode: 'subagent', tools: 'verify' }] },
];

export function seedTemplates(store: Store): void {
  const have = new Set(store.listTemplates().map((t) => t.id));
  for (const t of BUILTIN_TEMPLATES) if (!have.has(t.id)) store.upsertTemplate(t);
  // 기본 제공 구성의 예전 설명만 새 기준으로(사용자가 고친 것·만든 것과 역할은 그대로)
  for (const [id, old] of [['tpl-dev', '기능 개발·버그 수정'], ['tpl-big', '되돌림이 잦은 큰 작업 · 개발 기억 유지']] as const) store.db.prepare('UPDATE team_templates SET description = ? WHERE id = ? AND builtin = 1 AND description = ?').run(BUILTIN_TEMPLATES.find((t) => t.id === id)!.description, id, old);
  seedRoles(store);
}

export type TeamSize = 'small' | 'normal' | 'large';
/** 크기(긴급은 「작음」)만 줬을 때의 기본 구성: 작음 = 개발 1명(PM 없이 바로) */
export const sizeOf = (p: { size?: TeamSize | null; priority?: string | null }): TeamSize => p.size ?? (p.priority === 'urgent' ? 'small' : 'normal');
/**
 * 제안의 템플릿(호환): 총괄이 고른 것이 있으면 그것. 없으면 크기와 상관없이 프로젝트 기본 → 1인 개발(기본).
 * (작음은 템플릿이 아니라 역할 조립 「개발 1명」 — po/agent.ts)
 */
export function pickTemplate(store: Store, p: { template_id?: string | null; size?: TeamSize | null; priority?: string | null; projectDefault?: string | null }): TeamTemplate {
  const chosen = store.getTemplate(p.template_id);
  if (chosen) return chosen;
  const all = store.listTemplates();
  const byId = (id: string | null | undefined) => (id ? all.find((t) => t.id === id) ?? null : null);
  return byId(p.projectDefault) ?? byId('tpl-solo') ?? all[0]!;
}
