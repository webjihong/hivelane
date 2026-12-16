/**
 * 단축키: 동작 목록(기본 키) · 이 기기에 저장한 바꾼 키(localStorage hl.shortcuts) · 전역 키 처리 한 곳.
 * 키 이름은 자판 배열과 상관없이 e.code 로 정한다(한글 입력 중에도 ⌘K 가 「ㅏ」가 되지 않게).
 *
 * 예외 규칙:
 *  - 입력칸·터미널에 글자를 치는 중에는 ⌘(Mod) 이 들어간 조합만 동작한다(그냥 글자·Shift+글자는 그대로 입력).
 *  - 터미널 안에서는 Ctrl 만 쓴 조합(Ctrl+C·Ctrl+D …)은 늘 셸 몫이라 단축키로 쓰지 않는다.
 *  - 한글 조합 중(isComposing)에는 아무것도 하지 않는다.
 */
import { box } from './store.ts';

export type ShortcutGroup = 'general' | 'ai' | 'terminal' | 'snippet' | 'script';
export interface ShortcutDef { id: string; group: ShortcutGroup; label: string; keys: string[]; fixed?: boolean }

const MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

/** 기본 단축키(라벨은 한국어 키 — 화면에서 t() 로 번역) */
export const DEFAULTS: ShortcutDef[] = [
  { id: 'help', group: 'general', label: '단축키 도움말', keys: ['Mod+/'] },
  { id: 'nav.now', group: 'general', label: '「지금 볼 것」으로', keys: ['Mod+0'] },
  { id: 'nav.lead', group: 'ai', label: '총괄 대화로', keys: ['Mod+Shift+L'] },
  { id: 'nav.switch', group: 'general', label: 'AI ↔ 터미널 전환', keys: ['Mod+J'] },
  { id: 'nav.settings', group: 'general', label: '설정 열기', keys: ['Mod+,'] },
  ...Array.from({ length: 9 }, (_, i) => ({ id: `org.${i + 1}`, group: 'ai' as const, label: `조직 ${i + 1}로 전환`, keys: [`Mod+${i + 1}`] })),
  { id: 'chat.inject', group: 'ai', label: '생각 중에 보낼 때: 지금 작업에 반영', keys: ['Mod+Enter'] },
  { id: 'chat.first', group: 'ai', label: '생각 중에 보낼 때: 멈추고 먼저 처리', keys: ['Mod+Shift+Enter'] },
  { id: 'team.next', group: 'ai', label: '다음 팀 채널', keys: ['Mod+Alt+↓'] },
  { id: 'team.prev', group: 'ai', label: '이전 팀 채널', keys: ['Mod+Alt+↑'] },
  { id: 'term.new', group: 'terminal', label: '새 터미널(같은 그룹)', keys: ['Mod+T'] },
  { id: 'term.splitRight', group: 'terminal', label: '오른쪽으로 나누기', keys: ['Mod+D'] },
  { id: 'term.splitDown', group: 'terminal', label: '아래로 나누기', keys: ['Mod+Shift+D'] },
  { id: 'term.next', group: 'terminal', label: '다음 터미널 탭', keys: ['Mod+Shift+]'] },
  { id: 'term.prev', group: 'terminal', label: '이전 터미널 탭', keys: ['Mod+Shift+['] },
  { id: 'term.nextGroup', group: 'terminal', label: '다음 터미널 그룹', keys: ['Mod+Alt+→'] },
  { id: 'term.prevGroup', group: 'terminal', label: '이전 터미널 그룹', keys: ['Mod+Alt+←'] },
  { id: 'term.close', group: 'terminal', label: '지금 터미널 닫기', keys: ['Mod+Shift+W'] },
  { id: 'term.search', group: 'terminal', label: '터미널 출력 검색', keys: ['Mod+F'] },
  { id: 'term.snippets', group: 'terminal', label: '명령 조각 창 열기', keys: ['Mod+Shift+S'] },
  { id: 'term.float', group: 'terminal', label: '지금 터미널 띄우기 / 다시 붙이기', keys: ['Mod+Shift+P'] },
  { id: 'runs.recent', group: 'general', label: '최근 실행(실행 패널)', keys: ['Mod+Shift+R'] },
];

const KEY = 'hl.shortcuts';
/** 바꾼 키: 동작 id → 키 목록(빈 배열 = 끔) */
export const overrides = box<Record<string, string[]>>(load());
function load(): Record<string, string[]> {
  try { const v = JSON.parse(localStorage.getItem(KEY) ?? '{}') as unknown; return v && typeof v === 'object' ? (v as Record<string, string[]>) : {}; } catch { return {}; }
}
function save(o: Record<string, string[]>): void { overrides.set(o); try { localStorage.setItem(KEY, JSON.stringify(o)); } catch { /* 저장 안 됨 */ } }

/** 동작의 지금 키(바꾼 것 → 기본) */
export function keysOf(id: string, defs: ShortcutDef[] = DEFAULTS): string[] {
  const o = overrides.get()[id];
  if (Array.isArray(o)) return o;
  return defs.find((d) => d.id === id)?.keys ?? [];
}
/** 키 바꾸기(빈 배열 = 끔) · 같은 키를 쓰던 다른 동작은 그 키를 뺀다(겹치지 않게) */
export function setKeys(id: string, keys: string[], defs: ShortcutDef[] = DEFAULTS): string[] {
  const o = { ...overrides.get(), [id]: keys };
  const freed: string[] = [];
  for (const k of keys) for (const d of defs) {
    if (d.id === id) continue;
    const cur = Array.isArray(o[d.id]) ? o[d.id]! : d.keys;
    if (cur.includes(k)) { o[d.id] = cur.filter((x) => x !== k); freed.push(d.id); }
  }
  save(o);
  return freed;
}
export function resetKeys(id?: string): void { if (!id) { save({}); return; } const o = { ...overrides.get() }; delete o[id]; save(o); }
/** 이 키를 쓰는 다른 동작(겹침 경고) */
export function conflictOf(key: string, except: string, defs: ShortcutDef[] = DEFAULTS): ShortcutDef | null {
  return defs.find((d) => d.id !== except && keysOf(d.id, defs).includes(key)) ?? null;
}

const CODE: Record<string, string> = {
  Slash: '/', Comma: ',', Period: '.', Semicolon: ';', Quote: "'", BracketLeft: '[', BracketRight: ']', Backslash: '\\', Minus: '-', Equal: '=', Backquote: '`',
  ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', Space: 'Space', Enter: 'Enter', Tab: 'Tab', Escape: 'Esc', Backspace: '⌫', Delete: 'Del',
};
/** 키 이벤트 → 「Mod+Shift+K」(수정 키만 눌렀으면 null) */
export function comboOf(e: Pick<KeyboardEvent, 'code' | 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>): string | null {
  const c = e.code ?? '';
  if (/^(Meta|Control|Alt|Shift|OS)(Left|Right)?$/.test(c) || ['Meta', 'Control', 'Alt', 'Shift'].includes(e.key)) return null;
  const k = c.startsWith('Key') ? c.slice(3) : c.startsWith('Digit') ? c.slice(5) : c.startsWith('Numpad') && /\d$/.test(c) ? c.slice(-1) : /^F\d+$/.test(c) ? c : CODE[c] ?? (e.key?.length === 1 ? e.key.toUpperCase() : e.key || c);
  const mod = MAC ? e.metaKey : e.ctrlKey;
  const ctrl = MAC ? e.ctrlKey : false;
  return [mod && 'Mod', ctrl && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift', k].filter(Boolean).join('+');
}
/** 보이는 이름: Mod → ⌘(맥) / Ctrl */
export function prettyKey(k: string): string {
  return k.split('+').map((p) => (p === 'Mod' ? (MAC ? '⌘' : 'Ctrl') : p === 'Ctrl' ? '⌃' : p === 'Alt' ? (MAC ? '⌥' : 'Alt') : p === 'Shift' ? '⇧' : p)).join(MAC ? '' : '+');
}

/* ---------- 실행: 화면 부품이 자기 동작을 등록 ---------- */
type Handler = () => void;
const handlers = new Map<string, Set<Handler>>();
export function onShortcut(id: string, fn: Handler): () => void {
  let s = handlers.get(id);
  if (!s) { s = new Set(); handlers.set(id, s); }
  s.add(fn);
  return () => { s!.delete(fn); };
}
/** 명령 조각·스크립트처럼 그때그때 생기는 항목(설정 화면·도움말에도 보임) */
export const dynamicDefs = box<ShortcutDef[]>([]);
export const allDefs = (): ShortcutDef[] => [...DEFAULTS, ...dynamicDefs.get()];

/** 지금 포커스가 글자 입력 중인가(입력칸·편집 가능 영역·터미널) */
export function typingTarget(el: Element | null): 'terminal' | 'input' | null {
  if (!el) return null;
  if (el.closest('.xterm')) return 'terminal';
  const tag = el.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT' || (el as HTMLElement).isContentEditable) return 'input';
  if (tag === 'INPUT') { const ty = (el as HTMLInputElement).type; return ['checkbox', 'radio', 'button', 'submit', 'range', 'color'].includes(ty) ? null : 'input'; }
  return null;
}

/** 이 키 입력을 단축키로 볼지(예외 규칙) — 순수 함수(테스트용) */
export function shouldHandle(combo: string, where: 'terminal' | 'input' | null, composing: boolean): boolean {
  if (composing) return false;
  const hasMod = combo.split('+').includes('Mod');
  if (where && !hasMod) return false; // 입력·터미널 중엔 ⌘ 조합만
  if (where === 'terminal' && combo.startsWith('Ctrl+')) return false; // Ctrl 조합은 셸 몫
  return true;
}

/** 전역 키 처리(앱이 한 번 붙인다) · 잡았으면 true */
export function dispatchKey(e: KeyboardEvent): boolean {
  if (e.isComposing || e.keyCode === 229) return false;
  const where = typingTarget(document.activeElement);
  // 도움말: 입력 중이 아닐 때 「?」 하나로도
  if (!where && e.key === '?' && !e.metaKey && !e.ctrlKey && !e.altKey) { const hs = handlers.get('help'); if (hs?.size) { e.preventDefault(); hs.forEach((h) => h()); return true; } }
  const combo = comboOf(e);
  if (!combo || !shouldHandle(combo, where, false)) return false;
  const defs = allDefs();
  for (const d of defs) {
    if (!keysOf(d.id, defs).includes(combo)) continue;
    const hs = handlers.get(d.id);
    if (!hs?.size) continue;
    e.preventDefault();
    e.stopPropagation();
    hs.forEach((h) => h());
    return true;
  }
  return false;
}
