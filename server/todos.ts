/**
 * 할 일 — 사용자의 지시, 총괄·팀이 스스로 정한 것, 결함을 한 목록에서 끝까지 따라간다.
 * - 번호(#12)는 표의 id. 조직은 todos.org_id 하나로 가르고, 링크·기록은 늘 todos 를 거쳐 읽는다.
 * - 원문은 복사하지 않고 링크만 둔다. 제목·이유·결과는 저장 전에 비밀값을 가린다.
 * - 총괄이 기록을 빠뜨려도: 보낼 때 자동 기록 · 팀 보고로 상태 바꿈 · 안 만든 메시지를 보여 줌.
 */
import { redactSecrets } from '../shared/stepTitle.ts';
import type { PrView, TodoBasis, TodoCounts, TodoDetail, TodoKind, TodoList, TodoState, TodoView } from '../shared/types.ts';
import { bus } from './bus.ts';
import { st } from './i18n.ts';
import { DEFAULT_ORG, type Store } from './store.ts';
import { nowIso, parseJson, truncate } from './util.ts';

export interface TodoRow {
  id: number; org_id: string; kind: TodoKind; basis: TodoBasis | null; title: string; how: string; why: string; brief: string; area: string; options: string | null;
  team_id: string | null; state: TodoState; pos: number; urgent: number; hold: number; auto: number; result: string; evidence: string | null; ack: number;
  dev_at: string | null; prod_at: string | null; prod_left: number; by: string; gone: number; ext_key: string | null; asked: number;
  created_at: string; updated_at: string; sent_at: string | null; started_at: string | null; done_at: string | null;
}
/** chat·msg = 출처(총괄 대화·팀 채널) · sent = 팀에 보낸 메시지 · report = 팀 보고 · pr · watch · proposal · xorg */
export type LinkKind = 'chat' | 'msg' | 'sent' | 'report' | 'pr' | 'watch' | 'proposal' | 'xorg';
export interface TodoInput {
  title: string; kind?: TodoKind; basis?: TodoBasis | null; how?: string; why?: string; brief?: string; area?: string; options?: string[]; team_id?: string | null;
  state?: TodoState; urgent?: boolean; hold?: boolean; auto?: boolean; result?: string; evidence?: string | null; messages?: number[]; ext_key?: string | null; at?: string;
}
/** 팀에 보내는 도구가 함께 받는 것: 기존 번호 · 새 항목 · 해당 없음 */
export interface TodoArg { ids?: number[]; add?: { title: string; why?: string; kind?: TodoKind; basis?: TodoBasis; area?: string; messages?: number[]; request?: number }[]; none?: string; request?: number }
/** 다른 조직이 맡긴 요청 하나. req = 전달 사건 번호(요청 번호) · todo = 요청한 조직의 할 일 번호 */
export interface OrgRequest { from: string; from_name: string; asked: string; at: string; todo?: number[]; req?: number }
/** 할 일에 붙은 요청 표시. own = 이 조직이 원래 하려던 일이기도 함 · replied = 결과를 회신한 시각 */
export type OrgOrigin = OrgRequest & { own?: boolean; replied?: string };
type Patch = Partial<Pick<TodoRow, 'kind' | 'basis' | 'title' | 'how' | 'why' | 'brief' | 'area' | 'options' | 'team_id' | 'state' | 'pos' | 'urgent' | 'hold' | 'auto' | 'result' | 'evidence' | 'ack' | 'dev_at' | 'prod_at' | 'prod_left' | 'asked' | 'sent_at' | 'started_at' | 'done_at'>>;

export const TODO_GONE = '(삭제된 지시)';
export const STATE_KO: Record<TodoState, string> = { ready: '보낼 것', sent: '보냄', doing: '하는 중', check: '확인 중', ask: '답 필요', done: '끝남', cancelled: '취소' };
export const OPEN: TodoState[] = ['ready', 'sent', 'doing', 'check', 'ask'];
const AT_TEAM = "('sent','doing')";
const marks = (n: number) => Array(n).fill('?').join(',');
const clean = (s: string | null | undefined, max: number) => truncate(redactSecrets((s ?? '').trim()), max);
/** 글에서 제목으로 쓸 첫 줄(인용·마크다운 기호를 걷고) */
export function titleOf(text: string): string {
  const all = text.split('\n');
  // 인용한 글이 아니라 사용자가 새로 쓴 말에서
  const own = all.filter((l) => !/^\s*>/.test(l) && l.trim());
  const lines = (own.length ? own : all).map((l) => l.replace(/^\s*(?:[-*#>]+|\d+[.)])\s*/, '').replace(/[*`]/g, '').trim()).filter(Boolean);
  const body = lines.filter((l) => !/^(?:인용|Quote)\(#/.test(l));
  return clean((body[0] ?? lines[0] ?? '').replace(/^\[?총괄 지시:?\s*/, '').replace(/^\[+/, ''), 90) || st('제목 없음');
}
/** 전달받은 요청의 제목(앞의 「[사용자 지시]」 같은 꼬리표를 떼고) */
export const askTitle = (text: string) => titleOf(text.replace(/^\s*\[[^\]\n]{1,30}\]\s*/, '') || text);
/** 보고 글의 결론 한 줄 */
export const resultOf = (text: string) => clean(titleOf(text).replace(/^결론\s*[:：]\s*/, ''), 300);
/** 두 글이 얼마나 겹치나(두 글자 조각) — 여러 메시지 가운데 어느 것에서 나온 할 일인지 고를 때 */
function overlap(a: string, b: string): number {
  const grams = (s: string) => { const t = s.replace(/\s+/g, ''); const o = new Set<string>(); for (let i = 0; i < t.length - 1; i++) o.add(t.slice(i, i + 2)); return o; };
  const x = grams(a), y = grams(b);
  let n = 0;
  for (const g of x) if (y.has(g)) n++;
  return x.size ? n / x.size : 0;
}

export class Todos {
  /** 병합된 PR 인지 확인할 때(서버 조립에서 넣는다) */
  prs: () => PrView[] = () => [];
  private revs = new Map<string, number>();
  private readonly boot = Date.now().toString(36);

  constructor(private readonly store: Store) {
    // 이 기능이 생기기 전 메시지는 「안 만든 메시지」로 세지 않는다
    if (store.getKv<number | null>('todos:from', null) == null) store.setKv('todos:from', (this.db.prepare('SELECT coalesce(max(id), 0) m FROM po_chat').get() as { m: number }).m);
  }
  private get db() { return this.store.db; }
  private touch(org: string): void { this.revs.set(org, (this.revs.get(org) ?? 0) + 1); bus.changed('todo'); }

  /* ---------- 읽기 ---------- */
  get(org: string, id: number): TodoRow | null { return (this.db.prepare('SELECT * FROM todos WHERE id = ? AND org_id = ?').get(id, org) as TodoRow | undefined) ?? null; }
  private rows(org: string, where: string, ...a: unknown[]): TodoRow[] { return this.db.prepare(`SELECT * FROM todos WHERE org_id = ? AND ${where}`).all(org, ...a) as TodoRow[]; }
  ready(org: string): TodoRow[] { return this.rows(org, "state = 'ready' ORDER BY pos, id"); }
  ofTeam(teamId: string, states: TodoState[]): TodoRow[] { return this.db.prepare(`SELECT * FROM todos WHERE team_id = ? AND state IN (${marks(states.length)}) ORDER BY id`).all(teamId, ...states) as TodoRow[]; }
  links(id: number, kind?: LinkKind): { kind: LinkKind; ref: string; note: string }[] {
    return this.db.prepare(`SELECT kind, ref, note FROM todo_links WHERE todo_id = ?${kind ? ' AND kind = ?' : ''} ORDER BY id`).all(...(kind ? [id, kind] : [id])) as { kind: LinkKind; ref: string; note: string }[];
  }
  linked(kind: LinkKind, ref: string): TodoRow[] { return this.db.prepare('SELECT t.* FROM todos t JOIN todo_links l ON l.todo_id = t.id WHERE l.kind = ? AND l.ref = ? ORDER BY t.id').all(kind, ref) as TodoRow[]; }

  /** 팀 계획에서 이 할 일에 이어진 단계 */
  stepsOf(t: Pick<TodoRow, 'id' | 'team_id' | 'state'>): { text: string; done: boolean; now: boolean }[] {
    if (!t.team_id || !['sent', 'doing', 'check'].includes(t.state)) return [];
    const all = this.db.prepare('SELECT text, done, todo_ids FROM checklist WHERE team_id = ? ORDER BY idx').all(t.team_id) as { text: string; done: number; todo_ids: string | null }[];
    const now = all.findIndex((x) => !x.done);
    return all.map((x, i) => ({ text: x.text, done: !!x.done, now: i === now, mine: parseJson<number[]>(x.todo_ids, []).includes(t.id) })).filter((x) => x.mine).map(({ mine: _m, ...x }) => x);
  }

  /** 결과가 마지막으로 보낸 뒤에 적힌 것이 아니다(1.10.0 까지는 다시 보내도 지난 결과를 비우지 않았다) */
  private oldResult(id: number): boolean {
    const last = (what: string) => (this.db.prepare(`SELECT max(id) n FROM todo_log WHERE todo_id = ? AND what IN (${what})`).get(id) as { n: number | null }).n ?? 0;
    return last("'팀에 보냄', '다른 조직에 전달'") > last("'고침', '팀 완료 보고', '회신 받음'");
  }

  private views(rows: TodoRow[]): TodoView[] {
    if (!rows.length) return [];
    const by = new Map<number, { kind: LinkKind; ref: string; note: string }[]>();
    for (let i = 0; i < rows.length; i += 400) {
      const part = rows.slice(i, i + 400);
      for (const l of this.db.prepare(`SELECT todo_id, kind, ref, note FROM todo_links WHERE todo_id IN (${marks(part.length)}) ORDER BY id`).all(...part.map((r) => r.id)) as { todo_id: number; kind: LinkKind; ref: string; note: string }[]) by.set(l.todo_id, [...(by.get(l.todo_id) ?? []), l]);
    }
    const names = new Map<string, string | null>();
    const name = (id: string | null) => { if (!id) return null; if (!names.has(id)) names.set(id, this.store.getTeam(id)?.name ?? null); return names.get(id)!; };
    // 취소됐거나 사라진 감시는 「배포 중」으로 보지 않는다
    const live = new Set(this.store.getKv<{ id: string; status: string }[]>('watches', []).filter((w) => w.status === 'running').map((w) => w.id));
    return rows.map((r) => {
      const ls = by.get(r.id) ?? [];
      const steps = this.stepsOf(r);
      const watching = (env: string) => ['sent', 'doing', 'check'].includes(r.state) && ls.some((l) => l.kind === 'watch' && live.has(l.ref) && l.note === `running|${env}`);
      return {
        id: r.id, kind: r.kind, basis: r.basis, title: r.title, how: r.how, why: r.why, area: r.area, options: parseJson<string[]>(r.options, []), team_id: r.team_id, team_name: name(r.team_id), state: r.state, urgent: !!r.urgent,
        hold: !!r.hold, auto: !!r.auto, result: r.result, ack: r.ack, dev_at: r.dev_at, prod_at: r.prod_at, prod_left: r.state === 'check' && !!r.prod_left, by: r.by,
        old_result: ['sent', 'doing'].includes(r.state) && !!r.result && this.oldResult(r.id),
        now: r.state === 'check' && r.evidence === 'restart' ? 'restart' : watching('prod') ? 'prod_deploy' : watching('dev') ? 'dev_deploy' : null,
        gone: !!r.gone, created_at: r.created_at, updated_at: r.updated_at, sent_at: r.sent_at, done_at: r.done_at,
        chat_ids: ls.filter((l) => l.kind === 'chat').map((l) => Number(l.ref)),
        prs: ls.filter((l) => l.kind === 'pr').map((l) => { const p = this.prs().find((x) => x.url === l.ref); return { url: l.ref, label: `#${l.ref.split('/').pop()}`, state: p?.state ?? l.note }; }),
        proposal: r.state === 'ready' && ls.some((l) => l.kind === 'proposal' && this.store.getProposal(l.ref)?.status === 'pending'),
        steps: steps.length ? { done: steps.filter((s) => s.done).length, total: steps.length, now: steps.find((s) => s.now)?.text ?? null } : null,
      };
    });
  }
  view(org: string, id: number): TodoView | null { const r = this.get(org, id); return r ? this.views([r])[0]! : null; }

  list(org: string, o: { q?: string; doneLimit?: number } = {}): TodoList {
    // 「시작 전」은 보내는 순서(ready())와 똑같이: 순서값이 같으면 번호순
    const order = "CASE state WHEN 'ready' THEN pos ELSE 0 END, CASE state WHEN 'ready' THEN id ELSE 0 END, coalesce(done_at, updated_at) DESC, id DESC";
    const lim = o.doneLimit ?? 200;
    const q = o.q?.trim();
    const like = `%${(q ?? '').replace(/^#/, '').replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    const match = q ? "AND (title LIKE ? ESCAPE '\\' OR area LIKE ? ESCAPE '\\' OR how LIKE ? ESCAPE '\\' OR why LIKE ? ESCAPE '\\' OR result LIKE ? ESCAPE '\\' OR CAST(id AS TEXT) = ? OR team_id IN (SELECT id FROM teams WHERE name LIKE ? ESCAPE '\\'))" : '';
    const args = q ? [like, like, like, like, like, q.replace(/^#/, ''), like] : [];
    const open = this.rows(org, `state NOT IN ('done','cancelled') ${match} ORDER BY ${order} LIMIT 1000`, ...args);
    // 확인 안 한 「스스로 정한 것」은 끝났어도 늘 보낸다
    const self = q ? [] : this.rows(org, "state = 'done' AND kind = 'self' AND ack = 0 ORDER BY id DESC LIMIT 200");
    const closed = this.rows(org, `state IN ('done','cancelled') ${match} ORDER BY ${order} LIMIT ?`, ...args, lim + 1);
    const seen = new Set<number>();
    const rows = [...open, ...self, ...closed.slice(0, lim)].filter((r) => !seen.has(r.id) && seen.add(r.id));
    const done = (this.db.prepare("SELECT count(*) n FROM todos WHERE org_id = ? AND state = 'done'").get(org) as { n: number }).n;
    return { items: this.views(rows), more: closed.length > lim, done_total: done, unmade: this.unmade(org) };
  }

  counts(org: string): TodoCounts {
    const c = this.db.prepare(`SELECT coalesce(sum(state = 'ask'), 0) ask, coalesce(sum(kind = 'self' AND ack = 0 AND state != 'cancelled'), 0) self, coalesce(sum(state = 'ready'), 0) ready, coalesce(sum(state IN ('sent','doing','check')), 0) doing FROM todos WHERE org_id = ?`).get(org) as Omit<TodoCounts, 'rev' | 'auto'>;
    return { ...c, rev: `${this.boot}.${this.revs.get(org) ?? 0}`, auto: this.autoOn(org) };
  }

  /** 할 일로 안 만든 내 메시지: 대기열에 있는 것·취소한 것은 빼고, 최근 7일 */
  unmade(org: string, limit = 50): TodoList['unmade'] {
    const q = this.store.getKv<{ items?: { id: number }[]; cancelled?: number[] }>(`po:queue:${org}`, {});
    const skip = [...(q.items ?? []).map((i) => i.id), ...(q.cancelled ?? [])];
    const rows = this.db.prepare(`SELECT c.id, c.body, c.created_at at FROM po_chat c WHERE c.role = 'user' AND c.org_id = ? AND c.id > ? AND c.created_at > ?
      AND NOT EXISTS (SELECT 1 FROM todo_links l WHERE l.kind = 'chat' AND l.ref = CAST(c.id AS TEXT)) ORDER BY c.id DESC`)
      .all(org, this.store.getKv<number>('todos:from', 0), new Date(Date.now() - 7 * 86_400_000).toISOString()) as { id: number; body: string; at: string }[];
    const left = rows.filter((r) => !skip.includes(r.id));
    return { n: left.length, items: left.slice(0, limit).map((r) => ({ ...r, body: truncate(redactSecrets(r.body), 1000) })) };
  }

  detail(org: string, id: number): TodoDetail | null {
    const r = this.get(org, id);
    if (!r) return null;
    const sources: TodoDetail['sources'] = [];
    for (const l of this.links(id)) {
      if (l.kind !== 'chat' && l.kind !== 'msg') continue;
      // 조직을 옮긴 팀의 할 일이라도 다른 조직의 원문은 보이지 않는다
      const x = l.kind === 'chat'
        ? this.db.prepare('SELECT id, body, created_at at, NULL team_id FROM po_chat WHERE id = ? AND org_id = ?').get(l.ref, org)
        : this.db.prepare('SELECT id, body, created_at at, team_id FROM messages WHERE id = ? AND org_id = ?').get(l.ref, org);
      if (x) { const s = x as { id: number; body: string; at: string; team_id: string | null }; sources.push({ src: l.kind === 'chat' ? 'chat' : 'team', id: s.id, body: truncate(redactSecrets(s.body), 2000), at: s.at, team_id: s.team_id }); }
    }
    const log = this.db.prepare('SELECT by, what, note, created_at at FROM todo_log WHERE todo_id = ? ORDER BY id').all(id) as TodoDetail['log'];
    return { item: this.views([r])[0]!, sources, log: log.slice(-60), steps: this.stepsOf(r) };
  }

  /* ---------- 쓰기 ---------- */
  log(id: number, by: string, what: string, note = ''): void { this.db.prepare('INSERT INTO todo_log (todo_id, by, what, note, created_at) VALUES (?, ?, ?, ?, ?)').run(id, by, what, clean(note, 300), nowIso()); }
  link(id: number, kind: LinkKind, ref: string | number, note = ''): void {
    this.db.prepare('INSERT INTO todo_links (todo_id, kind, ref, note, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(todo_id, kind, ref) DO UPDATE SET note = excluded.note').run(id, kind, String(ref), clean(note, 200), nowIso());
    const o = this.db.prepare('SELECT org_id FROM todos WHERE id = ?').get(id) as { org_id: string } | undefined;
    if (o) this.touch(o.org_id);
  }
  /** 이 조직의 사용자 메시지만 출처로 */
  private okChat(org: string, ids: number[]): number[] { return ids.filter((m) => this.db.prepare("SELECT 1 FROM po_chat WHERE id = ? AND org_id = ? AND role = 'user'").get(m, org)); }

  add(org: string, p: TodoInput, by: string): TodoRow {
    const ts = p.at ?? nowIso();
    const state = p.state ?? 'ready';
    const edge = this.db.prepare("SELECT min(pos) lo, max(pos) hi FROM todos WHERE org_id = ? AND state = 'ready'").get(org) as { lo: number | null; hi: number | null };
    const id = this.db.transaction(() => {
      const r = this.db.prepare(`INSERT INTO todos (org_id, kind, basis, title, how, why, brief, area, options, team_id, state, pos, urgent, hold, auto, result, evidence, by, ext_key, created_at, updated_at, sent_at, done_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(org, p.kind ?? 'order', p.basis ?? null, clean(p.title, 200) || st('제목 없음'), clean(p.how, 500), clean(p.why, 500), clean(p.brief, 20_000), clean(p.area, 80), p.options?.length ? JSON.stringify(p.options.map((o) => clean(o, 80)).slice(0, 5)) : null,
          p.team_id ?? null, state, p.urgent ? (edge.lo ?? 0) - 1 : (edge.hi ?? 0) + 1, p.urgent ? 1 : 0, p.hold ? 1 : 0, p.auto ? 1 : 0, clean(p.result, 1000), p.evidence ?? null, by, p.ext_key ?? null, ts, ts,
          state === 'sent' || state === 'doing' ? ts : null, state === 'done' || state === 'cancelled' ? ts : null);
      const n = Number(r.lastInsertRowid);
      for (const m of this.okChat(org, p.messages ?? [])) this.link(n, 'chat', m);
      this.log(n, by, p.auto ? '자동 기록' : '만듦', STATE_KO[state]);
      return n;
    })();
    this.touch(org);
    return this.get(org, id)!;
  }

  set(t: TodoRow, p: Patch, by: string, what?: string, note = ''): TodoRow {
    const v: Record<string, unknown> = { ...p };
    for (const [k, max] of [['title', 200], ['how', 500], ['why', 500], ['brief', 20_000], ['area', 80], ['result', 1000]] as const) if (typeof v[k] === 'string') v[k] = clean(v[k] as string, max);
    if (p.state && p.state !== t.state) {
      v.done_at = p.state === 'done' || p.state === 'cancelled' ? nowIso() : null;
      if (p.state === 'doing' && !t.started_at) v.started_at = nowIso();
      if (p.state === 'ready' && p.pos === undefined) v.pos = (this.db.prepare("SELECT coalesce(max(pos), 0) + 1 n FROM todos WHERE org_id = ? AND state = 'ready'").get(t.org_id) as { n: number }).n;
    }
    // 취소했다고 알린 요청을 되살리면 결과를 다시 회신한다
    if (t.state === 'cancelled' && p.state && p.state !== 'cancelled') { const o = this.originOf(t.id); if (o?.replied) this.fromOrg(t.id, o, { own: o.own }); }
    // 「운영 배포만 남음」은 확인 중일 때만 뜻이 있다
    if (t.prod_left && p.prod_left === undefined && ((p.state && p.state !== 'check') || p.prod_at)) v.prod_left = 0;
    // 다시 맡기면 지난 결과는 지금 상태가 아니다(기록에는 남긴다)
    if (p.state === 'sent' && !['sent', 'doing'].includes(t.state) && t.result && p.result === undefined) { v.result = ''; this.log(t.id, by, '지난 결과', t.result); }
    const keys = Object.keys(v).filter((k) => v[k] !== undefined);
    if (keys.length) this.db.prepare(`UPDATE todos SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...keys.map((k) => v[k]), nowIso(), t.id);
    if (what || (p.state && p.state !== t.state)) this.log(t.id, by, what ?? STATE_KO[p.state!], note);
    this.touch(t.org_id);
    return this.db.prepare('SELECT * FROM todos WHERE id = ?').get(t.id) as TodoRow;
  }

  /** 보낼 것 순서(목록에 없는 것은 원래 순서로 뒤에) */
  order(org: string, ids: number[], by: string): number {
    const cur = this.ready(org).map((r) => r.id);
    const want = [...new Set(ids)].filter((i) => cur.includes(i));
    if (!want.length) return 0;
    const next = [...want, ...cur.filter((i) => !want.includes(i))];
    this.db.transaction(() => next.forEach((id, i) => this.db.prepare('UPDATE todos SET pos = ? WHERE id = ?').run(i + 1, id)))();
    if (next.join() !== cur.join()) this.log(want[0]!, by, '순서 바꿈', next.slice(0, 10).map((i) => `#${i}`).join(' '));
    this.touch(org);
    return want.length;
  }

  /* ---------- 팀에 보낼 때 ---------- */
  /** 어느 메시지에서 나온 일인가: 하나면 그것, 여럿이면 가장 비슷한 것(하나도 안 비슷하면 전부) */
  pick(org: string, msgs: number[], text: string): number[] {
    if (msgs.length < 2) return msgs;
    const s = msgs.map((id) => ({ id, n: overlap((this.db.prepare('SELECT body FROM po_chat WHERE id = ? AND org_id = ?').get(id, org) as { body: string } | undefined)?.body ?? '', text) }));
    const best = Math.max(...s.map((x) => x.n));
    return best > 0.15 ? s.filter((x) => x.n >= best * 0.9).map((x) => x.id) : msgs;
  }
  /** 보내기 도구의 todo 인자 → 할 일 번호. 안 넣었으면 자동 기록 */
  resolve(org: string, arg: TodoArg | undefined, o: { text: string; msgs: number[]; by: string; team?: string | null; auto?: boolean }): { ids: number[]; note: string } | { error: string } {
    const bad = (arg?.ids ?? []).filter((i) => !this.get(org, i));
    if (bad.length) return { error: `할 일 ${bad.map((i) => `#${i}`).join(', ')} 이(가) 없다. todo_list 로 번호를 확인해라.` };
    const off = (arg?.ids ?? []).filter((i) => this.get(org, i)!.state === 'cancelled');
    if (off.length) return { error: `할 일 ${off.map((i) => `#${i}`).join(', ')} 은(는) 취소됐다. 다시 하려면 todo_update(state: "ready")로 되살린 뒤 보낸다.` };
    const ids = [...new Set(arg?.ids ?? [])];
    for (const { request: _r, ...a } of arg?.add ?? []) ids.push(this.add(org, { ...a, team_id: o.team ?? null, messages: a.messages?.length ? a.messages : this.pick(org, o.msgs, `${a.title} ${o.text}`) }, o.by).id);
    if (ids.length) return { ids, note: '' };
    if (arg?.none?.trim() || o.auto === false) return { ids: [], note: '' };
    const t = this.add(org, { title: titleOf(o.text), team_id: o.team ?? null, auto: true, messages: this.pick(org, o.msgs, o.text) }, '엔진');
    return { ids: [t.id], note: ` (todo 를 안 넣어 할 일 #${t.id} 「${truncate(t.title, 40)}」 로 자동 기록했다. 제목이 어색하거나 기존 할 일이면 todo_update 로 고친다)` };
  }
  /** 팀에 전할 글에 붙는 번호 줄 */
  tag(org: string, ids: number[]): string { const xs = ids.map((i) => this.get(org, i)).filter((x): x is TodoRow => !!x); return xs.length ? `\n\n[할 일] ${xs.map((x) => `#${x.id} ${x.title}`).join(' · ')}` : ''; }
  /** 팀이 받았다 */
  sent(org: string, ids: number[], teamId: string, by: string, note = ''): void {
    const m = (this.db.prepare("SELECT max(id) m FROM messages WHERE team_id = ? AND kind = 'instruction'").get(teamId) as { m: number | null }).m;
    if (by !== '엔진' && ids.length) this.store.setKv(`todos:failed:${teamId}`, false);
    for (const id of ids) {
      const t = this.get(org, id);
      if (!t) continue;
      // 이미 그 팀이 하는 중이면 추가 지시일 뿐이다
      if (!(t.state === 'doing' && t.team_id === teamId)) this.set(t, { state: 'sent', team_id: teamId, hold: 0, asked: 0, evidence: null, sent_at: nowIso() }, by, '팀에 보냄', `${this.store.getTeam(teamId)?.name ?? teamId}${note ? ` · ${note}` : ''}`);
      else this.log(id, by, '추가 지시', note);
      if (m) this.link(id, 'sent', m);
    }
  }

  /* ---------- 팀 계획과 잇기 ---------- */
  /** set_plan 에 온 단계별 할 일 번호를 확인한다. 받은 할 일을 뺀 계획은 같은 할 일로 한 번만 되돌려 보낸다 */
  planned(teamId: string, items: string[], given: number[][] | undefined, skip: { id: number; reason: string }[], first: boolean): { error: string } | { links: number[][]; commit: () => string } {
    const mine = this.ofTeam(teamId, ['sent', 'doing']);
    if (!mine.length) return { links: [], commit: () => '' };
    const ids = new Set(mine.map((t) => t.id));
    const old = this.db.prepare('SELECT text, done, todo_ids FROM checklist WHERE team_id = ?').all(teamId) as { text: string; done: number; todo_ids: string | null }[];
    const links = items.map((text, i) => {
      const inText = [...text.matchAll(/할 일\s*#(\d+)|\[#(\d+)\]/g)].map((m) => Number(m[1] ?? m[2]));
      const kept = given ? [] : parseJson<number[]>(old.find((o) => o.text === text)?.todo_ids, []);
      return [...new Set([...(given?.[i] ?? []), ...inText, ...kept])].filter((n) => ids.has(n));
    });
    // 새 일의 첫 계획이고 받은 할 일이 하나뿐이면 그 일의 계획이다
    if (first && mine.length === 1 && !skip.length && !links.some((l) => l.length)) links.forEach((l) => l.push(mine[0]!.id));
    const skipped = new Map(skip.filter((s) => ids.has(s.id) && s.reason.trim()).map((s) => [s.id, s.reason]));
    const inPlan = new Set(links.flat());
    // 이어진 단계를 이미 다 끝낸 것은 다시 짠 계획에 없어도 된다
    const over = (id: number) => { const s = old.filter((o) => parseJson<number[]>(o.todo_ids, []).includes(id)); return s.length > 0 && s.every((o) => o.done); };
    const missing = mine.filter((t) => !inPlan.has(t.id) && !skipped.has(t.id) && !over(t.id));
    const fresh = missing.filter((t) => t.asked === 0);
    if (fresh.length) {
      for (const t of missing) this.db.prepare('UPDATE todos SET asked = 1 WHERE id = ?').run(t.id);
      return { error: `거절: 받은 할 일 ${missing.map((t) => `#${t.id} 「${truncate(t.title, 60)}」`).join(' · ')} 이(가) 계획에 없다. 이 할 일을 하는 단계를 넣고 todos(단계마다 할 일 번호 배열, items 와 같은 순서)로 이어서 다시 set_plan 해라. 이미 끝냈거나 하지 않을 것은 todo_skip 에 번호와 이유를 적는다.` };
    }
    return { links, commit: () => {
      for (const t of mine) {
        if (skipped.has(t.id)) { this.set(t, { state: 'ready', hold: 1, asked: 0, why: skipped.get(t.id)! }, '팀', '계획에 안 넣음', skipped.get(t.id)!); this.miss(teamId, [t], skipped.get(t.id)!); }
        else if (inPlan.has(t.id) && (t.state === 'sent' || t.asked)) this.set(t, { state: 'doing', asked: 0 }, '팀', t.state === 'sent' ? '팀이 받음' : undefined);
      }
      return missing.length ? ` 할 일 ${missing.map((t) => `#${t.id}`).join(', ')} 은(는) 여전히 계획에 없어 총괄에게 알린다.` : '';
    } };
  }
  /** 지금 계획이 이 팀이 하는 중인 할 일에 이어져 있나(지난 일의 계획은 세지 않음) */
  private planHas(teamId: string): boolean {
    const mine = new Set(this.ofTeam(teamId, ['sent', 'doing']).map((t) => t.id));
    return (this.db.prepare('SELECT todo_ids FROM checklist WHERE team_id = ? AND todo_ids IS NOT NULL').all(teamId) as { todo_ids: string }[]).some((x) => parseJson<number[]>(x.todo_ids, []).some((i) => mine.has(i)));
  }
  private miss(teamId: string, ts: TodoRow[], reason: string | null): void {
    this.store.addPoEvent('todo_missed', teamId, { todos: ts.map((t) => `#${t.id} ${t.title}`), reason });
  }
  /** 팀 턴이 끝남: 이 턴이 시작되기 전에 받은 할 일이 계획에 없으면 총괄에게 한 번 알린다 */
  turnEnded(teamId: string, startedAt: string): void {
    if (!this.planHas(teamId) && !this.ofTeam(teamId, ['sent']).some((t) => t.asked === 1)) return;
    const left = this.ofTeam(teamId, ['sent']).filter((t) => t.asked < 2 && (t.sent_at ?? '') < startedAt);
    if (!left.length) return;
    for (const t of left) this.set(t, { asked: 2 }, '엔진');
    this.miss(teamId, left, null);
  }
  /** 팀이 스스로 정한 것·찾은 결함 */
  fromTeam(teamId: string, p: { title: string; kind: 'self' | 'defect'; basis?: TodoBasis; why: string }): string {
    const org = this.store.orgOfTeam(teamId);
    if (p.kind === 'self' && !p.basis) return '적지 않았다: 스스로 정한 것은 basis 가 필요하다(visible · differs · risk · rule). 어디에도 안 맞으면 올리지 않아도 된다.';
    const title = clean(p.title, 200);
    const same = this.db.prepare("SELECT id FROM todos WHERE org_id = ? AND team_id = ? AND kind = ? AND title = ? AND state != 'cancelled'").get(org, teamId, p.kind, title) as { id: number } | undefined;
    if (same) return `이미 적혀 있다(#${same.id}).`;
    const t = this.add(org, p.kind === 'self' ? { ...p, title, team_id: teamId, state: 'done', evidence: 'self' } : { title, kind: 'defect', why: p.why, team_id: teamId, hold: true }, '팀');
    return p.kind === 'self' ? `적었다(#${t.id}). 사용자의 확인을 기다리지 말고 계속해라. 바꾸라고 하면 지시로 온다.` : `결함으로 적었다(#${t.id}). 총괄이 언제 고칠지 정한다. 지금 일의 범위 밖이면 고치지 마라.`;
  }
  /** 팀이 할 일 하나를 끝냄(다른 할 일이 더 남아 있을 때) */
  oneDone(teamId: string, id: number, result: string): { error: string } | { left: number } {
    const t = this.ofTeam(teamId, ['sent', 'doing']).find((x) => x.id === id);
    if (!t) return { error: `#${id} 은(는) 이 팀이 하는 중인 할 일이 아니다.` };
    this.link(id, 'report', `${teamId}:${nowIso()}`);
    this.set(t, { state: 'check', result: resultOf(result), evidence: 'report' }, '팀', '팀 완료 보고', resultOf(result));
    // 마지막 보고 때 이것도 이번에 끝낸 일로 센다(요청한 조직에 회신·자기 총괄에게 알림)
    this.store.setKv(`todos:one:${teamId}`, [...this.store.getKv<number[]>(`todos:one:${teamId}`, []), id]);
    return { left: this.ofTeam(teamId, ['sent', 'doing']).length };
  }
  /** 승인을 기다리는 팀 제안에 걸려 있나 */
  proposed(t: TodoRow): boolean { return this.links(t.id, 'proposal').some((l) => this.store.getProposal(l.ref)?.status === 'pending'); }
  /** 마지막 일을 실패로 보고한 팀 — 사람이나 총괄이 다시 지시할 때까지 저절로 보내지 않는다 */
  failed(teamId: string): boolean { return this.store.getKv<boolean>(`todos:failed:${teamId}`, false); }

  /** PR·감시 결과를 할 일에 잇고 개발·운영 표시를 붙인다(엔진 주기) */
  marks(): void {
    const prs = this.prs();
    for (const t of this.db.prepare("SELECT * FROM todos WHERE team_id IS NOT NULL AND state IN ('doing','check','sent')").all() as TodoRow[]) {
      // 그 팀의 할 일이 이것 하나뿐일 때만 팀 PR 을 저절로 잇는다(여럿이면 보고 글의 주소·총괄이 잇는다)
      if (this.ofTeam(t.team_id!, ['doing', 'check', 'sent']).length !== 1) continue;
      const org = t.org_id;
      for (const p of prs) if (p.team_id === t.team_id && p.created_at > (t.sent_at ?? t.created_at) && this.store.orgOfTeam(p.team_id!) === org && !this.links(t.id, 'pr').some((l) => l.ref === p.url)) this.link(t.id, 'pr', p.url, p.state);
    }
    for (const l of this.db.prepare("SELECT l.todo_id, l.ref, l.note FROM todo_links l JOIN todos t ON t.id = l.todo_id WHERE l.kind = 'pr' AND l.note != 'MERGED' AND t.state != 'cancelled'").all() as { todo_id: number; ref: string; note: string }[]) {
      const p = prs.find((x) => x.url === l.ref);
      if (p && p.state !== l.note) this.link(l.todo_id, 'pr', l.ref, p.state);
    }
    const ready = this.db.prepare("SELECT t.* FROM todos t WHERE t.dev_at IS NULL AND t.gone = 0 AND t.state IN ('doing','check','done') AND EXISTS (SELECT 1 FROM todo_links l WHERE l.todo_id = t.id AND l.kind = 'pr' AND l.note = 'MERGED') AND NOT EXISTS (SELECT 1 FROM todo_links l WHERE l.todo_id = t.id AND l.kind = 'pr' AND l.note NOT IN ('MERGED','CLOSED'))").all() as TodoRow[];
    for (const t of ready) this.set(t, { dev_at: nowIso() }, '엔진', '개발 반영', 'PR 병합됨');
  }
  /** 감시(CI·배포)가 끝남 */
  watched(id: string, status: string): void {
    for (const t of this.linked('watch', id)) {
      const env = this.links(t.id, 'watch').find((l) => l.ref === id)?.note.split('|')[1] ?? '';
      this.link(t.id, 'watch', id, `${status}|${env}`);
      if (status !== 'success' || !env || t.state === 'cancelled') continue;
      if (env === 'prod') this.set(t, { prod_at: nowIso(), dev_at: t.dev_at ?? nowIso(), ...(t.state === 'check' ? { state: 'done' as const, evidence: 'watch' } : {}) }, '엔진', '운영 반영');
      else if (!t.dev_at) this.set(t, { dev_at: nowIso() }, '엔진', '개발 반영');
    }
  }

  /* ---------- 서버가 스스로 남기는 것 ---------- */
  /** 사용자가 팀 채널에서 직접 시킨 일(짧은 말·물음은 빼고) */
  fromTeamChannel(teamId: string, msgId: number, text: string): TodoRow | null {
    if (text.trim().length < 10 || /[?？]\s*$/.test(text.trim())) return null;
    const org = this.store.orgOfTeam(teamId);
    const t = this.add(org, { title: titleOf(text), team_id: teamId, state: 'sent', auto: true, how: st('팀 채널에서 직접 지시') }, '사용자');
    this.link(t.id, 'msg', msgId);
    return this.get(org, t.id);
  }
  /** 제안이 팀이 됨 */
  approved(proposalId: string, teamId: string): void { for (const t of this.linked('proposal', proposalId)) if (t.state === 'ready') this.sent(t.org_id, [t.id], teamId, '엔진'); }
  rejected(proposalId: string): void { for (const t of this.linked('proposal', proposalId)) if (t.state === 'ready') this.set(t, { hold: 1, why: st('팀 제안이 거절됨') }, '사용자', '팀 제안 거절'); }

  /** 팀 완료·실패 보고 → 받아 간 할 일의 상태. 이번 보고로 끝난 것(먼저 하나씩 끝낸 것 포함)과 실패한 것을 돌려준다 */
  reported(teamId: string, status: 'done' | 'failed', summary: string, direct: boolean, waiting = ''): { done: number[]; failed: number[] } {
    const done = this.store.getKv<number[]>(`todos:one:${teamId}`, []);
    const failed: number[] = [];
    if (done.length) this.store.setKv(`todos:one:${teamId}`, []);
    const linkedPlan = this.planHas(teamId);
    const left: TodoRow[] = [];
    const mine = this.ofTeam(teamId, ['sent', 'doing']);
    const named = (id: number) => new RegExp(`#${id}\\b`).test(summary);
    // 여러 일을 받았는데 이것을 했다는 표시(계획·보고 속 번호)가 없다: 요청받은 일이면 남의 결과를 회신하지 않게 총괄이 판단한다
    const unclear = (t: TodoRow) => mine.length > 1 && !named(t.id) && (!!this.owed(t.id) || mine.some((x) => named(x.id)));
    for (const t of mine) {
      if (new RegExp(`#${t.id}\\b`).test(waiting)) continue; // 아직 팀에 전해지지 않은 지시
      const line = resultOf(summary);
      if (status === 'failed') { this.set(t, { state: 'ready', hold: 1, why: st('팀이 실패로 보고함: {line}', { line: truncate(line, 200) }) }, '팀', '실패 보고', line); failed.push(t.id); continue; }
      this.link(t.id, 'report', `${teamId}:${nowIso()}`);
      // 계획에 다른 할 일만 있고 이것은 받았다는 표시가 없으면 끝났다고 보지 않는다(총괄이 판단)
      if (t.state === 'sent' && (linkedPlan || unclear(t))) { left.push(t); continue; }
      for (const u of new Set(summary.match(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/g) ?? [])) this.link(t.id, 'pr', u, this.prs().find((p) => p.url === u)?.state ?? '');
      // 사용자가 팀에 직접 시킨 일은 사용자가 보고를 바로 받았다
      this.set(t, { state: direct ? 'done' : 'check', result: line, evidence: 'report' }, '팀', direct ? '끝남' : '팀 완료 보고', line);
      done.push(t.id);
    }
    this.store.setKv(`todos:failed:${teamId}`, status === 'failed');
    // 하나씩 끝냈다고 한 것도 사용자가 이 보고로 받았다
    if (direct && status === 'done') for (const t of this.ofTeam(teamId, ['check'])) if (t.evidence === 'report') this.set(t, { state: 'done' }, '엔진', '끝남');
    const tell = left.filter((t) => t.asked < 2);
    for (const t of tell) this.set(t, { asked: 2 }, '엔진');
    if (tell.length) this.miss(teamId, tell, null);
    return { done: [...new Set(done)].filter((id) => !failed.includes(id)), failed };
  }
  /** 총괄이 팀 보고를 사용자에게 전함 → 끝남(총괄이 「확인 중」으로 직접 둔 것은 그대로) */
  relayed(teamIds: (string | null)[]): void { for (const id of new Set(teamIds)) if (id) for (const t of this.ofTeam(id, ['check'])) if (t.evidence === 'report') this.set(t, { state: 'done' }, '엔진', '끝남', '총괄이 결과를 전함'); }
  /* ---------- 다른 조직에 맡긴 것 ---------- */
  /** 다른 조직이 맡긴 일(받은 쪽 할 일): 언제 어느 팀에 보내도 결과가 그 조직으로 돌아가게 적어 둔다 */
  fromOrg(id: number, l: OrgRequest, o: { own?: boolean; replied?: string } = {}): void {
    this.clearOrigin(id);
    this.link(id, 'xorg', `from:${l.from}`, JSON.stringify({ at: l.at, todo: (l.todo ?? []).slice(0, 10), ...(l.req ? { req: l.req } : {}), ...(o.own ? { own: true } : {}), ...(o.replied ? { replied: o.replied } : {}) }));
    const t = this.db.prepare('SELECT * FROM todos WHERE id = ?').get(id) as TodoRow;
    if (!t.how) this.set(t, { how: st('「{org}」 조직이 맡긴 일', { org: l.from_name }) }, '엔진');
  }
  /** 요청 표시를 뗀다(다른 조직과 상관없는 이 조직 일) */
  clearOrigin(id: number): void {
    const cur = this.originOf(id);
    if (!cur) return;
    this.db.prepare("DELETE FROM todo_links WHERE todo_id = ? AND kind = 'xorg' AND ref LIKE 'from:%'").run(id);
    const t = this.db.prepare('SELECT * FROM todos WHERE id = ?').get(id) as TodoRow;
    if (/^「[^」]*」 조직이 맡긴 일$|^Requested by "[^"]*"$/.test(t.how)) this.set(t, { how: '' }, '엔진');
  }
  originOf(id: number): OrgOrigin | null {
    const l = this.links(id, 'xorg').find((x) => x.ref.startsWith('from:'));
    if (!l) return null;
    const from = l.ref.slice(5);
    const v = parseJson<{ at?: string; todo?: number[]; req?: number; own?: boolean; replied?: string }>(l.note, {});
    const t = this.db.prepare('SELECT title, created_at FROM todos WHERE id = ?').get(id) as { title: string; created_at: string };
    const ev = v.req ? (this.db.prepare("SELECT payload FROM po_events WHERE id = ? AND type = 'forward'").get(v.req) as { payload: string } | undefined) : undefined;
    return {
      from, from_name: this.store.getOrg(from)?.name ?? '', asked: parseJson<{ message?: string }>(ev?.payload, {}).message ?? t.title, at: v.at ?? t.created_at,
      ...(v.todo?.length ? { todo: v.todo } : {}), ...(v.req ? { req: v.req } : {}), ...(v.own ? { own: true } : {}), ...(v.replied ? { replied: v.replied } : {}),
    };
  }
  /** 아직 결과를 회신하지 않은 요청이면 그 요청 */
  owed(id: number): OrgOrigin | null { const o = this.originOf(id); return o && !o.replied ? o : null; }
  replied(ids: number[]): void { for (const id of ids) { const o = this.originOf(id); if (o) this.fromOrg(id, o, { own: o.own, replied: nowIso() }); } }
  /** 끝나거나 취소됐는데 아직 회신하지 않은 요청(총괄·사용자가 직접 정리한 것) */
  owedDone(): TodoRow[] { return (this.db.prepare("SELECT t.* FROM todos t JOIN todo_links l ON l.todo_id = t.id WHERE l.kind = 'xorg' AND l.ref LIKE 'from:%' AND l.note NOT LIKE '%\"replied\"%' AND t.state IN ('done','cancelled') AND t.gone = 0").all() as TodoRow[]); }
  forwarded(org: string, ids: number[], to: { id: string; name: string }): void {
    for (const id of ids) {
      const t = this.get(org, id);
      if (!t) continue;
      this.link(id, 'xorg', to.id, to.name);
      this.set(t, { state: 'sent', team_id: null, hold: 0, evidence: null, how: st('「{org}」 조직에 맡김', { org: to.name }), sent_at: nowIso() }, '총괄', '다른 조직에 전달', to.name);
    }
  }
  /** 맡은 조직의 회신(재시작해야 반영되면 확인 중으로 남는다) */
  xorgReply(org: string, ids: number[], status: 'done' | 'failed', summary: string, pending: boolean): void {
    for (const id of ids) {
      const t = this.get(org, id);
      // 실패로 회신받아 「보낼 것」에 돌아온 것도, 맡은 조직이 다시 해서 끝내면 그 결과를 받는다
      const again = t?.state === 'ready' && status === 'done' && this.links(id, 'xorg').some((l) => !l.ref.startsWith('from:'));
      if (!t || !(again || ['sent', 'doing', 'check'].includes(t.state))) continue;
      const line = resultOf(summary);
      if (status === 'failed') { this.set(t, { state: 'ready', hold: 1, why: st('맡긴 조직이 실패로 회신함: {line}', { line: truncate(line, 200) }) }, '엔진', '실패 회신', line); continue; }
      this.link(id, 'report', `xorg:${nowIso()}`);
      this.set(t, { state: 'check', result: line, evidence: pending ? 'restart' : 'report', ...(pending ? { why: st('서버를 다시 시작하면 반영됨') } : {}) }, '엔진', '회신 받음', line);
    }
  }
  xorgDeployed(org: string, ids: number[]): void { for (const id of ids) { const t = this.get(org, id); if (t && OPEN.includes(t.state)) this.set(t, { state: 'done', prod_at: nowIso(), why: '' }, '엔진', '끝남', '반영됨'); } }
  /** 회신을 사용자에게 전함 → 끝남 */
  xorgRelayed(org: string, payloads: Record<string, unknown>[]): void {
    for (const p of payloads) for (const id of Array.isArray(p.todo) ? (p.todo as number[]) : []) { const t = this.get(org, id); if (t?.state === 'check' && t.evidence === 'report') this.set(t, { state: 'done' }, '엔진', '끝남', '총괄이 결과를 전함'); }
  }

  /** 같은 일이면 한 항목으로: 출처·링크를 옮기고 하나는 취소로 */
  mergeInto(from: TodoRow, to: TodoRow, by: string): void {
    // 요청받은 일과 이 조직 일을 합치면 결과를 양쪽에 알린다
    const [a, b] = [this.owed(from.id), this.owed(to.id)];
    const keep = b ?? a;
    this.db.transaction(() => {
      for (const l of this.links(from.id)) this.link(to.id, l.kind, l.ref, l.note);
      this.db.prepare('DELETE FROM todo_links WHERE todo_id = ?').run(from.id);
      if (!['sent', 'doing', 'check'].includes(to.state) && ['sent', 'doing', 'check'].includes(from.state)) this.set(to, { state: from.state, team_id: from.team_id, evidence: from.evidence, sent_at: from.sent_at }, by, '합침', `#${from.id}`);
      else this.log(to.id, by, '합침', `#${from.id}`);
      // 아직 만드는 일을 합쳤으면 「운영 배포만 남음」이 아니다
      if (to.prod_left && !from.prod_left && !['done', 'cancelled'].includes(from.state)) this.set(to, { prod_left: 0 }, by);
      if (keep) this.fromOrg(to.id, keep, { own: keep.own || !a || !b });
      this.set(from, { state: 'cancelled', why: `#${to.id} 에 합침`, auto: 0 }, by, '취소', `#${to.id} 에 합침`);
    })();
  }

  /** 끝난·없어진 팀에 남은 할 일을 되돌린다(엔진 주기) */
  sweep(): number {
    const rows = this.db.prepare(`SELECT t.* FROM todos t JOIN teams m ON m.id = t.team_id WHERE t.state IN ${AT_TEAM} AND m.state IN ('done','failed','archived')`).all() as TodoRow[];
    for (const t of rows) this.set(t, { state: 'ready', hold: 1, why: st('팀이 이 일을 끝냈다는 보고 없이 종료됨') }, '엔진', '보낼 것으로 되돌림');
    // 완료 보고를 받고 사용자가 팀을 작업종료했으면 결과를 본 것이다
    const seen = this.db.prepare("SELECT t.* FROM todos t JOIN teams m ON m.id = t.team_id WHERE t.state = 'check' AND t.evidence = 'report' AND m.state IN ('done','archived')").all() as TodoRow[];
    for (const t of seen) this.set(t, { state: 'done' }, '엔진', '끝남', '팀 작업종료');
    return rows.length + seen.length;
  }

  /** 끝낼 근거: 팀 보고 · 병합된 PR · 감시 성공 · 사용자 확인 */
  evidenceOf(t: TodoRow): string | null {
    if (t.kind === 'self') return 'self';
    if (this.links(t.id, 'report').length) return 'report';
    if (this.links(t.id, 'pr').some((l) => l.note === 'MERGED' || this.prs().some((p) => p.url === l.ref && p.state === 'MERGED'))) return 'pr';
    if (this.links(t.id, 'watch').some((l) => l.note.startsWith('success'))) return 'watch';
    return null;
  }

  /* ---------- 총괄에게 알리는 줄(턴을 새로 만들지 않고 다음 턴에 붙는다) ---------- */
  poNote(org: string): { text: string; commit: () => void } | null {
    const key = `todos:told:${org}`;
    const told = this.store.getKv<{ msg: number; log: number; hello?: boolean; free?: number; left?: boolean }>(key, { msg: 0, log: 0 });
    const out: string[] = [];
    const fresh = this.unmade(org, 200).items.filter((m) => m.id > told.msg).reverse();
    if (fresh.length) out.push(`할 일로 안 만든 사용자 메시지 ${fresh.length}개: ${fresh.slice(-8).map((m) => `메시지 ${m.id} 「${truncate(titleOf(m.body), 50)}」`).join(' · ')} → 지시였으면 todo_add(messages 에 번호)로 만든다. 질문·잡담이면 그대로 둔다.`);
    const autos = this.rows(org, "auto = 1 AND by = '엔진' AND state NOT IN ('done','cancelled') ORDER BY id DESC LIMIT 5");
    if (autos.length) out.push(`자동 기록된 할 일: ${autos.map((t) => `#${t.id} 「${truncate(t.title, 40)}」`).join(' · ')} → 제목이 맞는지 보고 todo_update 로 정리한다.`);
    const acts = this.db.prepare("SELECT l.id, l.todo_id, l.what, l.note, t.title FROM todo_log l JOIN todos t ON t.id = l.todo_id WHERE t.org_id = ? AND l.by = '사용자' AND l.id > ? AND l.what IN ('취소', '내용 고침', '순서 바꿈', '만듦', '끝남', '보낼 것', '자동으로 보내지 않음', '자동으로 보냄') ORDER BY l.id").all(org, told.log) as { id: number; todo_id: number; what: string; note: string; title: string }[];
    if (acts.length) out.push(`사용자가 할 일 화면에서 바꾼 것: ${acts.slice(-10).map((a) => `#${a.todo_id} 「${truncate(a.title, 40)}」 ${a.what}${a.note ? `(${truncate(a.note, 60)})` : ''}`).join(' · ')}`);
    const autoSent = this.db.prepare("SELECT l.id, l.todo_id, l.note, t.title FROM todo_log l JOIN todos t ON t.id = l.todo_id WHERE t.org_id = ? AND l.by = '엔진' AND l.what = '팀에 보냄' AND l.id > ? ORDER BY l.id").all(org, told.log) as { id: number; todo_id: number; note: string; title: string }[];
    if (autoSent.length) out.push(`서버가 하던 일을 끝낸 팀에 보낸 것(다시 보내지 마라): ${autoSent.slice(-10).map((a) => `#${a.todo_id} 「${truncate(a.title, 40)}」 → ${a.note}`).join(' · ')}`);
    const free = this.ready(org).filter((t) => !t.team_id && !t.hold && t.id > (told.free ?? 0) && !this.proposed(t));
    if (free.length) out.push(`보낼 팀이 안 정해져 저절로 안 가는 할 일: ${free.slice(0, 10).map((t) => `#${t.id} 「${truncate(t.title, 40)}」`).join(' · ')} → todo_update(team_id)로 정하거나 새 팀을 제안한다. 미루려면 hold: true.`);
    // 예전부터 「확인 중」이던 것 가운데 운영 배포만 남은 것을 총괄이 한 번 가르게 한다
    const old = told.left ? [] : this.rows(org, "state = 'check' AND prod_left = 0 AND prod_at IS NULL AND dev_at IS NOT NULL ORDER BY id");
    if (old.length) out.push(`「확인 중」이고 개발에 반영된 할 일 ${old.length}개: ${old.slice(0, 300).map((t) => `#${t.id}`).join(' ')} → 화면이 「배포만 남음」을 따로 센다. 개발 확인까지 끝나 운영 배포만 남은 것만 todo_update(id, also, prod_left: true)로 한 번에 표시한다. 개발 확인이 남았거나, 운영에 배포할 것이 없거나(문서·정리 등), 모르면 그대로 둔다.`);
    if (!told.hello) out.push('새 기능 「할 일」이 켜졌다(지시서의 「할 일」 절). 이 조직에서 사용자 지시를 따로 적어 온 장부 파일이 있고 사용자가 옮기기로 했으면, 그 파일을 읽어 지시와 스스로 정한 것만 todo_import 로 옮긴다(먼저 dry_run: true). 장부 파일은 지우지 않는다. 장부가 없으면 할 일은 없다.');
    if (!out.length) return null;
    return {
      text: `[할 일]\n${out.map((x) => `- ${x}`).join('\n')}`,
      commit: () => this.store.setKv(key, { msg: Math.max(told.msg, ...fresh.map((m) => m.id)), log: Math.max(told.log, ...acts.map((a) => a.id), ...autoSent.map((a) => a.id)), free: Math.max(told.free ?? 0, ...free.map((t) => t.id)), hello: true, left: told.left || old.length > 0 }),
    };
  }
  /** 총괄 도구 todo_list 글 */
  text(org: string, o: { state?: TodoState | 'open'; q?: string; team_id?: string } = {}): string {
    let rows = this.list(org, { q: o.q, doneLimit: 60 }).items;
    if (o.team_id) rows = rows.filter((r) => r.team_id === o.team_id);
    const want = o.state ?? (o.q ? null : 'open');
    if (want) rows = rows.filter((r) => (want === 'open' ? OPEN.includes(r.state) || (r.kind === 'self' && !r.ack) : r.state === want));
    if (!rows.length) return '해당하는 할 일이 없다.';
    let n = 0;
    return rows.slice(0, 120).map((r) => `#${r.id} [${STATE_KO[r.state]}${r.state === 'ready' ? ` ${++n}번째${r.hold ? '·자동 안 함' : ''}` : ''}]${r.urgent ? '[급함]' : ''}${r.kind === 'self' ? `[스스로 정함${r.ack === 1 ? '·확인함' : r.ack === 2 ? '·바꾸라고 함' : '·미확인'}]` : r.kind === 'defect' ? '[결함]' : ''}${r.auto ? '[자동 기록]' : ''} ${r.title}${r.team_name ? ` · 팀 ${r.team_name}(${r.team_id})` : ''}${r.area ? ` · 영역 ${r.area}` : ''}${r.why ? ` · 이유 ${truncate(r.why, 120)}` : ''}${r.steps ? ` · 단계 ${r.steps.done}/${r.steps.total}` : ''}${r.dev_at ? ' · 개발 반영' : ''}${r.prod_left ? ' · 운영 배포만 남음' : ''}${r.prod_at ? ' · 운영 반영' : ''}${r.result ? ` · 결과 ${truncate(r.result, 120)}` : ''}`).join('\n') + (rows.length > 120 ? `\n… 외 ${rows.length - 120}개(q 로 찾는다)` : '');
  }

  /* ---------- 장부 옮기기(그 조직 총괄이 자기 장부로) ---------- */
  import(org: string, items: (TodoInput & { key: string; ack?: boolean })[], dry: boolean): string {
    const lines: string[] = [];
    let made = 0, had = 0;
    this.db.transaction(() => {
      for (const p of items) {
        if (this.db.prepare('SELECT 1 FROM todos WHERE org_id = ? AND ext_key = ?').get(org, p.key)) { had++; lines.push(`- ${p.key}: 이미 있음`); continue; }
        const own = p.team_id ? this.store.getTeam(p.team_id) : null;
        const team = own && (own.org_id ?? DEFAULT_ORG) === org ? own.id : null;
        // 팀이 없는데 「하는 중」이면 따라갈 수 없으므로 보낼 것으로
        const alive = own && !['done', 'failed', 'archived'].includes(own.state);
        const state: TodoState = p.state && ['sent', 'doing'].includes(p.state) && !(team && alive) ? 'ready' : p.state ?? 'ready';
        made++;
        lines.push(`- ${p.key}: ${STATE_KO[state]} · ${p.kind === 'self' ? '스스로 정함 · ' : ''}${clean(p.title, 80)}${p.team_id && !team ? ' (팀 없음)' : ''}`);
        if (dry) continue;
        const t = this.add(org, { ...p, team_id: team, state, ext_key: p.key, hold: state === 'ready', evidence: state === 'done' ? 'import' : null }, '총괄');
        this.log(t.id, '총괄', '장부에서 옮김');
        if (p.ack) this.set(t, { ack: 1 }, '총괄');
      }
    })();
    return `${dry ? `미리 보기(저장 안 함): 옮길 것 ${made}개` : `옮겼다: ${made}개`} · 이미 있음 ${had}개\n${lines.join('\n')}${dry ? '\n맞으면 dry_run 없이 다시 부른다.' : '\n옮긴 「보낼 것」은 자동으로 보내지 않게 두었다. 보낼 것만 todo_update(hold: false)로 푼다.'}`;
  }

  /* ---------- 완전 삭제 ---------- */
  /** purge 트랜잭션 안에서: 지운 메시지와의 링크를 끊고, 출처가 모두 사라진 할 일의 글을 비운다 */
  purge(chat: { id: number; body: string }[], msgs: { id: number; body: string }[]): number {
    let n = 0;
    const orgs = new Set<string>();
    for (const [kind, ids] of [['chat', chat], ['msg', msgs], ['sent', msgs]] as const) for (const { id, body } of ids) for (const t of this.linked(kind, String(id))) {
      orgs.add(t.org_id);
      this.db.prepare('DELETE FROM todo_links WHERE todo_id = ? AND kind = ? AND ref = ?').run(t.id, kind, String(id));
      const left = this.links(t.id).some((l) => l.kind === 'chat' || l.kind === 'msg');
      if (kind === 'sent' || left) {
        this.db.prepare("UPDATE todos SET brief = '' WHERE id = ?").run(t.id);
        // 지운 글의 첫 줄을 그대로 제목으로 쓴 것(자동 기록)은 제목만 비운다
        if (t.title === titleOf(body)) this.db.prepare('UPDATE todos SET title = ? WHERE id = ?').run(TODO_GONE, t.id);
        continue;
      }
      this.db.prepare("UPDATE todos SET title = ?, how = '', why = '', brief = '', area = '', result = '', options = NULL, gone = 1, updated_at = ? WHERE id = ?").run(TODO_GONE, nowIso(), t.id);
      this.db.prepare("UPDATE todo_log SET note = '' WHERE todo_id = ?").run(t.id);
      n++;
    }
    for (const o of orgs) this.touch(o);
    return n;
  }

  /* ---------- 조직 설정 ---------- */
  autoOn(org: string): boolean { return this.store.getKv<boolean>(`todos:auto:${org}`, true); }
  setAuto(org: string, on: boolean): void { this.store.setKv(`todos:auto:${org}`, on); this.touch(org); }
}

const cache = new WeakMap<Store, Todos>();
export function todosOf(store: Store): Todos { let t = cache.get(store); if (!t) { t = new Todos(store); cache.set(store, t); } return t; }
