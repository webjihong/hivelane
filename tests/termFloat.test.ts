import { beforeAll, describe, expect, it } from 'vitest';

const mem = new Map<string, string>();
const g = globalThis as Record<string, unknown>;
g.localStorage ??= { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) };
g.window ??= { addEventListener: () => {}, removeEventListener: () => {}, scrollTo: () => {} };
g.location ??= { hash: '', search: '', pathname: '/', href: 'http://localhost/' };
g.history ??= { replaceState: () => {} };

let F: typeof import('../web/src/termFloat.ts');
beforeAll(async () => { F = await import('../web/src/termFloat.ts'); });

describe('떠 있는 터미널 창', () => {
  it('띄우기·맨 위로·접기·닫기(창만) · 위치·크기는 터미널별로 기억', () => {
    F.floatTerm('t1');
    F.floatTerm('t2');
    expect(F.floats.get().map((f) => f.id)).toEqual(['t1', 't2']);
    expect(F.isFloating('t1')).toBe(true);
    const z2 = F.floats.get().find((f) => f.id === 't2')!.z;
    F.focusFloat('t1');
    expect(F.floats.get().find((f) => f.id === 't1')!.z).toBeGreaterThan(z2);
    F.minimizeFloat('t1');
    expect(F.floats.get().find((f) => f.id === 't1')!.min).toBe(true);
    F.floatTerm('t1'); // 이미 떠 있으면 펼치고 앞으로
    expect(F.floats.get().find((f) => f.id === 't1')!.min).toBe(false);
    F.moveFloat('t1', { right: 100, bottom: 50, w: 900, h: 500 });
    F.closeFloat('t1');
    expect(F.isFloating('t1')).toBe(false);
    const saved = JSON.parse(mem.get('hl.term.float')!) as { open: string[]; geo: Record<string, { w: number }> };
    expect(saved.open).toEqual(['t2']);
    expect(saved.geo.t1!.w).toBe(900);
    F.floatTerm('t1'); // 다시 띄우면 예전 위치·크기
    expect(F.floats.get().find((f) => f.id === 't1')).toMatchObject({ right: 100, bottom: 50, w: 900, h: 500 });
  });
  it('사라진 터미널의 창은 치움 · 창이 줄면 화면 안으로(최소 420×200, 최대 90%×85%)', () => {
    F.pruneFloats(new Set(['t2']));
    expect(F.floats.get().map((f) => f.id)).toEqual(['t2']);
    const f = { id: 'x', right: 2000, bottom: 900, w: 3000, h: 50, z: 1, min: false };
    expect(F.fitWin(f, 1440, 900)).toMatchObject({ w: 1296, h: 200, right: 144, bottom: 700 });
  });
});
