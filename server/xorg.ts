/**
 * 조직 간 요청의 자동 회신(플랫폼 기능 — 총괄이 따로 배우지 않아도 된다).
 * 1) 다른 조직에서 전달된 요청(forward)을 받은 총괄이 그 턴에 팀에 맡기면(send_to_team · propose_team → 승인된 팀 · create_standing_team)
 *    그 팀(제안)에 「요청 원 조직」을 이어 둔다.
 * 2) 그 팀이 답하거나 완료를 보고하면 요청 원 조직 총괄에게 결과를 자동으로 보낸다(xorg_reply 사건, 사용자 승인 없음).
 * 3) 서버 자신의 저장소를 고친 일이라 재시작해야 반영되면 「재시작 대기」 목록에 넣고, 재시작 때 「반영됨」을 보낸다.
 */
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { st } from './i18n.ts';
import { logger } from './log.ts';
import type { Store, TeamRow } from './store.ts';
import { todosOf } from './todos.ts';
import { truncate } from './util.ts';

const log = logger('xorg');

/** todo = 요청한 조직의 할 일 번호(결과가 그 할 일로 돌아간다) */
export interface XorgLink { from: string; from_name: string; asked: string; at: string; todo?: number[] }
export interface PendingDeploy { to: string; to_name: string; team_id: string; team_name: string; asked: string; sha: string | null; at: string; todo?: number[] }
/** 서버가 돌고 있는 저장소(소스 설치일 때)와 시작할 때의 커밋 */
export interface SelfRepo { root: string; runningSha: string }

const teamKey = (id: string) => `xorg:team:${id}`;
const propKey = (id: string) => `xorg:proposal:${id}`;
const PENDING = 'xorg:pending_restart';

export function linkTeam(store: Store, teamId: string, link: XorgLink): void { store.setKv(teamKey(teamId), link); }
/** 회신 연결 끊기(끝난 팀을 이 조직 일로 다시 살릴 때 — 예전 요청 조직에 새 결과가 가지 않게) */
export function unlinkTeam(store: Store, teamId: string): void { store.setKv(teamKey(teamId), null); }
export function linkProposal(store: Store, proposalId: string, link: XorgLink): void { store.setKv(propKey(proposalId), link); }
export function teamLink(store: Store, teamId: string): XorgLink | null { return store.getKv<XorgLink | null>(teamKey(teamId), null); }
/** 승인된 제안 → 만들어진 팀으로 연결을 옮긴다 */
export function moveProposalLink(store: Store, proposalId: string, teamId: string): void {
  const l = store.getKv<XorgLink | null>(propKey(proposalId), null);
  if (!l) return;
  linkTeam(store, teamId, l);
  store.setKv(propKey(proposalId), null);
}

const git = (root: string, args: string[]): string | null => {
  const r = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', timeout: 10_000 });
  return r.status === 0 ? r.stdout.trim() : null;
};
const real = (p: string) => { try { return realpathSync(p); } catch { return p; } };

/** 팀 답변·완료 보고 → 요청 원 조직 총괄에게 자동 회신. 서버 자신의 저장소를 고친 일이면 반영(재시작) 여부도 */
export function replyToRequester(store: Store, team: TeamRow, r: { status: string; summary: string }, self?: SelfRepo | null): boolean {
  const link = teamLink(store, team.id);
  if (!link || !store.getOrg(link.from)) return false;
  const fromOrg = store.getOrg(team.org_id ?? 'o-default');
  let deploy = '';
  let pending = false;
  let head: string | null = null;
  const project = store.getProject(team.project_id);
  if (self && project && real(project.path) === real(self.root)) {
    head = git(self.root, ['rev-parse', 'HEAD']);
    pending = !!head && head !== self.runningSha;
    deploy = pending ? st('재시작 대기 — 일하는 팀이 없을 때 서버가 다시 시작하면 반영되고, 그때 「반영됨」을 다시 알립니다') : st('반영됨(지금 서버가 이 코드로 돌고 있음)');
  }
  store.addPoEvent('xorg_reply', null, {
    from: team.org_id, from_name: fromOrg?.name ?? '', team_id: team.id, team_name: team.name, status: r.status,
    asked: truncate(link.asked, 300), answer: truncate(r.summary, 2500), deploy, head: head?.slice(0, 7) ?? null, ...(link.todo?.length ? { todo: link.todo } : {}),
  }, link.from);
  if (link.todo?.length) todosOf(store).xorgReply(link.from, link.todo, r.status === 'failed' ? 'failed' : 'done', r.summary, pending);
  const toName = store.getOrg(link.from)?.name ?? link.from_name;
  store.addChat({ role: 'event', body: st('↩ 「{org}」 총괄에게 요청 결과를 자동 회신 · {team}{deploy}', { org: toName, team: team.name, deploy: deploy ? ` · ${deploy}` : '' }), team_id: team.id, tone: 'info', org_id: team.org_id });
  if (pending) {
    const list = store.getKv<PendingDeploy[]>(PENDING, []);
    list.push({ to: link.from, to_name: toName, team_id: team.id, team_name: team.name, asked: truncate(link.asked, 300), sha: head, at: new Date().toISOString(), ...(link.todo?.length ? { todo: link.todo } : {}) });
    store.setKv(PENDING, list);
  }
  // 직속 팀은 계속 다른 일을 받으니 한 번 회신하면 연결을 끊는다(업무 팀은 추가 지시 결과도 회신)
  if (team.lifetime === 'standing') store.setKv(teamKey(team.id), null);
  log.info(`조직 간 회신: ${team.id} → ${link.from}${pending ? ' (재시작 대기)' : ''}`);
  return true;
}

/** 서버가 다시 시작했을 때: 재시작을 기다리던 회신에 「반영됨」을 보낸다 */
export function flushPendingDeploys(store: Store, runningSha: string | null): number {
  const list = store.getKv<PendingDeploy[]>(PENDING, []);
  if (!list.length) return 0;
  const sha = runningSha?.slice(0, 7) ?? '';
  for (const p of list) {
    if (!store.getOrg(p.to)) continue;
    const team = store.getTeam(p.team_id);
    store.addPoEvent('xorg_reply', null, {
      kind: 'deployed', from: team?.org_id ?? null, from_name: store.getOrg(team?.org_id)?.name ?? '', team_id: p.team_id, team_name: p.team_name,
      asked: p.asked, answer: st('서버가 다시 시작해 반영됐습니다(지금 실행 중인 커밋 {sha}).', { sha }), deploy: st('반영됨'), head: sha, ...(p.todo?.length ? { todo: p.todo } : {}),
    }, p.to);
    if (p.todo?.length) todosOf(store).xorgDeployed(p.to, p.todo);
    store.addChat({ role: 'event', body: st('↩ 「{org}」 총괄에게 반영됨 알림 · {team} · {sha}', { org: p.to_name, team: p.team_name, sha }), team_id: p.team_id, tone: 'good', org_id: team?.org_id ?? null });
  }
  store.setKv(PENDING, []);
  log.info(`재시작 뒤 반영됨 회신 ${list.length}건`);
  return list.length;
}

/** 소스 설치 서버의 지금 커밋 */
export function headOf(root: string): string | null { return git(root, ['rev-parse', 'HEAD']); }
