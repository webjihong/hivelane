/**
 * 맥 앱(Electron) 다리 — 떠 있는 창을 독립 OS 창으로. 브라우저(127.0.0.1 크롬 등)·휴대폰에는 없으니 앱 안 떠 있는 창으로 대신한다.
 */
import { box } from './store.ts';

interface Bridge {
  popTerm(id: string, name?: string): Promise<boolean>;
  popRun(runId: number, name: string): Promise<boolean>;
  popReady(): Promise<{ id: number; name: string }[]>;
  popClose(): Promise<void>;
  popCloseKey(key: string): Promise<void>;
  popDock(hash: string): Promise<void>;
  popTop(on: boolean): Promise<boolean>;
  popState(): Promise<{ key: string | null; onTop: boolean; reopen: boolean }>;
  popShrink(small: boolean): Promise<void>;
  popReopen(on: boolean): Promise<boolean>;
  onRun(cb: (r: { id: number; name: string }) => void): () => void;
  onPops(cb: (keys: string[]) => void): () => void;
  /** 독립 창을 못 그렸음(옛 서버 화면) → 앱 안 떠 있는 창으로(이 기능 전 맥 앱에는 없음) */
  onPopFallback?(cb: (key: string) => void): () => void;
}
const bridge = (): Bridge | null => { const d = (globalThis as { hlDesktop?: Partial<Bridge> }).hlDesktop; return d?.popTerm ? (d as Bridge) : null; };
export const desktop = bridge();
/** 맥 앱이라 독립 OS 창을 만들 수 있는가 */
export const canPop = !!desktop;
/** 이 화면이 떠 있는 창 자체인가(?pop=term&id=… · ?pop=runs) */
export const popMode: { kind: 'term' | 'runs'; id: string | null } | null = (() => {
  try { const q = new URLSearchParams(location.search); const k = q.get('pop'); return k === 'term' || k === 'runs' ? { kind: k, id: q.get('id') } : null; } catch { return null; }
})();
/** 메인 창: 지금 OS 창으로 떠 있는 터미널 id(그 칸은 「떠 있는 창에서 보는 중」) */
export const poppedTerms = box<Set<string>>(new Set());
if (desktop && !popMode) desktop.onPops((keys) => poppedTerms.set(new Set(keys.filter((k) => k.startsWith('term:')).map((k) => k.slice(5)))));
