import { describe, expect, it } from 'vitest';
import { AccountManager } from '../server/accounts.ts';
import type { PlanUsage } from '../server/po/usage.ts';
import { pickAccount, staleMinutes, usageReason, usedWhere } from '../web/src/acctUsage.ts';
import { testEnv } from './helpers.ts';

const NOW = Date.parse('2026-12-08T10:00:00Z');
const view = (pct: number) => ({ available: true, plan: 'Max', windows: [{ key: 'w', label: '주간', pct, resets_at: '2026-12-11T00:00:00Z' }], takenAt: new Date(NOW - 60_000).toISOString(), error: null });

function setup() {
  const { cfg, store } = testEnv();
  const pcts: Record<string, number> = {};
  let made = 0;
  const ids: string[] = [];
  const accounts = new AccountManager({
    cfg, store, onChange: () => {},
    makeUsage: () => { const i = made++; return { get last() { const id = ids[i]; return id && pcts[id] != null ? view(pcts[id]!) : null; }, refresh: async () => {} } as unknown as PlanUsage; },
  });
  const a = accounts.add('개인 계정');
  const b = accounts.add('회사 계정');
  // usage() 는 처음 부를 때 만든다 → 만든 순서대로 id 연결
  for (const id of [a.id, b.id]) { ids.push(id); accounts.usage(id); }
  return { store, accounts, a, b, pcts };
}

describe('상단 토큰 게이지: 지금 보는 곳의 현재 사용 계정', () => {
  it('조직 총괄·팀(PM) 계정이 다르면 각각 · 전환(override) 중이면 바뀐 계정 · 계정별 사용량', () => {
    const { store, accounts, a, b, pcts } = setup();
    pcts[a.id] = 95; pcts[b.id] = 20;
    store.saveSettings({ poAccount: a.id });
    const snap = accounts.usageSnap([{ id: 'o1', po_account: null }, { id: 'o2', po_account: b.id }], [{ id: 't1', account: b.id }, { id: 't2', account: null }]);
    expect(snap.lead).toEqual({ o1: a.id, o2: b.id });
    expect(snap.team.t1).toBe(b.id);
    expect(snap.accounts.find((x) => x.id === a.id)).toMatchObject({ name: '개인 계정', available: true, windows: [{ pct: 95 }] });
    // 한도 초과로 a → b 로 돌려쓰는 중이면 a 를 고른 곳도 b 로 보인다
    store.setKv('acct_override', { [a.id]: { to: b.id, at: new Date().toISOString(), auto: true } });
    expect(accounts.usageSnap([{ id: 'o1', po_account: null }], []).lead.o1).toBe(b.id);
  });

  it('화면 기준 고르기: 팀 화면 → 그 팀 계정, 총괄·그 밖 → 고른 조직 총괄 계정', () => {
    const u = { accounts: [{ id: 'A', name: '개인', provider: 'claude' as const, plan: null, windows: [], takenAt: null, available: true }, { id: 'B', name: '회사', provider: 'claude' as const, plan: null, windows: [], takenAt: null, available: true }], lead: { o1: 'A', o2: 'B' }, team: { t1: 'B' } };
    expect(pickAccount(u, { name: 'po' }, 'o1')).toMatchObject({ acc: { id: 'A' }, scope: 'lead' });
    expect(pickAccount(u, { name: 'po' }, 'o2')?.acc.id).toBe('B');
    expect(pickAccount(u, { name: 'team', id: 't1' }, 'o1')).toMatchObject({ acc: { id: 'B' }, scope: 'team' });
    expect(pickAccount(u, { name: 'now' }, 'o1')?.acc.id).toBe('A');
    expect(pickAccount(undefined, { name: 'po' }, 'o1')).toBeNull();
    expect(usedWhere(u, [{ id: 'o1', name: '렌시스' }, { id: 'o2', name: '게임' }], [{ id: 't1', name: '품질 검수' }])).toEqual({ A: { leads: ['렌시스'], teams: [] }, B: { leads: ['게임'], teams: ['품질 검수'] } });
  });

  it('값이 10분 넘게 오래되면 「n분 전 기준」', () => {
    expect(staleMinutes(new Date(NOW - 3 * 60_000).toISOString(), NOW)).toBeNull();
    expect(staleMinutes(new Date(NOW - 25 * 60_000).toISOString(), NOW)).toBe(25);
    expect(staleMinutes(null, NOW)).toBeNull();
  });

  it('못 읽는 계정은 「모름」 대신 이유: 로그인 필요 · API 키 계정 · 조회 실패 · 확인 중 · 사용 기록 없음', () => {
    const base = { id: 'A', name: 'x', provider: 'claude' as const, plan: null, windows: [], takenAt: null, available: false };
    expect(usageReason({ ...base, available: true })).toBeNull();
    expect(usageReason({ ...base, loggedIn: false })).toBe('login');
    expect(usageReason({ ...base, loggedIn: true, method: 'api_key' })).toBe('apikey');
    expect(usageReason({ ...base, loggedIn: true, method: 'claude.ai', error: 'timeout' })).toBe('error');
    expect(usageReason(base)).toBe('loading');
    expect(usageReason({ ...base, loggedIn: true, method: 'claude.ai', takenAt: new Date(NOW).toISOString() })).toBe('nodata');
  });

  it('계정 상태에 조회 실패 이유·로그인 방식이 실린다', async () => {
    const { cfg, store } = testEnv();
    const accounts = new AccountManager({ cfg, store, onChange: () => {}, makeUsage: () => ({ last: { available: false, plan: null, windows: [], takenAt: null, error: '인증 거절', login: { loggedIn: true, method: 'claude.ai', expiresAt: null, email: null } }, refresh: async () => {} }) as unknown as PlanUsage });
    const a = accounts.add('회사');
    accounts.usage(a.id);
    expect(accounts.usageSnap([], []).accounts.find((x) => x.id === a.id)).toMatchObject({ error: '인증 거절', loggedIn: true, method: 'claude.ai' });
  });
});
