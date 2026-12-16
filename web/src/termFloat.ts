/**
 * 떠 있는 터미널 창 상태(이 기기 · localStorage hl.term.float) — 열린 창 목록과 터미널별 위치·크기.
 * 위치는 화면 오른쪽·아래에서의 거리(right·bottom)로 둔다: 공통 크기 손잡이(왼쪽·위 가장자리·왼쪽 위 모서리)가 그대로 맞는다.
 */
import { box, snapshot } from './store.ts';
import { desktop, popMode, poppedTerms } from './desktop.ts';

export interface FloatWin { id: string; right: number; bottom: number; w: number; h: number; z: number; min: boolean }
interface Saved { open: string[]; geo: Record<string, Omit<FloatWin, 'id' | 'z' | 'min'>>; min: string[] }

const KEY = 'hl.term.float';
const DEF = { w: 720, h: 420 };
function load(): Saved { try { const v = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Saved>; return { open: v.open ?? [], geo: v.geo ?? {}, min: v.min ?? [] }; } catch { return { open: [], geo: {}, min: [] }; } }
function persist(list: FloatWin[]): void {
  const prev = load();
  const geo = { ...prev.geo };
  for (const f of list) geo[f.id] = { right: f.right, bottom: f.bottom, w: f.w, h: f.h };
  try { localStorage.setItem(KEY, JSON.stringify({ open: list.map((f) => f.id), geo, min: list.filter((f) => f.min).map((f) => f.id) })); } catch { /* 저장 안 됨 */ }
}

/** 화면 안으로 맞추기(창이 줄었을 때 · 최소 420×200, 최대 화면 90%×85%) */
export function fitWin(f: FloatWin, vw: number, vh: number): FloatWin {
  const w = Math.round(Math.min(vw * 0.9, Math.max(420, f.w)));
  const h = Math.round(Math.min(vh * 0.85, Math.max(200, f.h)));
  return { ...f, w, h, right: Math.round(Math.min(Math.max(0, f.right), Math.max(0, vw - w))), bottom: Math.round(Math.min(Math.max(0, f.bottom), Math.max(0, vh - h))) };
}

let zTop = 100;
const init = (): FloatWin[] => {
  const s = load();
  return s.open.map((id, i) => ({ id, ...(s.geo[id] ?? { right: 24 + i * 24, bottom: 80 + i * 24, ...DEF }), z: ++zTop, min: s.min.includes(id) }));
};
export const floats = box<FloatWin[]>(typeof localStorage === 'undefined' ? [] : init());
// 맥 앱이 독립 창을 못 그렸다고 알리면(서버 화면이 옛 버전) 이번 실행 동안은 앱 안 떠 있는 창으로
if (desktop && !popMode) desktop.onPopFallback?.((key) => { osPopOff = true; if (key.startsWith('term:')) floatTerm(key.slice(5)); });
const set = (fn: (l: FloatWin[]) => FloatWin[]) => { const next = fn(floats.get()); floats.set(next); persist(next); };

/** 맥 앱이면 독립 OS 창, 아니면(브라우저) 앱 안 떠 있는 창 */
let osPopOff = false;
const osPop = (): boolean => !!desktop && !popMode && !osPopOff;
const nameOf = (id: string) => snapshot.get()?.terminals?.terminals.find((x) => x.id === id)?.name ?? 'Terminal';
export const isFloating = (id: string | undefined): boolean => !!id && (floats.get().some((f) => f.id === id) || poppedTerms.get().has(id));
/** 띄우기(이미 떠 있으면 앞으로·펼치기) — 예전 위치·크기를 기억 */
export function floatTerm(id: string): void {
  if (osPop()) { void desktop!.popTerm(id, nameOf(id)); return; }
  if (isFloating(id)) { focusFloat(id); return; }
  const geo = load().geo[id];
  const n = floats.get().length;
  set((l) => [...l, { id, ...(geo ?? { right: 24 + n * 28, bottom: 80 + n * 28, ...DEF }), z: ++zTop, min: false }]);
}
export function focusFloat(id: string): void { if (osPop() && poppedTerms.get().has(id)) { void desktop!.popTerm(id, nameOf(id)); return; } set((l) => l.map((f) => (f.id === id ? { ...f, z: ++zTop, min: false } : f))); }
export function minimizeFloat(id: string, min = true): void { set((l) => l.map((f) => (f.id === id ? { ...f, min, z: min ? f.z : ++zTop } : f))); }
/** 창만 닫기(터미널은 계속 실행) · 다시 붙이기도 이것 + 터미널 화면으로 */
export function closeFloat(id: string): void { if (osPop() && poppedTerms.get().has(id)) { void desktop!.popCloseKey(`term:${id}`); return; } set((l) => l.filter((f) => f.id !== id)); }
export function moveFloat(id: string, p: Partial<Pick<FloatWin, 'right' | 'bottom' | 'w' | 'h'>>): void { set((l) => l.map((f) => (f.id === id ? { ...f, ...p } : f))); }
/** 사라진 터미널(닫힘)의 창은 치운다 */
export function pruneFloats(alive: Set<string>): void { if (floats.get().some((f) => !alive.has(f.id))) set((l) => l.filter((f) => alive.has(f.id))); }
