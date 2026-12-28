/** 조직마다 나와야 하는 수에 다른 조직·공통이 섞이지 않는지(「배운 것 90」이 모든 조직 합이던 문제) */
import { beforeAll, describe, expect, it } from 'vitest';
import type { KnowledgeView, StateSnapshot } from '../shared/types.ts';
import { bus } from '../server/bus.ts';
import { createApp } from '../server/http/app.ts';
import { DEFAULT_ORG } from '../server/store.ts';
import { testEnv } from './helpers.ts';

const mem = new Map<string, string>();
const g = globalThis as Record<string, unknown>;
g.localStorage ??= { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) };
g.window ??= { addEventListener: () => {}, removeEventListener: () => {}, scrollTo: () => {}, matchMedia: () => ({ matches: false, addEventListener: () => {} }) };
g.location ??= { hash: '', search: '', pathname: '/', href: 'http://localhost/' };
g.history ??= { replaceState: () => {} };

let C: typeof import('../web/src/compat.ts');
let K: typeof import('../web/src/Knowledge.tsx');
let S: typeof import('../web/src/store.ts');
beforeAll(async () => { C = await import('../web/src/compat.ts'); K = await import('../web/src/Knowledge.tsx'); S = await import('../web/src/store.ts'); });

function world() {
  const { cfg, store } = testEnv();
  const B = store.insertOrg({ name: 'B', color: '#2f80ed' }).id;
  const E = store.insertOrg({ name: '빈 조직', color: '#2f80ed' }).id;
  const P = (name: string, org: string) => { const p = store.insertProject({ name, path: `/tmp/${name}`, base_ref: 'main', deps_strategy: 'none', heavy_patterns: [], blocked_patterns: [], memory_paths: [], default_template_id: null }); store.moveProjectToOrg(p.id, org); return p.id; };
  const pa = P('pa', DEFAULT_ORG);
  const pb = P('pb', B);
  const note = (name: string, org: string | null) => store.saveKnowledge({ kind: 'note', name, body: '본문' }, org).row;
  const scan = (project_id: string) => ({ project_id, project_name: project_id, items: [] });
  const gitClean = { summary: { remove: 9 }, summaryFor: (s: Set<string>) => ({ remove: s.size }), views: [scan(pa), scan(pb)], apply: async () => ['지움'] };
  const app = createApp({ human: async () => null, session: async () => null, cfg, store, gitClean, orch: {}, engine: {}, po: {}, search: {}, notifier: {} } as never);
  const req = (path: string, method = 'GET', body?: unknown, org?: string) => app.request(path, { method, headers: { host: `127.0.0.1:${cfg.port}`, 'content-type': 'application/json', 'x-hivelane': '1', ...(org ? { 'x-hivelane-org': org } : {}) }, body: method === 'GET' || method === 'DELETE' ? undefined : JSON.stringify(body ?? {}) }, { incoming: { socket: { localPort: cfg.port, remoteAddress: '127.0.0.1' } } });
  /** 화면이 보여 주는 값: 버튼의 수·공통, 그리고 목록 탭의 줄 수 */
  const seen = async (org: string) => {
    const rows = await (await req('/api/knowledge')).json() as KnowledgeView[];
    const k = C.knowledgeOf({ knowledge: store.knowledgeCounts() }, org)!;
    expect(k).toEqual({ n: K.knowledgeIn(rows, org).length, common: K.knowledgeIn(rows, 'common').length });
    return [k.n, k.common];
  };
  return { store, req, seen, note, B, E, pa, pb };
}

describe('배운 것 수', () => {
  it('조직마다 그 조직 것만 · 공통은 따로 · 없는 조직은 0 · 목록 탭의 줄 수와 같다', async () => {
    const { seen, note, B, E } = world();
    for (const n of ['a1', 'a2', 'a3']) note(n, DEFAULT_ORG);
    note('b1', B); note('c1', null); note('c2', null);
    expect(await seen(DEFAULT_ORG)).toEqual([3, 2]);
    expect(await seen(B)).toEqual([1, 2]);
    expect(await seen(E)).toEqual([0, 2]);
  });
  it('배우기·잊기·소속 옮기기 뒤 바로 바뀌고, 모든 화면에 바뀜을 알리고, 열어 둔 목록도 다시 받는다', async () => {
    const { store, req, seen, note, B } = world();
    const told: string[] = [];
    const off = bus.onEvent((e) => { if (e.type === 'state') told.push(e.reason); });
    const revs = new Set([store.knowledgeCounts().rev]);
    const step = async (want: [number, number], wantB: [number, number]) => {
      expect(await seen(DEFAULT_ORG)).toEqual(want);
      expect(await seen(B)).toEqual(wantB);
      expect(told.splice(0)).toContain('knowledge');
      const rev = store.knowledgeCounts().rev;
      expect(revs.has(rev)).toBe(false);
      revs.add(rev);
    };
    const a = note('a', DEFAULT_ORG);
    await step([1, 0], [0, 0]);
    expect((await req(`/api/knowledge/${a.id}`, 'PATCH', { org_id: B })).status).toBe(200);
    await step([0, 0], [1, 0]);
    expect((await req(`/api/knowledge/${a.id}`, 'PATCH', { org_id: null })).status).toBe(200);
    await step([0, 1], [0, 1]);
    note('b', B);
    await step([0, 1], [1, 1]);
    expect(store.deleteKnowledge('b', B)).toBe(true);
    // 마지막 하나를 잊으면 처음(공통만)과 같은 모양으로 돌아가므로 rev 는 직전 것과만 다르면 된다
    expect(await seen(B)).toEqual([0, 1]);
    expect(told.splice(0)).toContain('knowledge');
    off();
  });
  it('보관한 조직의 것은 어느 조직에도 섞이지 않는다', async () => {
    const { store, seen, note, B } = world();
    note('a', DEFAULT_ORG); note('b', B);
    store.updateOrg(B, { archived: true });
    expect(await seen(DEFAULT_ORG)).toEqual([1, 0]);
    expect(store.knowledgeCounts().byOrg).not.toHaveProperty(B);
  });
  it('옛 서버(전체 합만 줌)·엉뚱한 값이면 수를 쓰지 않는다', () => {
    for (const s of [undefined, null, {}, { knowledgeCount: 90 }, { knowledge: 3 }, { knowledge: { byOrg: null } }]) expect(C.knowledgeOf(s as never, DEFAULT_ORG)).toBeNull();
  });
});

describe('다른 수·목록', () => {
  it('정리한 뒤의 응답도 고른 조직 저장소만', async () => {
    const { req, B, pb } = world();
    const r = await (await req('/api/git-clean/apply', 'POST', { project_id: pb, ids: ['wt:x'] }, B)).json();
    expect(r.scans.map((s: { project_id: string }) => s.project_id)).toEqual([pb]);
    expect(r.summary).toEqual({ remove: 1 });
  });
  it('조직을 바꾸면 PR 오류·끝난 팀 수도 그 조직 것만', () => {
    const snap = {
      orgs: [{ id: DEFAULT_ORG }, { id: 'b' }], projects: [{ id: 'p1', name: '가', org_id: DEFAULT_ORG }, { id: 'p2', name: '나', org_id: 'b' }],
      teams: [], proposals: [], scripts: [], prs: [], repos: [], prErrors: { 가: '오류1', 나: '오류2' },
      finishedCount: { done: 9, failed: 0, archived: 0 }, finishedByOrg: { [DEFAULT_ORG]: { done: 4, failed: 0, archived: 0 }, b: { done: 5, failed: 0, archived: 0 } },
    } as unknown as StateSnapshot;
    expect(S.scopeSnap(snap, DEFAULT_ORG)).toMatchObject({ prErrors: { 가: '오류1' }, finishedCount: { done: 4 } });
    const b = S.scopeSnap(snap, 'b')!;
    expect(b.prErrors).toEqual({ 나: '오류2' });
    expect(b.finishedCount.done).toBe(5);
  });
});
