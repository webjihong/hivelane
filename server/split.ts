/**
 * 조직 「나누기 정책」 — 나눌 수 있는 일은 나눠서 동시에(기본 끔 · 설정 › 조직).
 *
 * - 총괄: 팀을 제안할 때 나눔 판단(split)을 꼭 함께 낸다 → 여기서 겹침·갈래 수·자원·검증 역할을 확인하고 카드에 남긴다
 * - PM: 계획을 세운 뒤 split_work 로 갈래마다 고칠 파일을 정한다 → 한 작업 폴더를 함께 쓰되 갈래의 주인이 아닌 팀원의 쓰기를 막는다
 * 작은 일(1인 종류)은 쪼개지 않고, 독립된 갈래가 둘 이상일 때만 나눈다. 승인·검증·자원 규칙은 바꾸지 않는다.
 */
import { realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { DEFAULT_SPLIT, HOT_LABEL, hotKind, overlapOf, pathsOverlap, SPLIT_WAYS_MAX, SPLIT_WAYS_MIN, type SplitCfg, type SplitLane, type SplitView } from '../shared/split.ts';
import { bigWork, isVerify, WORK_TYPE_LABEL, type WorkType } from '../shared/roles.ts';
import type { MemberPick, ProposalWait, TemplateRole, Zone } from '../shared/types.ts';
import { bus } from './bus.ts';
import { unmergedPaths } from './projects/git.ts';
import { DEFAULT_ORG, type Store } from './store.ts';
import { listRoles } from './teams/roles.ts';
import { newId, parseJson } from './util.ts';

const key = (org: string) => `split:${org}`;
export function splitCfg(store: Store, org: string | null | undefined): SplitCfg { return { ...DEFAULT_SPLIT, ...store.getKv<Partial<SplitCfg>>(key(org ?? DEFAULT_ORG), {}) }; }
export function setSplitCfg(store: Store, org: string, patch: Partial<SplitCfg>): SplitCfg {
  const next = { ...splitCfg(store, org), ...patch };
  next.maxWays = Math.min(SPLIT_WAYS_MAX, Math.max(SPLIT_WAYS_MIN, Math.round(next.maxWays)));
  store.setKv(key(org), next);
  bus.changed('org');
  return next;
}

/* ---------- 자원 ---------- */

export interface Room { zone: Zone; cpu: number; mem: number }
/** 지금 사람을 더 늘릴 여유가 없으면 이유(있으면 null) */
export function roomBlock(room: Room | null | undefined): string | null {
  return room && room.zone !== 'green' ? `맥 자원 여유가 없다(${room.zone === 'red' ? '빨강' : '노랑'} 구간 · CPU ${room.cpu}% · 메모리 ${room.mem}%)` : null;
}
/** 새 업무 팀이 바로 시작할 수 있는 자리(동시 팀 상한 − 도는 팀 − 대기열) */
export function freeTeams(store: Store): { free: number; cap: number; busy: number } {
  const cap = store.getSettings().engine.cap;
  const busy = store.listTeams("lifetime = 'task' AND state IN ('running','queued')").length;
  return { free: Math.max(0, cap - busy), cap, busy };
}

/* ---------- 겹침 ---------- */

export interface WorkItem {
  id: string; name: string;
  /** 이 일을 가리키는 id 들(팀 id · 그 팀을 만든 제안 id) */
  ids: string[];
  /** live = 일하는 중(순서를 둬야 함) · planned = 승인 전 제안 · resting = 완료 보고·대기 중이지만 병합 안 된 변경이 남음(알리기만) */
  kind: 'live' | 'planned' | 'resting';
  files: string[];
  /** 이 일이 기다리는 것(팀·제안 id) */
  after: string[];
}

/** 팀이 아직 기다리는 것(팀·제안 id) */
const waitIds = (store: Store, team: string) => (store.db.prepare("SELECT dep_team_id a, dep_proposal_id b FROM team_waits WHERE team_id = ? AND status = 'waiting'").all(team) as { a: string | null; b: string | null }[]).flatMap((w) => [w.a, w.b]).filter((x): x is string => !!x);

/** 같은 프로젝트에서 진행 중인 일과 그 파일: 브랜치 커밋 + 커밋 안 한 변경 + 새 파일 + 나눔 판단에 적은 예상 파일 */
export async function workItems(store: Store, projectId: string | null, exceptTeam?: string): Promise<WorkItem[]> {
  if (!projectId) return [];
  const base = store.getProject(projectId)?.base_ref ?? '';
  const teams = store.listTeams("state IN ('queued','running','paused','waiting_human','idle','down','reviving')").filter((t) => t.project_id === projectId && t.id !== exceptTeam);
  const live = await Promise.all(teams.map(async (t): Promise<WorkItem> => {
    const real = (t.worktree_path && base ? await unmergedPaths(t.worktree_path, base).catch(() => null) : null) ?? new Set(store.teamFiles(t.id).map((f) => f.path));
    const plan = store.getKv<{ split?: SplitView | null } | null>(`compose:${t.id}`, null)?.split;
    const resting = t.state === 'idle' || t.state === 'down' || parseJson<{ kind?: string } | null>(t.question, null)?.kind === 'close';
    const from = t.task_id ? (store.db.prepare('SELECT id FROM proposals WHERE task_id = ?').all(t.task_id) as { id: string }[]).map((x) => x.id) : [];
    return { id: t.id, name: t.name, ids: [t.id, ...from], kind: resting ? 'resting' : 'live', files: [...new Set([...real, ...(resting ? [] : plan?.files ?? [])])], after: waitIds(store, t.id) };
  }));
  const planned = store.listProposals('pending').filter((p) => p.project_id === projectId && !p.expand_team_id && p.split?.files?.length)
    .map((p): WorkItem => ({ id: p.id, name: p.title, ids: [p.id], kind: 'planned', files: p.split!.files!, after: (p.after ?? []).flatMap((w) => [w.team_id, w.proposal_id]).filter((x): x is string => !!x) }));
  return [...live, ...planned].filter((x) => x.files.length);
}

export interface Clash { item: WorkItem; files: string[] }
export function clashes(files: string[], items: WorkItem[]): Clash[] {
  return items.map((item) => ({ item, files: overlapOf(files, item.files) })).filter((c) => c.files.length);
}
/** 선행 조건으로 이미 순서가 정해진 일(기다리는 것이 또 기다리는 것까지) */
function ordered(after: string[], items: WorkItem[]): Set<string> {
  const seen = new Set<string>();
  const todo = [...after];
  while (todo.length) {
    const id = todo.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const it = items.find((x) => x.ids.includes(id));
    if (it) { for (const x of it.ids) seen.add(x); todo.push(...it.after); }
  }
  return seen;
}
export const clashText = (cs: Clash[]) => cs.map((c) => {
  const kinds = [...new Set(c.files.map(hotKind).filter((k) => k !== null))].map((k) => HOT_LABEL[k]);
  return `- ${c.item.kind === 'planned' ? '제안' : '팀'} ${c.item.name}(${c.item.id}): ${c.files.slice(0, 8).join(', ')}${c.files.length > 8 ? ` 외 ${c.files.length - 8}개` : ''}${kinds.length ? ` · 자주 겹치는 ${kinds.join('·')}` : ''}`;
}).join('\n');

/** 갈래끼리 겹치면 이유 */
export function laneClash(lanes: SplitLane[], shared: string[] = []): string | null {
  for (const l of lanes) if (!l.files.some((f) => f.trim())) return `갈래 「${l.name}」 에 고칠 파일·폴더가 없다. 정할 수 없으면 아직 나눌 때가 아니다.`;
  for (let i = 0; i < lanes.length; i++) {
    for (let j = i + 1; j < lanes.length; j++) {
      const x = overlapOf(lanes[i]!.files, lanes[j]!.files);
      if (x.length) return `갈래 「${lanes[i]!.name}」 와 「${lanes[j]!.name}」 가 겹친다: ${x.slice(0, 8).join(', ')}. 겹치는 파일은 한 갈래에 몰거나 shared(PM 만 고침)로 빼고, 그래도 겹치면 나누지 않는다.`;
    }
    // shared 가 갈래 폴더 안의 파일이면 그 파일만 PM 것이 된다. 반대로 갈래 전체를 덮으면 나눌 것이 없다
    const all = lanes[i]!.files.filter((f) => shared.some((s) => pathsOverlap(f, s) && s.length <= f.length));
    if (all.length === lanes[i]!.files.length) return `갈래 「${lanes[i]!.name}」 의 파일이 모두 shared 와 겹친다. 독립된 갈래가 아니다.`;
  }
  return null;
}

/* ---------- 총괄: 제안의 나눔 판단 ---------- */

export interface SplitInput { mode: 'none' | 'members' | 'teams'; reason: string; files?: string[]; lanes?: SplitLane[]; shared?: string[]; group?: string; ways?: number }
export interface PrepareArgs { org: string; projectId: string | null; workType?: WorkType; size?: string; members?: MemberPick[]; after: ProposalWait[]; split?: SplitInput; room?: Room | null; risk?: string[] }

/** 정책이 켜진 조직의 제안: 판단을 확인해 카드에 남길 모양과 (한 팀 안에서 나누면) 구성을 돌려준다. 안 되면 이유 */
export async function prepareSplit(store: Store, a: PrepareArgs): Promise<{ split: SplitView; members?: MemberPick[] } | { error: string }> {
  const cfg = splitCfg(store, a.org);
  const s = a.split;
  const no = (error: string) => ({ error });
  if (!s) return no('이 조직은 나누기 정책이 켜져 있다. 독립된 갈래가 둘 이상인지 먼저 판단해 split 을 넣는다(나누지 않으면 mode="none" 과 이유).');
  if (!s.reason?.trim()) return no('split.reason 에 나누거나 나누지 않는 이유를 적는다.');
  const lanes = (s.lanes ?? []).map((l) => ({ name: l.name.trim(), files: l.files.map((f) => f.trim()).filter(Boolean) }));
  const shared = (s.shared ?? []).map((f) => f.trim()).filter(Boolean);
  const files = [...new Set([...(s.files ?? []).map((f) => f.trim()).filter(Boolean), ...lanes.flatMap((l) => l.files), ...shared])];
  const items = await workItems(store, a.projectId);
  const done = ordered(a.after.flatMap((w) => [w.team_id, w.proposal_id]).filter((x): x is string => !!x), items);
  const cs = clashes(files, items).filter((c) => !c.item.ids.some((x) => done.has(x)));
  const block = cs.filter((c) => c.item.kind !== 'resting');
  const rest = cs.filter((c) => c.item.kind === 'resting');
  const warn = (xs: Clash[]) => (xs.length ? xs.map((c) => `「${c.item.name}」 ${c.files.slice(0, 3).join(', ')}${c.files.length > 3 ? ` 외 ${c.files.length - 3}` : ''}`).join(' · ') : null);
  const base = { reason: s.reason.trim().slice(0, 500), ...(files.length ? { files } : {}) };
  if (s.mode === 'none') return { split: { mode: 'none', ways: 1, ...base, warn: warn(cs) } };

  if (!a.projectId) return no('프로젝트가 정해져야 나눌 수 있다(겹침을 확인할 수 없다).');
  if (a.size === 'small') return no('작은 일은 쪼개지 않는다. split.mode="none" 으로 낸다.');
  const ways = s.mode === 'members' ? lanes.length : s.ways ?? 0;
  if (ways < 2) return no(s.mode === 'members' ? '독립된 갈래(lanes)가 둘 이상일 때만 나눈다.' : 'ways 에 모두 몇 갈래로 나누는지(2 이상) 적는다.');
  if (ways > cfg.maxWays) return no(`이 조직은 한 번에 ${cfg.maxWays}갈래까지 나눈다(${ways}갈래 요청). 갈래를 합치거나 after 로 순서를 둔다.`);
  if (block.length) return no(`진행 중인 일과 파일이 겹친다:\n${clashText(block)}\n→ after 로 그 일이 끝난 뒤(PR 로 반영하는 프로젝트면 until="pr_merged") 시작하게 순서를 두거나, 나누지 않는다.`);
  const cat = listRoles(store);
  const verifies = (picks: MemberPick[]) => picks.some((p) => cat.find((r) => r.key === p.role)?.verify && p.count !== 0);
  // 팀으로 나누면 갈래마다 1인이 기본(큰 일은 팀마다 독립 검토 1회). 한 팀에 여러 명이 함께 고치면 검증 역할을 둔다
  const needVerify = !!a.risk?.length || (s.mode === 'members' && bigWork(a.workType));
  if (needVerify && a.members?.length && !verifies(a.members)) return no('나누더라도 검증 역할(QA 등)은 줄이지 않는다. members 에 검증 역할을 넣는다.');

  if (s.mode === 'members') {
    if (a.workType && !bigWork(a.workType) && !a.risk?.length) return no(`「${WORK_TYPE_LABEL[a.workType]}」 은 1인이 기본이라 한 팀 안에서 쪼개지 않는다. 그 자체로 온전한 일이 둘 이상이면 mode="teams"(각각 1인 팀), 아니면 mode="none".`);
    const bad = laneClash(lanes, shared);
    if (bad) return no(bad);
    const full = roomBlock(a.room);
    if (full) return no(`${full}. 지금은 늘리지 않는다 — split.mode="none" 으로 내고 reason 에 이 이유를 적는다.`);
    const picks = a.members?.length ? a.members : [{ role: 'pm' }, { role: 'dev', count: ways }, { role: 'qa' }];
    const writers = picks.filter((p) => cat.find((r) => r.key === p.role)?.tools === 'write').reduce((n, p) => n + (p.count ?? 1), 0);
    if (writers < ways) return no(`갈래 ${ways}개에 구현 역할이 ${writers}명이다. 갈래마다 한 명씩 둔다.`);
    return { split: { mode: 'members', ways, ...base, lanes, ...(shared.length ? { shared } : {}), warn: warn(rest) }, members: picks };
  }

  // 팀 여러 개: 첫 갈래에서 묶음을 만들고, 다음 갈래는 그 묶음 id 로 잇는다
  if (!files.length) return no('files 에 이 팀이 고칠 파일·폴더를 적는다(다른 갈래와 겹치는지 확인한다).');
  if (s.group) {
    const rows = store.db.prepare("SELECT split, status FROM proposals WHERE split LIKE ? AND coalesce(org_id, ?) = ?").all(`%"group":"${s.group.replace(/[%_"]/g, '')}"%`, DEFAULT_ORG, a.org) as { split: string; status: string }[];
    if (!rows.length) return no(`나눔 묶음 ${s.group} 이(가) 없다. 첫 갈래는 group 없이 낸다.`);
    const first = parseJson<SplitView | null>(rows[0]!.split, null);
    if (first && first.ways !== ways) return no(`이 묶음은 ${first.ways}갈래로 시작했다(ways=${first.ways}).`);
    if (rows.filter((r) => r.status !== 'rejected').length >= ways) return no(`이 묶음의 갈래 ${ways}개가 이미 다 있다.`);
  } else {
    const full = roomBlock(a.room);
    const f = freeTeams(store);
    if (full || f.free < 2) return no(`${full ?? `동시에 돌 수 있는 팀 자리가 ${f.free}개뿐이다(상한 ${f.cap} · 도는 팀·대기열 ${f.busy})`}. 지금은 늘리지 않는다 — split.mode="none" 으로 내고 reason 에 이 이유를 적는다.`);
    if (ways > f.free) return no(`동시에 돌 수 있는 팀 자리가 ${f.free}개다(상한 ${f.cap} · 도는 팀·대기열 ${f.busy}). ${f.free}갈래까지만 나눈다.`);
  }
  return { split: { mode: 'teams', ways, ...base, group: s.group ?? newId('sp'), warn: warn(rest) } };
}

/** 승인 때 구성을 바꿨으면 나눔 표시도 실제에 맞춘다(개발이 1명이면 나눔이 아니다) */
export function settleSplit(store: Store, split: SplitView | null | undefined, roles: TemplateRole[]): SplitView | null {
  if (!split || split.mode !== 'members') return split ?? null;
  const cat = listRoles(store);
  const n = roles.filter((r) => r.key !== 'pm' && r.tools === 'write' && !isVerify(cat, r)).length;
  if (n >= split.ways) return split;
  if (n < 2) return { mode: 'none', ways: 1, reason: `승인할 때 구현 인원을 ${n}명으로 줄임(제안: ${split.ways}갈래 · ${split.reason})`, files: split.files };
  return { ...split, ways: n };
}

/* ---------- PM: 한 작업 폴더를 함께 쓰는 팀원의 갈래 ---------- */

export interface Lane extends SplitLane { role: string }
export interface LaneState { lanes: Lane[]; shared: string[]; /** 갈래에 없던 파일을 먼저 고친 팀원(그 파일의 주인이 된다) */ claims: Record<string, string>; at: string }
const laneKey = (team: string) => `lanes:${team}`;
export const lanesOf = (store: Store, team: string) => store.getKv<LaneState | null>(laneKey(team), null);
export function setLanes(store: Store, team: string, s: LaneState | null): void { if (s || lanesOf(store, team)) store.setKv(laneKey(team), s); }

const GIT_SHARED = /\bgit\b(?:\s+-[^\s]+(?:\s+[^\s-][^\s]*)?)*\s+(?:add|commit|stash|checkout|switch|reset|restore|rebase|merge|pull|clean|cherry-pick|revert|am|apply|rm|mv)\b/;

/**
 * 갈래를 정한 팀에서 팀원이 쓰려 할 때: 다른 갈래의 파일·공용 파일·다른 팀원이 먼저 고친 파일이면 막는다(이유).
 * 같은 작업 폴더를 쓰므로 git 으로 폴더·인덱스를 바꾸는 명령도 PM 만 한다.
 */
export function laneGuard(store: Store, team: string, role: string, path: string | null, root: string, command?: string): string | null {
  const s = lanesOf(store, team);
  if (!s || role === 'pm') return null;
  if (command !== undefined) return GIT_SHARED.test(command) ? '여러 명이 같은 작업 폴더를 함께 쓰는 중이라 git add·commit·stash·checkout·reset 등은 PM 만 한다(다른 팀원의 변경이 사라지거나 섞인다). 바꾼 파일을 보고하면 PM 이 커밋한다. 되돌리기는 Edit 로 한다.' : null;
  if (path === null) return null;
  const top = isAbsolute(path) ? realRoot(root) : root;
  const rel = relative(top, resolve(top, path));
  if (rel.startsWith('..')) return null;
  if (s.shared.some((f) => pathsOverlap(rel, f))) return `${rel} 은(는) 여러 갈래가 함께 쓰는 파일이라 PM 만 고친다. 필요한 변경을 보고에 적어라.`;
  const mine = s.lanes.filter((l) => l.role === role).some((l) => l.files.some((f) => pathsOverlap(rel, f)));
  if (mine) return null;
  const other = s.lanes.find((l) => l.role !== role && l.files.some((f) => pathsOverlap(rel, f)));
  if (other) return `${rel} 은(는) 다른 갈래 「${other.name}」(${other.role}) 의 파일이다. 고치지 말고 필요한 변경을 PM 에게 보고해라.`;
  const by = s.claims[rel.toLowerCase()];
  if (by && by !== role) return `${rel} 은(는) ${by} 이(가) 이번 일에서 먼저 고친 파일이다. 고치지 말고 필요한 변경을 PM 에게 보고해라.`;
  if (!by) store.setKv(laneKey(team), { ...s, claims: { ...s.claims, [rel.toLowerCase()]: role } });
  return null;
}

const realRoot = (p: string) => { try { return realpathSync(p); } catch { return p; } };

/** PM 의 split_work: 갈래를 정하거나(둘 이상) 나누지 않는 이유를 남긴다 */
export async function splitWork(store: Store, teamId: string, roles: TemplateRole[], a: { reason: string; lanes?: { role_key: string; name: string; files: string[] }[]; shared?: string[] }, room?: Room | null): Promise<string> {
  const team = store.getTeam(teamId)!;
  const cfg = splitCfg(store, team.org_id);
  if (!cfg.on) return '이 조직은 나누기 정책이 꺼져 있다. 평소대로 진행해라.';
  const c = store.getKv<{ split?: SplitView | null } | null>(`compose:${teamId}`, null);
  const save = (split: SplitView) => { store.setKv(`compose:${teamId}`, { ...(c ?? {}), split }); bus.changed('team'); };
  const lanes: Lane[] = (a.lanes ?? []).map((l) => ({ role: l.role_key, name: l.name.trim(), files: l.files.map((f) => f.trim()).filter(Boolean) }));
  const shared = (a.shared ?? []).map((f) => f.trim()).filter(Boolean);
  const teams = c?.split?.mode === 'teams' ? c.split : null;
  if (!lanes.length) {
    setLanes(store, teamId, null);
    // 이미 갈래를 나눠 일한 뒤 풀기만 한 것이면 나눔 기록은 그대로 둔다
    if (!teams && !(c?.split?.mode === 'members' && lanesDone(store, teamId))) save({ mode: 'none', ways: 1, reason: a.reason.trim().slice(0, 500), files: c?.split?.files });
    return '기록했다: 한 갈래로 진행한다(정해 둔 갈래가 있었으면 풀었다). 이제 누구든 어느 파일이나 고칠 수 있으니 한 번에 한 명씩 맡긴다.';
  }
  const no = (why: string) => `나누지 않았다: ${why}`;
  if (lanes.length < 2) return no('독립된 갈래가 둘 이상일 때만 나눈다. 하나면 lanes 없이 reason 만 적는다.');
  if (lanes.length > cfg.maxWays) return no(`이 조직은 한 번에 ${cfg.maxWays}갈래까지다. 끝난 뒤 다음 갈래를 이어서 맡긴다.`);
  for (const l of lanes) {
    const r = roles.find((x) => x.key === l.role);
    if (!r || r.key === 'pm' || r.tools !== 'write') return no(`${l.role} 은(는) 구현하는 팀원이 아니다(가능: ${roles.filter((x) => x.key !== 'pm' && x.tools === 'write').map((x) => x.key).join(', ') || '없음 — 필요하면 request_expand'}).`);
  }
  if (new Set(lanes.map((l) => l.role)).size !== lanes.length) return no('한 팀원에게 갈래 하나씩만 맡긴다.');
  const bad = laneClash(lanes, shared);
  if (bad) return no(bad);
  const full = roomBlock(room);
  if (full) return no(`${full}. 지금은 한 갈래씩 차례로 진행하고, reason 에 이 이유를 적어 lanes 없이 다시 부른다.`);
  const files = [...lanes.flatMap((l) => l.files), ...shared];
  const items = await workItems(store, team.project_id, teamId);
  const done = ordered(waitIds(store, teamId), items);
  const block = clashes(files, items).filter((x) => x.item.kind === 'live' && !x.item.ids.some((i) => done.has(i)));
  if (block.length) return no(`다른 팀이 고치는 파일과 겹친다:\n${clashText(block)}\n→ 겹치는 갈래는 wait_for_team 으로 그 팀 뒤로 미루고, 나머지로 다시 나누거나 한 갈래로 진행한다.`);
  setLanes(store, teamId, { lanes, shared, claims: {}, at: new Date().toISOString() });
  const view = { ways: lanes.length, reason: a.reason.trim().slice(0, 500), files, lanes: lanes.map(({ name, files: f }) => ({ name, files: f })), ...(shared.length ? { shared } : {}) };
  save(teams ? { ...teams, lanes: view.lanes, files: [...new Set([...(teams.files ?? []), ...files])] } : { mode: 'members', ...view });
  const serial = lanes.filter((l) => roles.find((r) => r.key === l.role)?.mode === 'session');
  return `갈래 ${lanes.length}개를 정했다. ${serial.length > 1 ? `독립 세션 팀원(${serial.map((l) => l.role).join(', ')})은 delegate 가 한 번에 하나씩 도는 점을 감안해라. ` : '한 응답에서 Agent 를 갈래 수만큼 함께 불러 동시에 맡긴다. '}각자 자기 갈래 파일만 고칠 수 있고 공용 파일과 git 은 너만 한다. 각자 바뀐 범위 시험만 돌리게 하고, 모두 끝나면 split_work(lanes 없이)로 푼 뒤 공용 파일을 고치고, 전체 검사는 CI 에서 한 번(CI 가 없으면 네가 한 번) 돌리고 검증을 맡겨라.`;
}
const lanesDone = (store: Store, teamId: string) => !!store.getKv<{ split?: SplitView | null } | null>(`compose:${teamId}`, null)?.split?.lanes?.length;

/* ---------- 지시문(정책이 켜진 조직에만 덧붙는다) ---------- */

export function splitPoNote(cfg: SplitCfg): string {
  if (!cfg.on) return '';
  return `\n\n## 나누기 정책(이 조직: 켬 · 최대 ${cfg.maxWays}갈래)
나눌 수 있는 일은 나눠서 동시에 진행한다. 팀을 제안할 때마다 먼저 독립된 갈래가 둘 이상인지 판단하고 propose_team 의 split 에 적는다(카드에 「나눔: N갈래 · 이유」 또는 「나누지 않음 · 이유」로 보인다).
- 독립된 갈래 = 서로의 결과를 기다리지 않고, 고치는 파일이 겹치지 않고, 따로 검사할 수 있다. 하나라도 아니면 나누지 않거나 after 로 순서를 둔다.
- 작업 종류 기준이 먼저다: 모든 종류의 기본은 1인이다. 지시 하나에 서로 독립된 기능·온전한 일이 둘 이상이면 한 팀을 키우지 말고 각각 1인 팀(mode="teams")으로 나눈다. ui·simple·modify 는 한 팀 안에서 쪼개지 않는다.
- mode="members": 따로 반영할 수 없는 한 기능(major·new) 안에서 파일이 겹치지 않는 독립 갈래가 둘 이상일 때만. 한 팀에 개발을 갈래 수만큼 두고 같은 작업 폴더에서 함께 일한다(lanes 에 갈래마다 파일·폴더). mode="teams": 따로 반영해도 되는 일. 갈래마다 propose_team 을 부르고 첫 결과로 받은 group 을 다음 갈래에 넣는다.
- 먼저 check_overlap 으로 고칠 파일이 진행 중인 팀(커밋 안 한 변경·브랜치 포함)·승인 전 제안과 겹치는지 본다. 공용 타입·DB 마이그레이션·번역·패키지 파일은 자주 겹친다: 한 갈래에 몰거나, 한 팀 안에서는 shared 로 빼 PM 만 고치게 하거나, 공용 부분을 먼저 하는 팀을 두고 나머지는 after 로 기다리게 한다. 마이그레이션은 파일이 달라도 동시에 만들지 않는다.
- 진행 중인 팀에 일을 더할 때(send_to_team)도 같다: 그 팀 일과 독립이면 새 팀으로, 같은 파일이면 그 팀에. 그 팀 안에서 나눌 수 있으면 expand_team 으로 개발을 더한다.
- 자원 여유가 없다고 거절되면 늘리지 않고 mode="none" 에 그 이유를 적는다. 검증 역할(QA·리뷰)·위험 영역 규칙·승인 절차는 그대로다.`;
}

export function splitPmNote(cfg: SplitCfg, roles: TemplateRole[], split: SplitView | null | undefined): string {
  if (!cfg.on) return '';
  const writers = roles.filter((r) => r.key !== 'pm' && r.tools === 'write');
  const plan = split?.lanes?.length ? `\n- 총괄이 제안한 갈래(코드를 보고 고쳐도 된다): ${split.lanes.map((l) => `${l.name}(${l.files.join(', ')})`).join(' / ')}${split.shared?.length ? ` · 공용(PM 만): ${split.shared.join(', ')}` : ''}` : split?.mode === 'teams' ? `\n- 이 팀은 ${split.ways}갈래로 나눈 일 가운데 하나다. 맡은 파일(${(split.files ?? []).join(', ')}) 밖은 다른 팀이 고칠 수 있으니 꼭 필요할 때만 고친다.` : '';
  const head = `\n\n## 나누기 정책(이 조직: 켬 · 최대 ${cfg.maxWays}갈래)`;
  if (!roles.some((r) => r.key !== 'pm')) return `${head}\n- 이 팀은 1인이다. 작은 일은 쪼개지 않는다. 서로 기다리지 않고 파일도 겹치지 않는 큰 갈래가 둘 이상으로 드러나면 request_expand 에 갈래와 파일을 적어 요청한다.${plan}`;
  if (writers.length < 2) return `${head}\n- 구현 팀원이 ${writers.length}명이라 한 갈래로 진행한다. 독립된 큰 갈래가 둘 이상 남아 있으면 request_expand(members=더한 뒤 전체 구성)에 갈래와 파일을 적어 요청하고 하던 일을 계속한다.${plan}`;
  return `${head}
- 계획을 세운 뒤 구현을 맡기기 전에 mcp__hivelane__split_work 를 꼭 부른다. 서로 기다리지 않고 파일이 겹치지 않는 갈래가 둘 이상이면 lanes(팀원마다 갈래 하나와 파일·폴더), 아니면 lanes 없이 이유만 적는다. 억지로 쪼개지 않는다.
- 모두 같은 작업 폴더를 쓴다. 그래서 갈래를 정하면 남의 갈래 파일 쓰기와 팀원의 git 명령을 플랫폼이 막는다. Bash 로 파일을 고치는 것(sed -i·코드 생성·전체 포맷)까지는 막지 못하니 맡길 때 자기 파일에만 쓰라고 적는다.
- 공용 타입·DB 마이그레이션·번역·패키지 파일은 shared 로 빼 네가 고친다. 갈래들이 먼저 필요로 하는 것(타입·인터페이스)은 맡기기 전에, 나머지(번역 등)는 모두 끝난 뒤에 고친다.
- 한 응답에서 Agent 를 갈래 수만큼 함께 부르면 동시에 돈다. 팀원은 바뀐 범위의 시험만 돌리고, 전체 검사는 합친 뒤 CI 에서 한 번(CI 가 없으면 네가 한 번) 돌린다. 검증은 평소대로 맡기되 이미 통과한 검사의 결과를 넘겨 다시 돌리지 않게 한다.
- 갈래가 끝나면 split_work 를 lanes 없이 불러 푼다(결함을 고칠 때 파일 제한이 걸리지 않게).${plan}`;
}
