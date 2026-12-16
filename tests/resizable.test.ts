import { beforeAll, describe, expect, it } from 'vitest';

const mem = new Map<string, string>();
const g = globalThis as Record<string, unknown>;
g.localStorage ??= { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) };
g.window ??= { addEventListener: () => {}, removeEventListener: () => {}, scrollTo: () => {}, innerWidth: 1440, innerHeight: 900 };

let R: typeof import('../web/src/Resizable.tsx');
beforeAll(async () => { R = await import('../web/src/Resizable.tsx'); });
const L = { minW: 420, minH: 200, maxW: 1296, maxH: 765 };
const g0 = { right: 100, bottom: 100, w: 700, h: 400 };

describe('크기·위치 공통 부품', () => {
  it('네 변: 왼쪽·위는 반대쪽 고정, 오른쪽·아래는 그쪽 거리가 줄며 커짐 · 최소·최대', () => {
    expect(R.resizeGeo(g0, 'l', -50, 0, L)).toEqual({ right: 100, bottom: 100, w: 750, h: 400 });
    expect(R.resizeGeo(g0, 'r', 50, 0, L)).toEqual({ right: 50, bottom: 100, w: 750, h: 400 });
    expect(R.resizeGeo(g0, 't', 0, -30, L)).toEqual({ right: 100, bottom: 100, w: 700, h: 430 });
    expect(R.resizeGeo(g0, 'b', 0, 30, L)).toEqual({ right: 100, bottom: 70, w: 700, h: 430 });
    expect(R.resizeGeo(g0, 'br', 40, 40, L)).toEqual({ right: 60, bottom: 60, w: 740, h: 440 });
    expect(R.resizeGeo(g0, 'tl', 900, 900, L)).toMatchObject({ w: 420, h: 200 });
    expect(R.resizeGeo(g0, 'r', 400, 0, L).right).toBe(0); // 화면 밖으로 안 나감
  });
  it('화면 안으로 · 가장자리 가까우면 붙음(스냅)', () => {
    expect(R.fitGeo({ right: -50, bottom: 2000, w: 700, h: 400 }, 1440, 900)).toEqual({ right: 0, bottom: 500, w: 700, h: 400 });
    expect(R.fitGeo({ right: 12, bottom: 485, w: 700, h: 400 }, 1440, 900, R.SNAP)).toEqual({ right: 0, bottom: 500, w: 700, h: 400 });
    expect(R.fitGeo({ right: 300, bottom: 300, w: 700, h: 400 }, 1440, 900, R.SNAP)).toEqual({ right: 300, bottom: 300, w: 700, h: 400 });
  });
});
