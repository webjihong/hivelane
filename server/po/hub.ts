import type { PoActivity } from '../../shared/types.ts';
/**
 * 조직마다 총괄(PoAgent) 하나. 사용자 말·취소는 고른 조직의 총괄에게, 팀 사건은 팀이 속한 조직의 총괄에게 간다.
 * 자원 엔진·AI 계정·알림 채널은 공통이고, 총괄 대화·세션·기억·검색 범위만 조직별이다.
 */
import { bus } from '../bus.ts';
import { DEFAULT_ORG } from '../store.ts';
import type { TerminalManager } from '../terminals.ts';
import { PoAgent } from './agent.ts';
import type { TermRun } from '../termRun.ts';
import type { PoQueueView, WatchView } from '../../shared/types.ts';
import type { Watcher } from '../watch.ts';

type Deps = ConstructorParameters<typeof PoAgent>[0];

export class PoHub {
  private agents = new Map<string, PoAgent>();
  private term: TerminalManager | null = null;

  constructor(private readonly deps: Omit<Deps, 'orgId'>) {
    for (const o of deps.store.listOrgs()) this.get(o.id);
    // 조직이 새로 생기면 그 조직 총괄도(사건이 쌓여 있으면 바로 처리)
    bus.on('event', (e: { type: string; reason?: string }) => { if (e.type === 'state' && e.reason === 'org') for (const o of deps.store.listOrgs()) this.get(o.id); });
  }

  /** 조직의 총괄(없으면 만든다). 없는 조직이면 기본 조직 */
  get(orgId?: string | null): PoAgent {
    const id = orgId && this.deps.store.getOrg(orgId) ? orgId : DEFAULT_ORG;
    let a = this.agents.get(id);
    if (!a) {
      a = new PoAgent({ ...this.deps, orgId: id });
      a.terminals = this.term;
      a.termRun = this.tr;
      a.watcher = this.wt;
      this.agents.set(id, a);
    }
    return a;
  }

  say(text: string, orgId?: string | null, mode?: 'queue' | 'inject' | 'first'): void { this.get(orgId).say(text, mode); }
  /** 하던 일을 끝낸 팀에 다음 할 일을 보낸다(조직마다) */
  autoSend(zone: string, now = Date.now()): number { let n = 0; for (const o of this.deps.store.listOrgs()) n += this.get(o.id).autoSend(zone, now); return n; }
  queueOf(orgId: string): PoQueueView | undefined { return this.agents.get(orgId)?.queue.view(); }
  cancel(orgId?: string | null): Promise<boolean> { return this.get(orgId).cancel(); }

  /** 어느 총괄이든 일하는 중인가(서버 재시작 판단용) */
  get busy(): boolean { return [...this.agents.values()].some((a) => a.busy); }
  /** 재시작 기다림이 풀림 */
  poke(): void { for (const a of this.agents.values()) a.poke(); }
  busyOf(orgId: string): boolean { return this.agents.get(orgId)?.busy ?? false; }
  backgroundOf(orgId: string) { return this.agents.get(orgId)?.background() ?? []; }
  activityOf(orgId: string): PoActivity | null { return this.agents.get(orgId)?.activity() ?? null; }

  set terminals(t: TerminalManager | null) { this.term = t; for (const a of this.agents.values()) a.terminals = t; }
  private tr: TermRun | null = null;
  set termRun(r: TermRun | null) { this.tr = r; for (const a of this.agents.values()) a.termRun = r; }
  private wt: Watcher | null = null;
  set watcher(w: Watcher | null) { this.wt = w; for (const a of this.agents.values()) a.watcher = w; }
  watchesOf(orgId: string): WatchView[] | undefined { return this.wt?.list(orgId); }

  async stop(): Promise<void> { await Promise.all([...this.agents.values()].map((a) => a.stop())); }

  /** 이관 때 쓰는 총괄 하나(요약 만들기) */
  agent(orgId: string): PoAgent { return this.get(orgId); }
}
