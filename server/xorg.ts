/**
 * 조직 간 요청의 자동 회신(플랫폼 기능 — 총괄이 따로 배우지 않아도 된다).
 * 1) 다른 조직에서 전달된 요청(forward)을 받은 총괄이 만든 할 일에 「누가 맡긴 요청인지」를 적는다(todos.fromOrg). 연결은 팀이 아니라 할 일에 있다.
 * 2) 팀이 그 할 일을 끝냈다고(실패했다고) 보고하면 요청한 조직 총괄에게 결과를 한 번 보낸다(xorg_reply 사건, 사용자 승인 없음). 같은 팀의 다른 일은 가지 않는다.
 * 3) 서버 자신의 저장소를 고친 일이라 재시작해야 반영되면 「재시작 대기」 목록에 넣고, 재시작 때 「반영됨」을 보낸다.
 */
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { st } from './i18n.ts';
import { logger } from './log.ts';
import type { Store, TeamRow } from './store.ts';
import { askTitle, titleOf, todosOf, type OrgRequest } from './todos.ts';
import { nowIso, parseJson, truncate } from './util.ts';

const log = logger('xorg');

export interface PendingDeploy { to: string; to_name: string; team_id: string; team_name: string; asked: string; sha: string | null; at: string; todo?: number[] }
/** 서버가 돌고 있는 저장소(소스 설치일 때)와 시작할 때의 커밋 */
export interface SelfRepo { root: string; runningSha: string }

const PENDING = 'xorg:pending_restart';

const git = (root: string, args: string[]): string | null => {
  const r = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', timeout: 10_000 });
  return r.status === 0 ? r.stdout.trim() : null;
};
const real = (p: string) => { try { return realpathSync(p); } catch { return p; } };

/** 요청 하나의 결과를 요청한 조직 총괄에게 보낸다. 서버 자신의 저장소를 고친 일이면 반영(재시작) 여부도 */
function send(store: Store, link: OrgRequest, by: { org: string; team: TeamRow | null }, r: { status: 'done' | 'failed'; answer: string }, self?: SelfRepo | null): boolean {
  const { team } = by;
  if (!store.getOrg(link.from)) return false;
  let deploy = '';
  let pending = false;
  let head: string | null = null;
  const project = team ? store.getProject(team.project_id) : null;
  if (self && project && real(project.path) === real(self.root)) {
    head = git(self.root, ['rev-parse', 'HEAD']);
    pending = !!head && head !== self.runningSha;
    deploy = pending ? st('재시작 대기 — 일하는 팀이 없을 때 서버가 다시 시작하면 반영되고, 그때 「반영됨」을 다시 알립니다') : st('반영됨(지금 서버가 이 코드로 돌고 있음)');
  }
  const todo = link.todo?.length ? { todo: link.todo } : {};
  const asked = truncate(link.asked, 300);
  const teamName = team?.name ?? st('총괄');
  store.addPoEvent('xorg_reply', null, {
    from: by.org, from_name: store.getOrg(by.org)?.name ?? '', team_id: team?.id ?? null, team_name: teamName, status: r.status,
    asked, answer: truncate(r.answer, 2500), deploy, head: head?.slice(0, 7) ?? null, ...todo,
  }, link.from);
  if (link.todo?.length) todosOf(store).xorgReply(link.from, link.todo, r.status, r.answer, pending);
  const toName = store.getOrg(link.from)?.name ?? link.from_name;
  store.addChat({ role: 'event', body: st('↩ 「{org}」 총괄에게 요청 결과를 자동 회신 · {team}{deploy}', { org: toName, team: teamName, deploy: deploy ? ` · ${deploy}` : '' }), team_id: team?.id ?? null, tone: 'info', org_id: by.org });
  if (pending && team) {
    const list = store.getKv<PendingDeploy[]>(PENDING, []);
    list.push({ to: link.from, to_name: toName, team_id: team.id, team_name: team.name, asked, sha: head, at: nowIso(), ...todo });
    store.setKv(PENDING, list);
  }
  log.info(`조직 간 회신: ${team?.id ?? by.org} → ${link.from}${pending ? ' (재시작 대기)' : ''}`);
  return true;
}

/**
 * 팀 보고 → 이번에 끝난(실패한) 할 일 가운데 다른 조직이 맡긴 것만 그 조직에 회신한다. 끝난 것은 다시 회신하지 않고, 실패한 것은 다시 시켜 끝나면 또 회신한다.
 * only = 이 보고가 요청받은 일뿐이라 이 조직 총괄은 기록만 한다. 자기 일이 섞였으면 false 이고, 총괄이 나머지를 사용자에게 알린다.
 */
export function replyToRequesters(store: Store, team: TeamRow, r: { summary: string }, ended: { done: number[]; failed: number[] }, o: { ownAsk?: boolean; self?: SelfRepo | null } = {}): { only: boolean; replied: string[] } {
  const td = todosOf(store);
  const org = team.org_id ?? 'o-default';
  const groups = new Map<string, { link: OrgRequest; status: 'done' | 'failed'; ids: number[] }>();
  let own = !!o.ownAsk;
  for (const status of ['done', 'failed'] as const) for (const id of ended[status]) {
    const link = td.owed(id);
    if (!link || link.own) own = true;
    if (!link) continue;
    const key = `${status}:${link.from}:${link.req ?? link.at}`;
    const g = groups.get(key) ?? { link, status, ids: [] };
    g.ids.push(id);
    groups.set(key, g);
  }
  const name = (id: number) => `#${id} ${td.get(org, id)?.title ?? ''}`.trim();
  const mixed = own || groups.size > 1;
  const replied: string[] = [];
  for (const g of groups.values()) {
    const titles = g.ids.map(name).join(' · ');
    // 한 보고에 다른 일도 들어 있으면 어느 것이 요청한 일인지 밝힌다
    const answer = mixed ? `(${st('이 보고에는 다른 일도 들어 있습니다. 요청한 일: {what}', { what: titles })})\n${r.summary}` : r.summary;
    if (!send(store, g.link, { org, team }, { status: g.status, answer }, o.self)) { own = true; continue; }
    if (g.status === 'done') td.replied(g.ids);
    replied.push(`${titles} → ${store.getOrg(g.link.from)?.name ?? g.link.from_name}`);
  }
  return { only: replied.length > 0 && !own, replied };
}

/** 팀 보고 없이 끝났거나 취소된 요청(총괄·사용자가 직접 정리한 것)도 요청한 조직에 알린다(엔진 주기) */
export function flushReplies(store: Store, self?: SelfRepo | null): number {
  const td = todosOf(store);
  let n = 0;
  for (const t of td.owedDone()) {
    const r = t.state === 'cancelled' ? { status: 'failed' as const, answer: st('하지 않기로 했습니다(취소): {title}{why}', { title: t.title, why: t.why ? ` · ${t.why}` : '' }) } : { status: 'done' as const, answer: t.result || st('끝냈습니다: {title}', { title: t.title }) };
    if (send(store, td.owed(t.id)!, { org: t.org_id, team: store.getTeam(t.team_id) ?? null }, r, self)) n++;
    td.replied([t.id]);
  }
  return n;
}

/**
 * 1.10.0 까지는 회신 연결이 팀에 붙어 있어, 한 번 이어지면 그 팀의 다른 결과까지 계속 갔다. 새 버전이 처음 시작할 때 한 번 정리한다:
 * 이미 회신한 연결은 끊고, 아직 안 한 것은 그 팀의 할 일로 바꿔 결과가 한 번 가게 한다. 요청과 상관없이 붙은 할 일 표시는 뗀다.
 */
export function migrateLinks(store: Store): void {
  const DONE = 'xorg:by_todo';
  if (store.getKv<boolean>(DONE, false)) return;
  const td = todosOf(store);
  type Old = { from: string; from_name: string; asked: string; at: string; todo?: number[] };
  const olds = (prefix: string) => (store.db.prepare('SELECT key, value FROM settings WHERE substr(key, 1, ?) = ?').all(prefix.length, prefix) as { key: string; value: string }[])
    .map((r) => ({ key: r.key, id: r.key.slice(prefix.length), link: parseJson<Old | null>(r.value, null) })).filter((x) => !!x.link?.from);
  const sentTo = (org: string, teamId: string | null, since: string) => (store.db.prepare("SELECT payload FROM po_events WHERE type = 'xorg_reply' AND org_id = ? AND created_at >= ?").all(org, since) as { payload: string }[])
    .map((e) => parseJson<{ kind?: string; team_id?: string; asked?: string }>(e.payload, {})).filter((p) => p.kind !== 'deployed' && p.team_id === teamId);
  store.db.transaction(() => {
    let cut = 0, kept = 0, untagged = 0;
    // 할 일 표시: 팀·총괄이 스스로 찾은 것과 요청보다 먼저 있던 것은 요청이 아니다
    for (const t of store.db.prepare("SELECT t.* FROM todos t WHERE EXISTS (SELECT 1 FROM todo_links l WHERE l.todo_id = t.id AND l.kind = 'xorg' AND l.ref LIKE 'from:%')").all() as { id: number; kind: string; created_at: string; state: string; team_id: string | null; sent_at: string | null }[]) {
      const link = td.owed(t.id);
      if (!link) continue;
      if (t.kind !== 'order' || t.created_at < link.at) { td.clearOrigin(t.id); untagged++; }
      // 이미 끝난 것은 회신 기록이 지워졌어도(보관 기간) 다시 보내지 않는다
      else if (['done', 'cancelled'].includes(t.state) || (t.state === 'check' && sentTo(link.from, t.team_id, t.sent_at ?? link.at).length)) td.replied([t.id]);
    }
    for (const { key, id, link } of olds('xorg:team:')) {
      store.setKv(key, null);
      const l = link!;
      const team = store.getTeam(id);
      const sent = sentTo(l.from, id, l.at).some((p) => p.asked === truncate(l.asked, 300));
      const covered = td.ofTeam(id, ['ready', 'sent', 'doing', 'check', 'ask', 'done', 'cancelled']).some((t) => { const o = td.originOf(t.id); return o?.from === l.from && o.at === l.at; });
      // 쉬는 직속 팀은 그 일을 이미 답했다(예전에는 report 없이 답하면 연결이 그대로 남았다)
      const rested = team?.lifetime === 'standing' && team.state === 'idle';
      if (!team || rested || ['done', 'failed', 'archived'].includes(team.state) || sent || covered || !store.getOrg(l.from)) { cut++; continue; }
      const t = td.add(team.org_id ?? 'o-default', { title: askTitle(l.asked), team_id: id, state: 'sent' }, '엔진');
      td.fromOrg(t.id, l);
      kept++;
    }
    for (const { key, id, link } of olds('xorg:proposal:')) {
      store.setKv(key, null);
      const p = store.getProposal(id);
      if (p?.status !== 'pending' || td.linked('proposal', id).some((t) => td.owed(t.id))) continue;
      const t = td.add(p.org_id ?? 'o-default', { title: titleOf(p.title) }, '엔진');
      td.fromOrg(t.id, link!);
      td.link(t.id, 'proposal', id);
    }
    store.setKv(DONE, true);
    if (cut || kept || untagged) log.info(`예전 조직 간 연결 정리: 끊음 ${cut} · 할 일로 남김 ${kept} · 잘못 붙은 표시 뗌 ${untagged}`);
  })();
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
