/** 총괄 대기열 — 대기 표시·순서 변경·지금 반영(끼워 넣기)·멈추고 먼저 → 자동 이어서·취소·고치기·재시작 유지·완전 삭제 연동 */
import { describe, expect, it } from 'vitest';
import type { TurnHandle, TurnSpec } from '../server/agents/runner.ts';
import { NullNotifier } from '../server/notify/index.ts';
import { PoAgent } from '../server/po/agent.ts';
import { PoQueue } from '../server/po/queue.ts';
import { HeavySlots } from '../server/po/slots.ts';
import { Search } from '../server/search/index.ts';
import { Orchestrator, type TurnRunner } from '../server/teams/orchestrator.ts';
import { DEFAULT_ORG } from '../server/store.ts';
import { sleep } from '../server/util.ts';
import { testEnv } from './helpers.ts';

/** 턴을 손으로 끝내는 가짜 실행기(멈춤 = abort) */
function setup() {
  const env = testEnv();
  const { cfg, store } = env;
  const turns: { prompt: string; spec: TurnSpec; h: TurnHandle; end: () => void; injected: string[] }[] = [];
  const runner: TurnRunner = {
    async runTurn(spec, h) {
      h.codex = true; // interrupt() → abort
      const t = { prompt: spec.prompt, spec, h, end: () => {}, injected: [] as string[] };
      turns.push(t);
      await new Promise<void>((r) => { t.end = r; h.abort.signal.addEventListener('abort', () => r(), { once: true }); });
      const stopped = h.abort.signal.aborted;
      return { ok: !stopped, subtype: stopped ? 'interrupted' : 'success', text: stopped ? '' : `답 ${turns.length}`, costUsd: 0, sessionId: 's', interrupted: stopped, error: null, contextTokens: 10 };
    },
  };
  const notifier = new NullNotifier();
  const orch = new Orchestrator({ cfg, store, runner, slots: new HeavySlots(1), notifier });
  const po = new PoAgent({ cfg, store, runner, orch, search: new Search(store), notifier });
  const until = async (f: () => boolean) => { for (let i = 0; i < 200 && !f(); i++) await sleep(10); expect(f()).toBe(true); };
  /** 도구 경계(PreToolUse 가 injectContext 를 부르는 곳) 흉내 */
  /** 턴 입력 중 사용자 메시지 부분만(새 세션 머리의 현황 요약 제외) */
  const users = (i: number) => turns[i]!.prompt.split('\n').filter((l) => l.startsWith('사용자: ')).join('\n');
  const boundary = (i: number) => { const t = turns[i]!; const x = t.spec.injectContext?.(); if (x) t.injected.push(x); return x; };
  return { ...env, po, turns, until, boundary, users };
}

describe('총괄 대기열', () => {
  it('생각 중에 보낸 메시지는 대기(순서·번호) → 턴이 끝나면 한 턴에 묶어 처리 → 사라짐', async () => {
    const { po, turns, until } = setup();
    po.say('첫 일');
    await until(() => turns.length === 1);
    po.say('둘째');
    po.say('셋째');
    const v = po.queue.view();
    expect(v.items.map((i) => [i.text, i.state, i.pos])).toEqual([['첫 일', 'processing', 0], ['둘째', 'queued', 1], ['셋째', 'queued', 2]]);
    // 순서 바꾸기
    po.queueReorder([v.items[2]!.id, v.items[1]!.id]);
    expect(po.queue.view().items.filter((i) => i.state === 'queued').map((i) => i.text)).toEqual(['셋째', '둘째']);
    turns[0]!.end();
    await until(() => turns.length === 2);
    expect(turns[1]!.prompt).toMatch(/셋째[\s\S]*둘째/);
    expect(po.queue.view().items.every((i) => i.state === 'processing')).toBe(true);
    turns[1]!.end();
    await until(() => !po.busy && po.queue.view().items.length === 0);
  });

  it('지금 작업에 반영: 멈추지 않고 다음 도구 경계에 「사용자 직접 지시」로 끼워 전달 · 반영되면 대기에서 빠짐', async () => {
    const { po, turns, until, boundary } = setup();
    po.say('배포 진행해줘');
    await until(() => turns.length === 1);
    po.say('스테이징 먼저 확인해', 'inject');
    expect(po.queue.view().items[1]).toMatchObject({ mode: 'inject', state: 'queued' });
    const x = boundary(0);
    expect(x).toContain('사용자 직접 지시');
    expect(x).toContain('스테이징 먼저 확인해');
    expect(po.queue.view().items[1]!.state).toBe('injected');
    expect(boundary(0)).toBeNull();
    turns[0]!.end();
    await until(() => !po.busy);
    expect(turns).toHaveLength(1); // 따로 턴을 만들지 않음
    expect(po.queue.view().items).toEqual([]);
  });

  it('지금 반영인데 그 턴에 도구 경계가 더 없으면 다음 턴에 처리', async () => {
    const { po, turns, until } = setup();
    po.say('a');
    await until(() => turns.length === 1);
    po.say('b', 'inject');
    turns[0]!.end();
    await until(() => turns.length === 2);
    expect(turns[1]!.prompt).toContain('b');
    turns[1]!.end();
  });

  it('멈추고 먼저: 지금 턴을 멈추고 → 이 메시지 처리 → 끝나면 멈췄던 일을 자동으로 이어서 · 나머지 대기는 그 뒤', async () => {
    const { po, turns, until, store, users } = setup();
    po.say('긴 배포 작업');
    await until(() => turns.length === 1);
    po.say('나중 일');
    po.say('급한 질문', 'first');
    await until(() => turns.length === 2);
    expect(turns[0]!.h.abort.signal.aborted).toBe(true);
    expect(turns[1]!.prompt).toContain('급한 질문');
    expect(users(1)).not.toContain('나중 일');
    expect(po.queue.view().resume?.text).toContain('긴 배포 작업');
    expect(store.chat(50, undefined, DEFAULT_ORG).some((c) => c.body.includes('잠시 멈춤'))).toBe(true);
    turns[1]!.end();
    await until(() => turns.length === 3);
    expect(turns[2]!.prompt).toContain('나중 일');
    turns[2]!.end();
    await until(() => turns.length === 4);
    expect(turns[3]!.prompt).toContain('이어서 할 일');
    expect(turns[3]!.prompt).toContain('긴 배포 작업');
    expect(po.queue.view().resume).toBeNull();
    turns[3]!.end();
    await until(() => !po.busy);
  });

  it('멈추고 먼저 → 「이어서 하지 않기」', async () => {
    const { po, turns, until } = setup();
    po.say('긴 일');
    await until(() => turns.length === 1);
    po.say('급함', 'first');
    await until(() => turns.length === 2);
    expect(po.skipResume()).toBe(true);
    turns[1]!.end();
    await until(() => !po.busy);
    expect(turns).toHaveLength(2);
  });

  it('대기 중 단추로 방식 바꾸기(먼저) · 고치기 · 취소(처리 전까지만)', async () => {
    const { po, turns, until, store, users } = setup();
    po.say('일');
    await until(() => turns.length === 1);
    po.say('오타 있는 질문');
    po.say('취소할 것');
    const [, a, b] = po.queue.view().items;
    expect(po.queueAction(a!.id, 'edit', '고친 질문')).toBe(true);
    expect(store.chat(50, undefined, DEFAULT_ORG).find((c) => c.id === a!.id)?.body).toBe('고친 질문');
    expect(po.queueAction(b!.id, 'cancel')).toBe(true);
    expect(po.queue.view().cancelled).toContain(b!.id);
    expect(po.queueAction(b!.id, 'cancel')).toBe(false);
    turns[0]!.end();
    await until(() => turns.length === 2);
    expect(turns[1]!.prompt).toContain('고친 질문');
    expect(users(1)).not.toContain('취소할 것');
    expect(po.queueAction(a!.id, 'edit', 'x')).toBe(false); // 처리 중이면 못 고침
    turns[1]!.end();
  });
});

describe('대기열 저장', () => {
  it('재시작 뒤 유지(처리 중이던 것은 다시 대기) · 대화에서 완전 삭제한 메시지는 빠짐', () => {
    const { store } = testEnv();
    const q = new PoQueue(store, DEFAULT_ORG);
    const c1 = store.addChat({ org_id: DEFAULT_ORG, role: 'user', body: '하나' });
    const c2 = store.addChat({ org_id: DEFAULT_ORG, role: 'user', body: '둘' });
    q.add(c1.id, '하나'); q.add(c2.id, '둘');
    q.takeBatch();
    const again = new PoQueue(store, DEFAULT_ORG);
    again.recover();
    expect(again.view().items.map((i) => [i.text, i.state])).toEqual([['하나', 'queued'], ['둘', 'queued']]);
    store.db.prepare('DELETE FROM po_chat WHERE id = ?').run(c2.id);
    expect(again.view().items.map((i) => i.text)).toEqual(['하나']);
  });
});
