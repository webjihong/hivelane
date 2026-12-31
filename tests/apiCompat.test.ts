/**
 * 화면 ↔ 서버 데이터 호환 — 「화면만 빌드하고 서버 재시작은 사용자」 흐름에서 새 화면이 옛 서버 데이터로 터지지 않게.
 * 1) 옛 서버가 보내던 모양·엉뚱한 값으로 화면 부품을 실제로 그려 본다(서버 렌더 · 던지면 실패).
 * 2) shared/types.ts 의 서버→화면 데이터 선언이 바뀌었는데 API_VERSION 을 올리지 않으면 실패한다.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { beforeAll, describe, expect, it } from 'vitest';
import { API_VERSION } from '../shared/apiVersion.ts';

// 화면 모듈이 불러올 때 만지는 브라우저 전역(서버 렌더용 최소한)
const mem = new Map<string, string>();
const g = globalThis as Record<string, unknown>;
g.localStorage ??= { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) };
g.window ??= { addEventListener: () => {}, removeEventListener: () => {}, scrollTo: () => {}, matchMedia: () => ({ matches: false, addEventListener: () => {} }) };
g.location ??= { hash: '', search: '', pathname: '/', href: 'http://localhost/' };
g.history ??= { replaceState: () => {} };

let TA: typeof import('../web/src/TurnActivity.tsx');
let C: typeof import('../web/src/compat.ts');
beforeAll(async () => { TA = await import('../web/src/TurnActivity.tsx'); C = await import('../web/src/compat.ts'); });

const OLD_PO_ACTIVITY = { since: '2026-12-15T07:00:00.000Z', progress: null, step: 'hivelane: archive_team', recent: [{ at: '2026-12-15T07:00:01.000Z', kind: 'tool_use', text: 'x' }] };
const WEIRD = [undefined, null, 0, 'x', [], {}, { since: 5 }, { since: '2026-12-15T07:00:00.000Z', steps: 'nope', total: 'x', progress: { doing: 3 } }, { since: '2026-12-15T07:00:00.000Z', steps: [null, 1, { tool: 3 }, { tool: 'Bash', at: 'bad-date' }] }];

describe('새 화면 × 옛 서버 데이터', () => {
  it('「할 일」: 옛 서버(할 일 없음)면 예전 화면, 엉뚱한 목록 값에도 던지지 않는다', async () => {
    const N = await import('../web/src/Now.tsx'); const T = await import('../web/src/todos.tsx');
    const snap = (x: object) => ({ teams: [], chat: [], proposals: [], prs: [], projects: [], orgs: [], settings: {}, reads: {}, ...x }) as never;
    expect(renderToString(createElement(N.Now, { snap: snap({}), focus: [] }))).not.toContain('tq-h');
    for (const todosByOrg of [undefined, null, {}, { x: null }]) expect(renderToString(createElement(N.Now, { snap: snap({ api: 26, todosByOrg }), focus: [3] }))).toContain('tq-h');
    for (const v of [...WEIRD, { items: 'x' }, { items: [null, 1, { id: 'a' }, { id: 1, state: '없는 상태' }], unmade: 5 }]) expect(T.normTodos(v).items).toEqual([]);
    expect(T.normTodos({ items: [{ id: 1, state: 'ready' }] }).items[0]).toMatchObject({ title: '', options: [], prs: [], chat_ids: [], steps: null, result: '', prod_left: false, now: null }); // 27 까지는 result 말고 지금 상태가 없었다
    expect(renderToString(createElement(T.TodoMark, { id: 1 }))).toBe('');
  });
  it('「생각 중」 카드: 옛 서버 모양(steps 없음·recent)·엉뚱한 값에도 던지지 않는다', () => {
    for (const a of [OLD_PO_ACTIVITY, ...WEIRD]) expect(() => renderToString(createElement(TA.ThinkingCard, { a }))).not.toThrow();
    expect(renderToString(createElement(TA.ThinkingCard, { a: OLD_PO_ACTIVITY }))).toContain('ta-card');
  });
  it('끝난 답의 행동 요약: 없거나 망가진 값이면 그리지 않는다', () => {
    for (const act of [...WEIRD, { count: 2, ms: 1000, steps: 'x' }]) expect(() => renderToString(createElement(TA.ActivitySummary, { act }))).not.toThrow();
    expect(renderToString(createElement(TA.ActivitySummary, { act: { count: 2, ms: 72000, steps: [] } }))).toContain('ta-sum');
    expect(renderToString(createElement(TA.ActivitySummary, { act: null }))).toBe('');
  });
  it('로그인 진행 띠: 옛 서버(loginWaiting 없음·acctUsage 없음)면 그리지 않는다', async () => {
    const A = await import('../web/src/Accounts.tsx');
    const draw = (acctUsage: unknown) => renderToString(createElement(A.LoginBanner, { snap: { acctUsage } as never, r: { name: 'home' } }));
    for (const u of [undefined, {}, { accounts: [{ id: 'a', name: '가' }], lead: {}, team: {} }]) expect(draw(u)).toBe('');
    expect(draw({ accounts: [{ id: 'a', name: '가', loginWaiting: true }], lead: {}, team: {} })).toContain('#settings/accounts/a');
  });
  it('로그인 풀림: 막힌 계정이 있고 기다리는 곳이 있을 때만 띠 · 옛 서버(blockedAt 없음)면 없음 · 만료 임박은 7일 안만', async () => {
    const A = await import('../web/src/Accounts.tsx');
    const { sideNote } = await import('../web/src/chan.ts');
    const draw = (x: object, lead: object, teams?: unknown) => renderToString(createElement(A.LoginBanner, { snap: { teams, acctUsage: { accounts: [{ id: 'a', name: '가', ...x }], lead, team: {} } } as never, r: { name: 'home' } }));
    const b = { blockedAt: '2026-12-24T00:00:00.000Z' };
    const held = { state: 'paused', pause_kind: 'login' };
    expect(draw({}, { o: 'a' }, [held])).toBe('');
    expect(draw(b, {}, [])).toBe(''); // 다른 계정으로 바꿔 쓰는 중
    expect(draw(b, { o: 'a' })).toContain('#settings/accounts/a');
    expect(draw(b, {}, [held])).toContain('#settings/accounts/a');
    expect(sideNote({ id: 't', ...held } as never, 0)).toMatchObject({ cls: 't-pause' });
    const now = Date.parse('2026-12-24T00:00:00Z');
    expect([null, undefined, 'x', '2026-12-23T00:00:00Z', '2027-01-20T00:00:00Z', '2026-12-30T00:00:00Z', '2026-12-24T05:00:00Z'].map((x) => A.expirySoon(x, now))).toEqual([null, null, null, null, null, 6, 1]);
  });
  it('다른 팀 기다림: 옛 서버(waiting_on 없음)·엉뚱한 값에도 던지지 않는다', async () => {
    const W = await import('../web/src/chan.ts');
    const { WaitLines } = await import('../web/src/Progress.tsx');
    const base = { id: 'tm', state: 'paused', pause_kind: 'deps' };
    for (const v of [base, { ...base, waiting_on: null }, { ...base, waiting_on: [] }]) { expect(W.waitText(v as never)).toBe(''); expect(() => renderToString(createElement(WaitLines, { tm: v as never }))).not.toThrow(); }
    expect(W.sideNote(base as never, 0)).toMatchObject({ cls: 't-pause' });
    expect(W.dotOf(base as never)).toBe('pause');
  });
  it('나누기 정책: 옛 서버(split 없음)·엉뚱한 값이면 그리지 않는다', async () => {
    const { SplitLine, SplitCard } = await import('../web/src/Split.tsx');
    for (const v of [undefined, null, 'x', {}]) expect(renderToString(createElement(SplitLine, { s: v as never }))).toBe('');
    expect(renderToString(createElement(SplitCard, { o: { id: 'o' } as never, v: undefined, ro: false }))).toBe('');
  });
  it('뒤에서 도는 작업: 옛 서버(background 없음)·엉뚱한 값이면 그리지 않는다 · 있으면 「답변 완료」와 끄기', async () => {
    const { PoDock, TeamBackground } = await import('../web/src/Dock.tsx');
    for (const v of [undefined, null, 'x', {}, [null, 1, {}]]) {
      expect(renderToString(createElement(PoDock, { busy: false, activity: null, background: v } as never))).toBe('');
      expect(renderToString(createElement(TeamBackground, { id: 't', tasks: v }))).toBe('');
    }
    const one = [{ id: 'b1', description: '확인용 서버', command: 'python3 -m http.server', since: '2026-12-23T00:00:00.000Z' }];
    const h = renderToString(createElement(PoDock, { busy: false, activity: null, background: one } as never));
    expect(h).toMatch(/답변 완료 · 뒤에서 도는 작업 1개|Answered · 1 background/);
    expect(renderToString(createElement(TeamBackground, { id: 't', tasks: one }))).toContain('http.server');
  });
  it('정규화: 옛 모양 → 빈 steps, 서버 버전이 없으면 재시작 필요', () => {
    expect(C.normActivity(OLD_PO_ACTIVITY)).toMatchObject({ steps: [], total: 0, step: 'hivelane: archive_team' });
    expect(C.normSteps([{ tool: 'Bash', at: 'x' }, { tool: 1 }])).toHaveLength(1);
    expect(C.normTurnActivity({ count: 0, ms: 1 })).toBeNull();
    expect(C.needsRestart({})).toBe(API_VERSION > 1);
    expect(C.needsRestart({ api: API_VERSION })).toBe(false);
    expect(C.apiAtLeast({}, 2)).toBe(false);
  });
});

/** 서버 → 화면으로 가는 데이터 선언(바뀌면 API_VERSION 을 올리고 위 호환 테스트에 옛 모양을 더한다) */
const WATCHED = ['StateSnapshot', 'PoActivity', 'TurnActivity', 'TurnStep', 'ChatView', 'AcctUsageSnap', 'TeamView', 'TeamProgressView', 'TodoView', 'TodoCounts', 'TodoList', 'TodoDetail'];
function shapeHash(): string {
  const src = readFileSync(join(import.meta.dirname, '..', 'shared', 'types.ts'), 'utf8');
  const parts = WATCHED.map((n) => {
    const m = src.match(new RegExp(`export (interface|type) ${n}\\b[\\s\\S]*?\\n}\\n|export type ${n}\\b[^\\n]*\\n`));
    // 주석은 빼고(설명만 바뀐 것은 모양 변화가 아님) 공백을 줄여 비교
    return `${n}:${(m?.[0] ?? '').replace(/\/\*\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '').replace(/\s+/g, ' ')}`;
  });
  return createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 16);
}

describe('데이터 모양이 바뀌면 API_VERSION 을 올린다', () => {
  it('shared/types.ts 의 서버→화면 선언 지문이 이 API_VERSION 에 기록된 것과 같다', () => {
    const file = join(import.meta.dirname, 'fixtures', 'api-shape.json');
    const rec = JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>;
    const now = shapeHash();
    expect(rec[String(API_VERSION)], `서버→화면 데이터 모양이 바뀌었습니다(지문 ${now}). shared/apiVersion.ts 의 API_VERSION 을 올리고, 화면이 옛 서버 데이터도 견디는지 tests/apiCompat.test.ts 에 옛 모양을 더한 뒤 tests/fixtures/api-shape.json 에 「"새 버전": "${now}"」를 기록하세요.`).toBe(now);
  });
});
