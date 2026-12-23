/**
 * 총괄 대기열 — 총괄이 생각 중일 때 사용자가 보낸 메시지를 저장(재시작 뒤에도 유지)하고 순서·방식을 바꾼다.
 * 방식:
 * - queue(기본): 지금 턴이 끝나면 순서대로 처리
 * - inject(지금 작업에 반영): 멈추지 않고 진행 중인 턴의 다음 도구 경계에 「사용자 직접 지시」로 끼워 전달
 *   (그 턴에 도구 호출이 더 없으면 다음 턴에 처리)
 * - first(멈추고 먼저): 진행 중인 턴을 멈추고 이것부터 처리 → 끝나면 멈췄던 일을 자동으로 이어서
 * 상태: queued → processing(이번 턴에 처리 중) / injected(진행 중 턴에 반영됨) → 턴이 끝나면 사라짐
 */
import type { PoQueueItem, PoQueueView } from '../../shared/types.ts';
import type { Store } from '../store.ts';
import { nowIso } from '../util.ts';

type Mode = PoQueueItem['mode'];
interface State { items: Omit<PoQueueItem, 'pos'>[]; resume: PoQueueView['resume']; cancelled: number[] }

export class PoQueue {
  constructor(private store: Store, private orgId: string) {}
  private key(): string { return `po:queue:${this.orgId}`; }
  private load(): State {
    const s = this.store.getKv<State>(this.key(), { items: [], resume: null, cancelled: [] });
    // 메시지 완전 삭제로 대화에서 지운 것은 대기열에서도 뺀다
    if (s.items.length) {
      const ids = s.items.map((i) => i.id);
      const alive = new Set((this.store.db.prepare(`SELECT id FROM po_chat WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids) as { id: number }[]).map((r) => r.id));
      s.items = s.items.filter((i) => alive.has(i.id));
    }
    return { items: s.items ?? [], resume: s.resume ?? null, cancelled: s.cancelled ?? [] };
  }
  private save(s: State): void { this.store.setKv(this.key(), s); }
  private edit(fn: (s: State) => void): void { const s = this.load(); fn(s); this.save(s); }

  view(): PoQueueView {
    const s = this.load();
    let pos = 0;
    return { items: s.items.map((i) => ({ ...i, pos: i.state === 'queued' ? ++pos : 0 })), resume: s.resume, cancelled: s.cancelled.slice(-30) };
  }
  queuedCount(): number { return this.load().items.filter((i) => i.state === 'queued').length; }
  hasQueued(): boolean { return this.queuedCount() > 0; }
  hasFirst(): boolean { return this.load().items.some((i) => i.state === 'queued' && i.mode === 'first'); }

  add(id: number, text: string, mode: Mode = 'queue'): void {
    this.edit((s) => {
      const it = { id, text, at: nowIso(), mode, state: 'queued' as const };
      // 먼저 처리는 대기 맨 앞(다른 먼저 처리 뒤)
      if (mode === 'first') { const i = s.items.findIndex((x) => x.state === 'queued' && x.mode !== 'first'); if (i < 0) s.items.push(it); else s.items.splice(i, 0, it); } else s.items.push(it);
    });
  }
  /** 대기 순서 바꾸기(대기 중인 것만, 목록에 없는 것은 원래 순서로 뒤에) */
  reorder(ids: number[]): void {
    this.edit((s) => {
      const queued = s.items.filter((i) => i.state === 'queued');
      const rest = s.items.filter((i) => i.state !== 'queued');
      const byId = new Map(queued.map((i) => [i.id, i]));
      const next = ids.map((id) => byId.get(id)).filter((x): x is NonNullable<typeof x> => !!x);
      for (const q of queued) if (!next.includes(q)) next.push(q);
      s.items = [...rest, ...next];
    });
  }
  /** 방식 바꾸기(먼저 처리는 맨 앞으로) — 대기 중일 때만 */
  setMode(id: number, mode: Mode): boolean {
    let ok = false;
    this.edit((s) => {
      const i = s.items.findIndex((x) => x.id === id && x.state === 'queued');
      if (i < 0) return;
      ok = true;
      const [it] = s.items.splice(i, 1);
      it!.mode = mode;
      if (mode === 'first') { const j = s.items.findIndex((x) => x.state === 'queued' && x.mode !== 'first'); if (j < 0) s.items.push(it!); else s.items.splice(j, 0, it!); }
      else s.items.splice(i, 0, it!);
    });
    return ok;
  }
  /** 고치기(대기 중일 때만) — 대화의 원래 메시지도 고친다 */
  editText(id: number, text: string): boolean {
    let ok = false;
    this.edit((s) => { const it = s.items.find((x) => x.id === id && x.state === 'queued'); if (it) { it.text = text; ok = true; } });
    if (ok) this.store.db.prepare('UPDATE po_chat SET body = ? WHERE id = ?').run(text, id);
    return ok;
  }
  /** 취소(대기 중일 때만) */
  cancel(id: number): boolean {
    let ok = false;
    this.edit((s) => { const i = s.items.findIndex((x) => x.id === id && x.state === 'queued'); if (i >= 0) { s.items.splice(i, 1); s.cancelled.push(id); s.cancelled = s.cancelled.slice(-50); ok = true; } });
    return ok;
  }
  /** 대기 중인 것 모두 취소(총괄 응답 취소 때) */
  cancelAll(): number {
    let n = 0;
    this.edit((s) => { const q = s.items.filter((i) => i.state === 'queued'); n = q.length; s.cancelled.push(...q.map((i) => i.id)); s.cancelled = s.cancelled.slice(-50); s.items = s.items.filter((i) => i.state !== 'queued'); s.resume = null; });
    return n;
  }

  /** 이번 턴에 처리할 것: 먼저 처리가 있으면 그것만, 아니면 대기 전부(순서대로) → processing */
  takeBatch(): { id: number; text: string }[] {
    let out: { id: number; text: string }[] = [];
    this.edit((s) => {
      const q = s.items.filter((i) => i.state === 'queued');
      const pick = q.some((i) => i.mode === 'first') ? q.filter((i) => i.mode === 'first') : q;
      for (const it of pick) it.state = 'processing';
      out = pick.map((i) => ({ id: i.id, text: i.text }));
    });
    return out;
  }
  /** 진행 중인 턴에 끼워 넣을 것(「지금 반영」) → injected */
  takeInject(): { id: number; text: string }[] {
    let out: { id: number; text: string }[] = [];
    this.edit((s) => { const q = s.items.filter((i) => i.state === 'queued' && i.mode === 'inject'); for (const it of q) it.state = 'injected'; out = q.map((i) => ({ id: i.id, text: i.text })); });
    return out;
  }
  /** 턴이 끝남: 처리했거나 반영된 것은 빼고 · 반영하려 했지만 턴에 도구 경계가 없었던 것은 다음 턴에(기본 방식으로) */
  finishTurn(): void {
    this.edit((s) => { s.items = s.items.filter((i) => i.state === 'queued'); for (const i of s.items) if (i.mode === 'inject') i.mode = 'queue'; });
  }
  /** 서버가 다시 시작됨: 처리 중이던 것은 다시 대기로(그 턴은 끝나지 못했다) */
  recover(): void {
    this.edit((s) => { for (const i of s.items) if (i.state === 'processing') i.state = 'queued'; s.items = s.items.filter((i) => i.state !== 'injected'); });
  }

  /** 로그인이 풀려 턴이 끊김: 처리 중·반영한 것을 모두 대기로 되돌린다(순서 그대로) */
  requeue(): void { this.edit((s) => { for (const i of s.items) if (i.state !== 'queued') { i.state = 'queued'; if (i.mode === 'inject') i.mode = 'queue'; } }); }

  setResume(r: PoQueueView['resume']): void { this.edit((s) => { s.resume = r; }); }
  resume(): PoQueueView['resume'] { return this.load().resume; }
}
