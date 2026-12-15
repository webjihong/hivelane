import { beforeAll, describe, expect, it } from 'vitest';

// 화면 모듈이 불러올 때 만지는 브라우저 전역(최소한)
const mem = new Map<string, string>();
const g = globalThis as Record<string, unknown>;
g.localStorage ??= { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) };
g.window ??= { addEventListener: () => {}, removeEventListener: () => {}, scrollTo: () => {} };
g.location ??= { hash: '', search: '', pathname: '/', href: 'http://localhost/' };
g.history ??= { replaceState: () => {} };

let S: typeof import('../web/src/shortcuts.ts');
let T: typeof import('../web/src/typeToInput.ts');
beforeAll(async () => { S = await import('../web/src/shortcuts.ts'); T = await import('../web/src/typeToInput.ts'); });

const ev = (code: string, key: string, m: Partial<Record<'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey', boolean>> = {}) => ({ code, key, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...m });
const MOD = /Mac/.test(String((globalThis as { navigator?: { platform?: string } }).navigator?.platform ?? '')) ? 'metaKey' : 'ctrlKey';

describe('단축키', () => {
  it('키 이름은 자판 배열과 무관(e.code): 한글 입력 중 ⌘K 도 「Mod+K」, 수정 키만이면 null', () => {
    expect(S.comboOf(ev('KeyK', 'ㅏ', { [MOD]: true }))).toBe('Mod+K');
    expect(S.comboOf(ev('Digit3', '3', { [MOD]: true }))).toBe('Mod+3');
    expect(S.comboOf(ev('BracketRight', '}', { [MOD]: true, shiftKey: true }))).toBe('Mod+Shift+]');
    expect(S.comboOf(ev('ArrowDown', 'ArrowDown', { [MOD]: true, altKey: true }))).toBe('Mod+Alt+↓');
    expect(S.comboOf(ev('ShiftLeft', 'Shift', { shiftKey: true }))).toBeNull();
  });
  it('예외 규칙: 입력칸·터미널에선 ⌘ 조합만 · 터미널의 Ctrl 조합은 셸 몫 · 한글 조합 중엔 아무것도', () => {
    expect(S.shouldHandle('Mod+T', 'terminal', false)).toBe(true);
    expect(S.shouldHandle('T', 'input', false)).toBe(false);
    expect(S.shouldHandle('Shift+/', 'terminal', false)).toBe(false);
    expect(S.shouldHandle('Ctrl+C', 'terminal', false)).toBe(false);
    expect(S.shouldHandle('Alt+↓', null, false)).toBe(true);
    expect(S.shouldHandle('Mod+K', null, true)).toBe(false);
  });
  it('바꾸기·겹침: 다른 동작이 쓰던 키를 주면 그쪽에서 뺀다 · 기본값 되돌리기 · 끄기', () => {
    S.resetKeys();
    expect(S.keysOf('nav.lead')).toEqual(['Mod+Shift+L']);
    expect(S.conflictOf('Mod+T', 'nav.lead')?.id).toBe('term.new');
    const freed = S.setKeys('nav.lead', ['Mod+T']);
    expect(freed).toEqual(['term.new']);
    expect(S.keysOf('nav.lead')).toEqual(['Mod+T']);
    expect(S.keysOf('term.new')).toEqual([]);
    S.resetKeys('term.new');
    expect(S.keysOf('term.new')).toEqual(['Mod+T']);
    S.setKeys('help', []);
    expect(S.keysOf('help')).toEqual([]);
    S.resetKeys();
    expect(S.keysOf('nav.lead')).toEqual(['Mod+Shift+L']);
    expect(JSON.parse(mem.get('hl.shortcuts') ?? '{}')).toEqual({});
  });
  it('기존 단축키 ⌘1~9(조직 전환)·⌘F(터미널 검색)가 목록에 있다', () => {
    for (let i = 1; i <= 9; i++) expect(S.keysOf(`org.${i}`)).toEqual([`Mod+${i}`]);
    expect(S.keysOf('term.search')).toEqual(['Mod+F']);
    // 기본 키끼리는 겹치지 않는다
    const all = S.DEFAULTS.flatMap((d) => d.keys);
    expect(new Set(all).size).toBe(all.length);
  });
});

describe('AI 탭에서 바로 입력', () => {
  const base = { aiScreen: true, typing: false, selection: false, dialog: false };
  const k = (key: string, m: Partial<{ metaKey: boolean; ctrlKey: boolean; altKey: boolean; isComposing: boolean; keyCode: number }> = {}) => ({ key, metaKey: false, ctrlKey: false, altKey: false, isComposing: false, keyCode: 0, ...m });
  it('글자·한글 조합 시작은 입력창으로', () => {
    expect(T.shouldRedirect(k('a'), base)).toBe(true);
    expect(T.shouldRedirect(k('ㅎ'), base)).toBe(true);
    expect(T.shouldRedirect(k('Process', { keyCode: 229 }), base)).toBe(true);
  });
  it('예외: 다른 입력칸·글자 선택 중·⌘ 조합·창이 떠 있음·AI 화면 아님·글자가 아닌 키·?(도움말)', () => {
    expect(T.shouldRedirect(k('a'), { ...base, typing: true })).toBe(false);
    expect(T.shouldRedirect(k('a'), { ...base, selection: true })).toBe(false);
    expect(T.shouldRedirect(k('c', { metaKey: true }), base)).toBe(false);
    expect(T.shouldRedirect(k('a'), { ...base, dialog: true })).toBe(false);
    expect(T.shouldRedirect(k('a'), { ...base, aiScreen: false })).toBe(false);
    for (const key of ['Enter', 'Tab', 'ArrowDown', 'Escape', ' ', '?']) expect(T.shouldRedirect(k(key), base)).toBe(false);
  });
});
