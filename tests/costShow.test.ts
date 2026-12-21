/** 비용($) 표시 설정 — 첫 실행 기본값 · 지시서 분기 · 과거 실측 글 · 화면 Cost 켬/끔 · 고정 영역 0개 항목 링크 숨김 */
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { beforeAll, describe, expect, it } from 'vitest';
import { costShown, decideShowCost, setCostShown as setServerCost } from '../server/costShow.ts';
import { costRule, pmPrompt } from '../server/agents/prompts.ts';

// 화면 모듈이 불러올 때 만지는 브라우저 전역(서버 렌더용 최소한)
const mem = new Map<string, string>();
const g = globalThis as Record<string, unknown>;
g.localStorage ??= { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) };
g.window ??= { addEventListener: () => {}, removeEventListener: () => {}, scrollTo: () => {}, matchMedia: () => ({ matches: false, addEventListener: () => {} }) };
g.location ??= { hash: '', search: '', pathname: '/', href: 'http://localhost/' };
g.history ??= { replaceState: () => {} };

let UI: typeof import('../web/src/ui.tsx');
let D: typeof import('../web/src/Dock.tsx');
beforeAll(async () => { UI = await import('../web/src/ui.tsx'); D = await import('../web/src/Dock.tsx'); });

describe('비용 표시 — 서버', () => {
  it('첫 실행 기본값: API 키 계정이 하나라도 있으면 켬, 모두 구독이면 끔, 모르면 나중에', () => {
    expect(decideShowCost(['claude.ai', 'claude.ai'], false)).toBe(false);
    expect(decideShowCost(['claude.ai', 'api_key'], false)).toBe(true);
    expect(decideShowCost([null, null], false)).toBeNull();
    expect(decideShowCost([null], true)).toBe(true);
  });
  it('지시서: 끄면 보고·예상에 $ 금지 규칙, 켜면 예상 비용 포함', () => {
    setServerCost(() => false);
    expect(costShown()).toBe(false);
    expect(costRule()).toContain('$ 금액을 쓰지 않는다');
    const off = pmPrompt({ roles: [], project: null, standing: false });
    expect(off).toContain('$ 금액을 쓰지 않는다');
    expect(off).not.toContain('(예상 비용 $N)');
    setServerCost(() => true);
    expect(pmPrompt({ roles: [], project: null, standing: false })).toContain('(예상 비용 $N)');
  });
});

describe('비용 표시 — 화면', () => {
  it('Cost: 끄면 아무것도 안 그림(구분 글자 포함), 켜면 「API 환산 $」', () => {
    UI.setCostShown(false);
    expect(renderToString(createElement(UI.Cost, { usd: 12.5, sep: ' · ' }))).toBe('');
    UI.setCostShown(true);
    const html = renderToString(createElement(UI.Cost, { usd: 12.5, sep: ' · ' }));
    expect(html).toContain('$12.50');
    expect(html).toContain(' · ');
    expect(UI.costShownIn({ settings: { showCost: null } })).toBe(false);
  });
});

describe('고정 영역 — 0개 항목은 링크·펼침 없음', () => {
  it('행동 0개(새 차례 직후)면 「행동」 링크가 없고, 생기면 꺾쇠·툴팁·aria-expanded 가 있는 링크 · 기본 펼침(행동 카드가 바로 보임)', () => {
    const since = new Date().toISOString();
    const empty = renderToString(createElement(D.PoDock, { busy: true, activity: { since, progress: null, step: null, steps: [], total: 0 } }));
    expect(empty).not.toContain('dk-link');
    const one = renderToString(createElement(D.PoDock, { busy: true, activity: { since, progress: null, step: null, steps: [{ tool: 'Read', at: since, end: null, ok: null, title: 'a.ts 읽기' }], total: 1 } }));
    expect(one).toContain('dk-link');
    expect(one).toContain('aria-expanded="true"');
    expect(one).toContain('▴'); expect(one).toContain('dk-split'); expect(one).toContain('dk-st-tool');
    // 대기열이 0 이면 대기 링크 없음 · 아무 상태도 없으면 고정 영역 자체가 없음
    expect(renderToString(createElement(D.PoDock, { busy: false, activity: null, queue: { items: [], resume: null, cancelled: [] }, watches: [] }))).toBe('');
  });
});
