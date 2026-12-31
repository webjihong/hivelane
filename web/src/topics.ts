/** 「주제별 진행」의 묶음과 개수. 화면과 무관한 계산만 둔다 — 시험에서 그대로 부른다 */
import type { TodoView } from '../../shared/types.ts';

export type Stage = 'ready' | 'make' | 'check' | 'ship';
export const STAGES: Stage[] = ['ready', 'make', 'check', 'ship'];
/** 남은 일의 단계. 답이 필요한 것(ask)·끝난 것·취소는 단계가 없다(「정할 것」으로 따로 센다) */
export function stageOf(x: Pick<TodoView, 'state' | 'prod_left'>): Stage | null {
  return x.state === 'ready' ? 'ready' : x.state === 'sent' || x.state === 'doing' ? 'make' : x.state === 'check' ? (x.prod_left ? 'ship' : 'check') : null;
}
export type Counts = Record<Stage, number>;
export function countsOf(xs: TodoView[]): Counts & { total: number } {
  const n = { ready: 0, make: 0, check: 0, ship: 0, total: 0 };
  for (const x of xs) { const s = stageOf(x); if (s) { n[s]++; n.total++; } }
  return n;
}

/** 화면의 탭: 대기·진행(시작 전 · 만드는 중 · 확인 중) / 배포 대기 */
export type Tab = 'work' | 'ship';
export const TAB_STAGES: Record<Tab, Stage[]> = { work: ['ready', 'make', 'check'], ship: ['ship'] };
export const tabOf = (x: Pick<TodoView, 'state' | 'prod_left'>): Tab | null => { const s = stageOf(x); return s && (s === 'ship' ? 'ship' : 'work'); };

export interface Topic { /** 주제 이름 그대로 · 비었으면 '' */ key: string; asks: number; n: Counts & { total: number }; /** 남은 일: 만드는 중 → 확인 중 → 시작 전(보내는 순서) */ items: TodoView[] }
const RANK: Record<Stage, number> = { make: 0, check: 1, ready: 2, ship: 0 };
/** 그 탭의 할 일만 주제마다 묶는다(그 탭에 일이 없는 주제는 빠진다). 정할 것은 「대기·진행」에서만 센다. 이름이 조금 달라도 합치지 않는다. 순서: 정할 것 있는 주제 → 남은 일 많은 순 → 이름 · 주제가 빈 것은 늘 맨 뒤 */
export function topicsOf(xs: TodoView[], tab: Tab): Topic[] {
  const by = new Map<string, TodoView[]>();
  for (const x of xs) {
    if (tabOf(x) !== tab && !(tab === 'work' && x.state === 'ask')) continue;
    const k = x.area.trim(); const l = by.get(k);
    if (l) l.push(x); else by.set(k, [x]);
  }
  const rank = (x: TodoView) => RANK[stageOf(x)!] + (x.state === 'sent' ? 0.5 : 0);
  return [...by].map(([key, l]) => {
    const items = l.filter((x) => x.state !== 'ask');
    return { key, asks: l.length - items.length, n: countsOf(items), items: items.sort((a, b) => rank(a) - rank(b)) };
  }).filter((g) => g.n.total > 0).sort((a, b) => Number(!a.key) - Number(!b.key) || Number(!a.asks) - Number(!b.asks) || b.n.total - a.n.total || a.key.localeCompare(b.key));
}

/* ---------- 고른 탭 · 탭마다 펼친 주제: 조직마다 이 기기에 남긴다 ---------- */
const TAB_KEY = (org: string) => `hl-todo-tab:${org}`;
export function loadTab(org: string): Tab { try { return localStorage.getItem(TAB_KEY(org)) === 'ship' ? 'ship' : 'work'; } catch { return 'work'; } }
export function saveTab(org: string, tab: Tab): void { try { localStorage.setItem(TAB_KEY(org), tab); } catch { /* 저장 공간 없음 */ } }
const KEY = (org: string, tab: Tab) => `hl-topics:${org}${tab === 'ship' ? ':ship' : ''}`;
export function loadOpen(org: string, tab: Tab): string[] | null {
  try { const v: unknown = JSON.parse(localStorage.getItem(KEY(org, tab)) ?? 'null'); return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : null; } catch { return null; }
}
export function saveOpen(org: string, tab: Tab, keys: Iterable<string>): void { try { localStorage.setItem(KEY(org, tab), JSON.stringify([...keys].slice(-200))); } catch { /* 저장 공간 없음 */ } }
