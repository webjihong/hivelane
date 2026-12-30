/** 휴대폰 「생각 중」 카드: 접은 선택을 맥과 따로 기억 · 접어도 허락 기다림이 보임 · 밀기와 누름 구분 · 키보드 */
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isTap, keyboardUp } from '../web/src/mobile.ts';

const mem = new Map<string, string>();
beforeEach(() => {
  mem.clear(); mem.set('hl-lang', 'ko');
  vi.resetModules();
  vi.stubGlobal('localStorage', { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) });
  vi.stubGlobal('location', { hash: '', search: '', pathname: '/', href: 'http://localhost/' });
  vi.stubGlobal('window', { addEventListener: () => {}, removeEventListener: () => {} });
});
afterEach(() => vi.unstubAllGlobals());

const at = '2026-12-31T00:00:00Z';
const activity = { since: at, phase: { kind: 'model', since: at }, progress: null, step: null, steps: [{ tool: 'Bash', at, end: at, ok: true, title: '시험 실행' }], total: 6 };
const ap = { id: 'a1', org_id: 'o', team_id: null, who: 'po', service: 'notion', label: 'Notion', tool: 'mcp__notion__update', cls: 'write', preview: '', created_at: at };
async function draw(phone: boolean, approvals: unknown[] = [], act: unknown = activity) {
  vi.stubGlobal('matchMedia', () => ({ matches: phone, addEventListener: () => {}, removeEventListener: () => {} }));
  const { PoDock } = await import('../web/src/Dock.tsx');
  return renderToString(createElement(PoDock, { busy: true, activity: act, approvals: approvals as never })).replace(/<!-- -->/g, '');
}

describe('휴대폰 「생각 중」 카드', () => {
  it('처음엔 펼침 · 접은 선택이 있으면 새 차례에도 한 줄만', async () => {
    expect(await draw(true)).toMatch(/aria-expanded="true"[\s\S]*시험 실행/);
    vi.resetModules(); mem.set('hl.dock.open.phone', '0');
    for (const a of [activity, { ...activity, since: '2026-12-31T01:00:00Z', steps: [], total: 0 }]) {
      const h = await draw(true, [], a);
      expect(h).toContain('aria-expanded="false"');
      expect(h).not.toContain('dk-mb');
    }
  });
  it('맥과 휴대폰은 서로의 선택을 따르지 않는다', async () => {
    mem.set('hl.dock.open.phone', '0');
    expect(await draw(false)).toContain('시험 실행');
    vi.resetModules(); mem.clear(); mem.set('hl.dock.open', '0');
    expect(await draw(true)).toContain('시험 실행');
    vi.resetModules();
    expect(await draw(false)).not.toContain('시험 실행');
  });
  it('접어도 허락 기다림과 카드로 가는 단추가 보인다', async () => {
    mem.set('hl.dock.open.phone', '0');
    const h = await draw(true, [ap]);
    expect(h).toContain('aria-expanded="false"');
    expect(h).toContain('허락 기다림: Notion');
    expect(h).toContain('카드 보기');
  });
  it('밀다가 뗀 것은 누름이 아니다', () => {
    expect(isTap({ x: 10, y: 10 }, { clientX: 14, clientY: 13, detail: 1 })).toBe(true);
    expect(isTap({ x: 10, y: 10 }, { clientX: 10, clientY: 40, detail: 1 })).toBe(false);
    expect(isTap({ x: 10, y: 10 }, { clientX: 0, clientY: 0, detail: 0 })).toBe(true);
  });
  it('글 칸에 있고 높이가 크게 줄었을 때만 키보드로 본다', () => {
    expect(keyboardUp({ typing: true, full: 844, seen: 500 })).toBe(true);
    expect(keyboardUp({ typing: true, full: 844, seen: 780 })).toBe(false);
    expect(keyboardUp({ typing: false, full: 844, seen: 500 })).toBe(false);
  });
});
