import { spawn } from 'node:child_process';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { effective, windowsAround, type OpHoursCfg } from '../shared/opHours.ts';
import type { TurnHandle, TurnResult, TurnSpec } from '../server/agents/runner.ts';
import { createApp } from '../server/http/app.ts';
import { NullNotifier } from '../server/notify/index.ts';
import { classifyLeft, OpHours } from '../server/opHours.ts';
import { Engine } from '../server/po/engine.ts';
import { PoHub } from '../server/po/hub.ts';
import { listOwned, listProcs, type OwnedProc, type Proc } from '../server/po/resources.ts';
import { HeavySlots } from '../server/po/slots.ts';
import { Search } from '../server/search/index.ts';
import { DEFAULT_ORG } from '../server/store.ts';
import type { TeamTools } from '../server/teams/tools.ts';
import { Orchestrator, type TurnRunner } from '../server/teams/orchestrator.ts';
import { sleep } from '../server/util.ts';
import { testEnv } from './helpers.ts';

const ALL = [0, 1, 2, 3, 4, 5, 6];
const CFG: OpHoursCfg = { on: true, start: '18:00', end: '07:00', days: ALL, warnMin: 30, graceMin: 10, procs: 'notify' };
/** 2026-12-22 은 화요일(이 맥 시간대) */
const at = (d: number, h: number, m = 0) => new Date(2026, 11, d, h, m).getTime();
const MIN = 60_000;

describe('운영 시간 계산', () => {
  it('자정 넘김: 18:00~다음날 07:00', () => {
    expect(effective(CFG, null, at(22, 17, 59))).toMatchObject({ open: false, nextStart: at(22, 18), nextEnd: at(23, 7) });
    expect(effective(CFG, null, at(22, 18))).toMatchObject({ open: true, endAt: at(23, 7), nextStart: at(23, 18) });
    expect(effective(CFG, null, at(23, 3))).toMatchObject({ open: true, startAt: at(22, 18), endAt: at(23, 7) });
    expect(effective(CFG, null, at(23, 7))).toMatchObject({ open: false, nextStart: at(23, 18) });
  });
  it('요일은 시작하는 날 기준: 금요일만이면 토요일 새벽까지 켜지고 토요일 밤은 꺼짐', () => {
    const fri = { ...CFG, days: [5] };
    expect(effective(fri, null, at(26, 3)).open).toBe(true); // 토 03:00
    expect(effective(fri, null, at(26, 19)).open).toBe(false); // 토 19:00
    expect(effective(fri, null, at(25, 3)).open).toBe(false); // 금 03:00(목요일 몫)
    expect(effective(fri, null, at(26, 8)).nextStart).toBe(new Date(2027, 0, 1, 18).getTime());
  });
  it('낮 구간과 수동 켜기: 다음 구간과 맞닿으면 그 끝까지, 아니면 정한 시각까지', () => {
    expect(windowsAround({ start: '09:00', end: '18:00', days: ALL }, at(22, 10)).some((w) => w.start === at(22, 9) && w.end === at(22, 18))).toBe(true);
    const ov = (t: number) => ({ mode: 'until' as const, until: new Date(t).toISOString(), at: '' });
    expect(effective(CFG, ov(at(22, 12)), at(22, 9))).toMatchObject({ open: true, startAt: null, endAt: at(22, 12), nextStart: at(22, 18) });
    expect(effective(CFG, ov(at(22, 12)), at(22, 12)).open).toBe(false);
    expect(effective(CFG, ov(at(22, 18)), at(22, 9)).endAt).toBe(at(23, 7));
    expect(effective(CFG, ov(at(23, 9)), at(23, 6)).endAt).toBe(at(23, 9)); // 구간 안에서 연장
  });
});

/** 멈출 때까지 도는 가짜 실행기 · 지시를 받으면 기록 */
function setup(o: { cfg?: Partial<OpHoursCfg>; quick?: boolean; owned?: () => Promise<OwnedProc[]>; procs?: () => Proc[] } = {}) {
  const { cfg, store } = testEnv();
  const prompts: { team: string; text: string }[] = [];
  const injected: string[] = [];
  const mode: { quick: boolean; reportOnStop: boolean; answer?: () => Promise<string> } = { quick: !!o.quick, reportOnStop: false };
  const runner: TurnRunner = {
    async runTurn(spec: TurnSpec, h: TurnHandle): Promise<TurnResult> {
      prompts.push({ team: spec.team!.id, text: spec.prompt });
      if (mode.answer) return { ok: true, subtype: 'success', text: await mode.answer(), costUsd: 0, sessionId: 's1', interrupted: false, error: null, contextTokens: 10 };
      if (!mode.quick) while (!h.pauseRequested) { const x = spec.injectContext?.(); if (x) injected.push(x); await sleep(5); }
      else (spec.toolsImpl as TeamTools).report('done', '끝냄');
      if (mode.reportOnStop) (spec.toolsImpl as TeamTools).report('done', '마감 직전 보고');
      h.interrupted = !mode.quick;
      return { ok: !h.interrupted, subtype: 'success', text: '', costUsd: 0, sessionId: 's1', interrupted: h.interrupted, error: null, contextTokens: 10 };
    },
  };
  const slots = new HeavySlots(2);
  const notifier = new NullNotifier();
  const clock = { now: at(22, 20) };
  const killed: string[] = [];
  const make = () => {
    const orch = new Orchestrator({ cfg, store, runner, slots, notifier });
    const hours = new OpHours({ store, orch, notifier, now: () => clock.now, owned: o.owned ?? (async () => []), kill: (pid, sig) => { killed.push(`${sig}:${pid}`); }, killAfterMs: 20 });
    const engine = new Engine({ store, orch, slots, sampler: { cpu: () => 10, mem: async () => 30, procs: async () => o.procs?.() ?? [] }, hours });
    return { orch, hours, engine };
  };
  const env = { ...make(), cfg, store, notifier, prompts, injected, clock, killed, mode, make };
  env.hours.setCfg(DEFAULT_ORG, { ...CFG, ...o.cfg });
  const tick = async (t: number) => { clock.now = t; await env.engine.tick(t); await sleep(30); };
  const task = (name = '일') => {
    const p = store.insertProposal({ project_id: null, title: name, instruction: 'x', brief: 'x', template_id: 'tpl-dev', roles: store.getTemplate('tpl-dev')!.roles, priority: 'normal', budget_usd: null, note: '' });
    return env.orch.createFromProposal(p.id);
  };
  const events = (type: string) => store.pendingPoEvents().filter((e) => e.type === type).map((e) => JSON.parse(e.payload));
  /** 끝 시각 → 유예 → 멈춤 → 마감 처리까지 */
  const close = async (d = 23) => { await tick(at(d, 6, 40)); await tick(at(d, 7)); await tick(at(d, 7, 10)); await tick(at(d, 7, 11)); };
  return Object.assign(env, { tick, task, events, close });
}
const S = (e: ReturnType<typeof setup>, id: string) => { const t = e.store.getTeam(id)!; return `${t.state}/${t.pause_kind ?? '-'}`; };

describe('운영 시간 엔진', () => {
  it('마감 알림 → 유예 뒤 멈춤 → 끝 사건 → 다음 시작에 이어서(사건은 한 번씩)', async () => {
    const e = setup();
    const a = e.task();
    await e.tick(at(22, 20));
    expect(S(e, a.id)).toBe('running/-');
    await e.tick(at(23, 6, 29));
    expect(e.events('hours_soon')).toHaveLength(0);
    await e.tick(at(23, 6, 30)); await e.tick(at(23, 6, 31));
    expect(e.events('hours_soon')).toHaveLength(1);
    expect(e.injected.filter((x) => x.includes('운영 시간이 끝나 팀이 멈춘다'))).toHaveLength(1);
    await e.tick(at(23, 7)); await e.tick(at(23, 7, 9));
    expect(S(e, a.id)).toBe('running/-'); // 유예 중
    await e.tick(at(23, 7, 10));
    expect(S(e, a.id)).toBe('paused/hours');
    await e.tick(at(23, 7, 11)); await e.tick(at(23, 7, 12));
    expect(e.events('hours_end')).toHaveLength(1);
    expect(e.events('hours_end')[0].teams[0]).toContain('자동 재개');
    expect(e.hours.view(DEFAULT_ORG)).toMatchObject({ phase: 'closed', nextStart: new Date(at(23, 18)).toISOString() });
    await e.tick(at(23, 12));
    expect(S(e, a.id)).toBe('paused/hours');
    await e.tick(at(23, 18)); await e.tick(at(23, 18, 1));
    expect(e.events('hours_start')).toHaveLength(1);
    expect(e.events('hours_start')[0].resumed[0]).toContain(a.id);
    expect(S(e, a.id)).toBe('running/-');
    expect(e.prompts.at(-1)!.text).toContain('운영 시간이 시작되어');
  });

  it('사용자가 멈춘 팀은 시작 시각에도 켜지 않는다 · 시간 밖에 다시 멈춤으로 바꿔도 같다', async () => {
    const e = setup();
    const a = e.task('가'); const b = e.task('나');
    await e.tick(at(22, 20));
    await e.orch.pause(a.id, 'user', '사용자가 멈춤');
    await sleep(30);
    await e.close();
    expect([S(e, a.id), S(e, b.id)]).toEqual(['paused/user', 'paused/hours']);
    await e.orch.pause(b.id, 'user', '사용자가 멈춤');
    await e.tick(at(23, 18));
    expect([S(e, a.id), S(e, b.id)]).toEqual(['paused/user', 'paused/user']);
    expect(e.events('hours_start')[0].held).toHaveLength(2);
  });

  it('멈추는 순간 이미 낸 완료 보고는 잃지 않는다', async () => {
    const e = setup();
    const a = e.task();
    await e.tick(at(22, 20));
    e.mode.reportOnStop = true;
    await e.close();
    expect(S(e, a.id)).toBe('waiting_human/-');
    expect(e.events('report')).toHaveLength(1);
  });

  it('서버 재시작·잠자기: 놓친 끝·시작은 깨어난 뒤 한 번만, 지금 시각에 맞춘다', async () => {
    const e = setup();
    const a = e.task();
    await e.tick(at(22, 20));
    // 07:00 을 자느라 놓치고 09:00 에 깨어남(마감 알림도 못 받음) → 지금부터 유예
    await e.tick(at(23, 9));
    expect(S(e, a.id)).toBe('running/-');
    await e.tick(at(23, 9, 10)); await e.tick(at(23, 9, 11));
    expect(S(e, a.id)).toBe('paused/hours');
    expect(e.events('hours_end')).toHaveLength(1);
    // 시간 밖에 재시작
    Object.assign(e, e.make());
    e.clock.now = at(23, 10);
    e.orch.recover();
    await e.tick(at(23, 10));
    expect(S(e, a.id)).toBe('paused/hours');
    expect(e.events('hours_end')).toHaveLength(1);
    // 꺼져 있던 동안 시작이 지나감
    Object.assign(e, e.make());
    e.clock.now = at(23, 21);
    e.orch.recover();
    await e.tick(at(23, 21)); await e.tick(at(23, 21, 1));
    expect(S(e, a.id)).toBe('running/-');
    expect(e.events('hours_start')).toHaveLength(1);
    expect(e.events('hours_start')[0].late).toBe(180);
    // 한 구간을 통째로 놓치면(시간 밖 → 시간 밖) 사건이 없다
    await e.close(24);
    const n = e.events('hours_start').length;
    await e.tick(at(25, 12));
    expect(e.events('hours_start')).toHaveLength(n);
  });

  it('일하던 중 서버가 꺼져 시간 밖에 다시 떠도 팀을 시작하지 않는다', async () => {
    const e = setup();
    const a = e.task();
    const st = e.orch.createStanding({ name: '직속', project_id: null, template_id: 'tpl-ops', brief: 'b' });
    await e.tick(at(22, 20));
    e.orch.wake(st.id, '일해라');
    await sleep(40);
    const n = e.prompts.length;
    Object.assign(e, e.make());
    e.clock.now = at(23, 9);
    e.orch.recover();
    await e.tick(at(23, 9)); await e.tick(at(23, 9, 1));
    expect(e.prompts).toHaveLength(n);
    expect(S(e, a.id)).toBe('paused/hours');
    await e.tick(at(23, 18));
    expect(S(e, a.id)).toBe('running/-');
    expect(S(e, st.id)).toBe('running/-');
  });

  it('시간 밖: 새 팀·직속 팀 점검·총괄 지시로 깨어나지 않고, 밀린 것은 시작 때 처리(재시작에도 유지)', async () => {
    const e = setup({ quick: true });
    const st = e.orch.createStanding({ name: '점검', project_id: null, template_id: 'tpl-ops', brief: 'b', check_command: 'echo boom; exit 3', check_interval_sec: 60 });
    await e.tick(at(23, 9)); await e.tick(at(23, 9, 1));
    expect(e.orch.message(st.id, '총괄이 시킨 일', 'po')).toBe('queued');
    e.orch.wake(st.id, '점검 이상'); e.orch.wake(st.id, '점검 이상');
    const a = e.task();
    await e.tick(at(23, 10)); await sleep(100);
    expect(e.prompts).toHaveLength(0);
    expect(e.store.getTeam(st.id)!.last_check_at).toBeNull();
    expect(S(e, a.id)).toBe('paused/hours');
    expect(e.hours.teamView(st.id)).toMatchObject({ closed: true, deferred: 2 });
    Object.assign(e, e.make());
    await e.tick(at(23, 18)); await sleep(300);
    expect(e.prompts.filter((p) => p.team === st.id).map((p) => p.text).join('\n')).toContain('총괄이 시킨 일');
    expect(e.prompts.some((p) => p.team === a.id)).toBe(true);
    expect(e.store.teamDetail(st.id)!.messages.filter((m) => m.body === '총괄이 시킨 일')).toHaveLength(1);
    expect(e.hours.teamView(st.id)!.deferred).toBe(0);
  });

  it('팀 채널: 「시작 때 처리」는 받아 두고, 「이 팀만 지금 켜기」는 그 팀만 일한 뒤 다시 쉰다', async () => {
    const e = setup({ quick: true });
    const x = e.orch.createStanding({ name: 'X', project_id: null, template_id: 'tpl-ops', brief: 'b' });
    const y = e.orch.createStanding({ name: 'Y', project_id: null, template_id: 'tpl-ops', brief: 'b' });
    await e.tick(at(23, 9));
    expect(e.orch.message(x.id, '나중 일')).toBe('queued');
    expect(e.orch.message(y.id, '지금 일', 'user', undefined, { when: 'now' })).toBe('delivered');
    await sleep(60); await e.orch.idle();
    expect(e.prompts.map((p) => p.team)).toEqual([y.id]);
    await e.tick(at(23, 9, 5));
    expect(e.hours.closed(y.id)).toBe(true); // 일이 끝나 다시 시간 밖
    expect(e.orch.message(y.id, '또 다른 일')).toBe('queued');
  });

  it('질문에 대한 답도 받아 두었다가 시작 때 답으로 처리 · 끝내는 답은 바로', async () => {
    const e = setup();
    const a = e.task('물음'); const b = e.task('끝');
    await e.tick(at(23, 9));
    for (const id of [a.id, b.id]) e.store.updateTeam(id, { state: 'waiting_human', pause_kind: null, started_at: 'x', question: JSON.stringify({ text: '?', options: [], asked_at: 'x', ...(id === b.id ? { kind: 'close' } : {}) }) });
    expect(e.orch.answer(a.id, '90일')).toBe('queued');
    expect(S(e, a.id)).toBe('waiting_human/-');
    e.orch.answer(b.id, '업무팀 작업종료');
    expect(e.store.getTeam(b.id)!.state).toBe('done');
    await e.tick(at(23, 18));
    expect(e.prompts.find((p) => p.team === a.id)?.text).toContain('사용자 답변: 90일');
  });

  /** 시간 밖에 질문을 기다리는 팀 */
  const asking = (e: ReturnType<typeof setup>, id: string, q: Record<string, unknown> = {}) => e.store.updateTeam(id, { state: 'waiting_human', pause_kind: null, started_at: 'x', question: JSON.stringify({ text: '?', options: [], asked_at: 'q1', ...q }) });

  it('한 질문에 두 번 답하면 마지막 답만: 승인 뒤 거절이면 거절 · 총괄 답은 사용자 답을 덮지 않는다 · 지금 답하면 옛 답은 버림', async () => {
    const e = setup();
    const a = e.task('가'); const b = e.task('나'); const c = e.task('다');
    await e.tick(at(23, 9));
    for (const t of [a, b, c]) asking(e, t.id, { kind: 'approval', command: 'deploy prod', po_review: true, po_until: new Date(0).toISOString() });
    e.orch.answer(a.id, '승인'); e.orch.message(a.id, '덧붙임', 'po'); e.orch.answer(a.id, '거절');
    expect(await e.orch.poPermit(a.id, true, '괜찮다')).toContain('사용자가 이미 답했고');
    expect(await e.orch.poPermit(b.id, true, '괜찮다', 'task')).toContain('받아 두었다');
    e.orch.answer(b.id, '거절');
    expect(e.orch.permitTimeouts()).toBe(1); // 답을 받아 둔 둘은 다시 묻지 않는다
    e.orch.answer(c.id, '거절');
    expect(e.orch.answer(c.id, '승인', '사용자', { when: 'now' })).toBe('delivered');
    expect(e.orch.deferred(c.id)).toBe(0);
    await e.tick(at(23, 18));
    for (const id of [a.id, b.id]) {
      const said = e.prompts.filter((p) => p.team === id).map((p) => p.text).join('\n');
      expect(said).toContain('거절됨'); expect(said).not.toContain('승인됨');
      const l = (e.orch as unknown as { L(id: string): { approved: Set<string>; approvedTask: Set<string> } }).L(id);
      expect([l.approved.size, l.approvedTask.size]).toEqual([0, 0]);
    }
  });

  it('질문을 남긴 채 일하던 팀은 시작 때 이어서 일한다(질문은 그대로)', async () => {
    const e = setup();
    const a = e.task();
    await e.tick(at(22, 20));
    e.store.updateTeam(a.id, { question: JSON.stringify({ text: '색은?', options: [], asked_at: 'q1' }) });
    await e.close();
    expect(S(e, a.id)).toBe('paused/hours');
    await e.tick(at(23, 18));
    expect(S(e, a.id)).toBe('running/-');
    expect(e.store.getTeam(a.id)!.question).toContain('색은?');
    expect(e.prompts.at(-1)!.text).toContain('운영 시간이 시작되어');
  });

  it('마감 알림이 턴 끝에 겹쳐도 직속 팀의 진짜 답이 남는다', async () => {
    const e = setup({ quick: true });
    const st = e.orch.createStanding({ name: 'X', project_id: null, template_id: 'tpl-ops', brief: 'b' });
    await e.tick(at(22, 20));
    e.mode.answer = async () => { await sleep(60); return '진짜 답'; };
    e.orch.message(st.id, '물음');
    await sleep(30);
    e.orch.notice(st.id, '곧 끝난다', '곧 끝난다');
    await e.orch.idle();
    expect(e.prompts.filter((p) => p.team === st.id)).toHaveLength(1);
    expect(e.store.teamDetail(st.id)!.messages.filter((m) => m.kind === 'report').map((m) => m.body)).toEqual(['진짜 답']);
  });

  it('끝낸 팀을 복귀시켜도 시간 밖에 받아 둔 옛 지시는 시작되지 않는다', async () => {
    const e = setup();
    const a = e.task();
    await e.tick(at(23, 9));
    asking(e, a.id, { kind: 'close' });
    e.orch.message(a.id, '옛 지시', 'po'); e.orch.message(a.id, '옛 지시', 'po');
    expect(e.orch.deferred(a.id)).toBe(1); // 같은 총괄 지시는 한 번만
    e.orch.finalizeTask(a.id);
    await e.orch.reopenTask(a.id);
    await e.tick(at(23, 18));
    expect(S(e, a.id)).toBe('waiting_human/-');
    expect(e.prompts).toHaveLength(0);
  });

  it('총괄이 시간 밖에 종료 대기 팀을 켜면 받아 둔 지시가 바로 전해진다', async () => {
    const e = setup();
    const a = e.task();
    await e.tick(at(23, 9));
    asking(e, a.id, { kind: 'close' });
    e.orch.message(a.id, '지금 고쳐라', 'po');
    await e.orch.resume(a.id, 'user', '총괄 재개');
    await sleep(30);
    expect(S(e, a.id)).toBe('running/-');
    expect(e.prompts.at(-1)!.text).toContain('지금 고쳐라');
  });

  it('사용자 재개(시간 밖) = 그 팀만 켜기 · 예외 팀은 끝 시각에도 계속', async () => {
    const e = setup();
    const a = e.task('가'); const b = e.task('나'); const c = e.task('예외');
    e.hours.setExempt(c.id, true);
    await e.tick(at(22, 20));
    await e.close();
    expect([S(e, a.id), S(e, b.id), S(e, c.id)]).toEqual(['paused/hours', 'paused/hours', 'running/-']);
    await e.orch.resume(a.id, 'user', '사용자가 재개');
    await e.tick(at(23, 8)); await e.tick(at(23, 8, 30));
    expect([S(e, a.id), S(e, b.id)]).toEqual(['running/-', 'paused/hours']);
  });

  it('긴급·「멈추지 않음」 고정·자원 엔진이 멈춘 팀도 시간 밖에는 쉬고, 엔진이 되살리지 않는다', async () => {
    const e = setup();
    const a = e.task('가'); const b = e.task('나');
    e.orch.setPriority(a.id, 'urgent'); e.orch.pin(a.id, true);
    await e.tick(at(22, 20));
    await e.orch.pause(b.id, 'engine-soft', '메모리'); await sleep(30);
    e.store.saveSettings({ engine: { ...e.store.getSettings().engine, resumeSec: 1e9 } });
    await e.close();
    expect([S(e, a.id), S(e, b.id)]).toEqual(['paused/hours', 'paused/hours']);
    e.store.saveSettings({ engine: { ...e.store.getSettings().engine, resumeSec: 0 } });
    const n = e.events('stall').length;
    await e.tick(at(23, 9)); await e.tick(at(23, 10)); await e.tick(at(23, 15));
    expect(S(e, b.id)).toBe('paused/hours');
    expect(e.events('stall')).toHaveLength(n); // 시간 밖 대기는 정체가 아니다
  });

  it('수동 켜기: 「몇 시까지」가 지나면 다시 멈추고, 「이번만」은 다음 구간으로 이어진다 · 연장하면 알림', async () => {
    const e = setup();
    const a = e.task();
    await e.tick(at(22, 20)); await e.close();
    e.hours.setOverride(DEFAULT_ORG, { mode: 'until', until: new Date(at(23, 12)).toISOString() });
    await e.tick(at(23, 9));
    expect(S(e, a.id)).toBe('running/-');
    expect(e.events('hours_start').at(-1).manual).toBe(true);
    await e.tick(at(23, 11, 40));
    e.hours.setOverride(DEFAULT_ORG, { mode: 'until', until: new Date(at(23, 14)).toISOString() });
    await e.tick(at(23, 11, 41));
    expect(e.injected.some((x) => x.includes('늦춰졌다'))).toBe(true);
    await e.tick(at(23, 13, 40)); await e.tick(at(23, 14)); await e.tick(at(23, 14, 10)); await e.tick(at(23, 14, 11));
    expect(S(e, a.id)).toBe('paused/hours');
    e.hours.setOverride(DEFAULT_ORG, { mode: 'once' });
    expect(e.hours.view(DEFAULT_ORG)).toMatchObject({ phase: 'closing' === e.hours.view(DEFAULT_ORG).phase ? 'closing' : 'open', endAt: new Date(at(24, 7)).toISOString() });
    expect(() => e.hours.setOverride(DEFAULT_ORG, { mode: 'until', until: new Date(at(23, 1)).toISOString() })).toThrow();
  });

  it('끔(기본)이면 지금과 똑같다 · 켰다 끄면 멈춰 둔 팀을 풀어 준다', async () => {
    const e = setup({ cfg: { on: false } });
    const a = e.task();
    await e.tick(at(23, 9));
    expect(S(e, a.id)).toBe('running/-');
    expect(e.hours.view(DEFAULT_ORG).phase).toBe('off');
    expect(e.hours.teamView(a.id)).toBeNull();
    expect(e.store.getKv(`hoursst:${DEFAULT_ORG}`, null)).toBeNull();
    e.hours.setCfg(DEFAULT_ORG, { on: true });
    await e.tick(at(23, 9, 1)); await e.tick(at(23, 9, 11)); await e.tick(at(23, 9, 12));
    expect(S(e, a.id)).toBe('paused/hours');
    e.hours.setCfg(DEFAULT_ORG, { on: false });
    await e.tick(at(23, 9, 13));
    expect(S(e, a.id)).toBe('running/-');
    expect(e.events('hours_start')).toHaveLength(0);
  });

  it('다른 조직은 영향을 받지 않는다', async () => {
    const e = setup();
    const org = e.store.insertOrg({ name: '다른' });
    const a = e.task();
    e.store.moveTeamToOrg(a.id, org.id);
    await e.tick(at(23, 9)); await e.tick(at(23, 12));
    expect(S(e, a.id)).toBe('running/-');
  });
});

const proc = (pid: number, ppid: number, o: Partial<OwnedProc> = {}): OwnedProc => ({ pid, ppid, uid: 501, tty: false, start: `s${pid}`, command: `cmd${pid}`, cpu: 0, rssMb: 0, ...o });

describe('마감 뒤 남은 백그라운드 프로세스', () => {
  const WT = '/w/team-a';
  const teams = [{ id: 'A', name: '팀A', roots: [], seen: new Map([[100, 's100'], [101, 'old']]), worktree: WT }];
  it('그 팀이 띄운 것만 정리 대상, worktree 에서 돌기만 하는 것은 알리기만, 다른 팀·서버·다른 사용자는 목록에도 없다', () => {
    const list = [
      proc(1, 0), proc(10, 1, { command: 'hivelane' }), proc(11, 10, { command: 'claude(총괄)', cwd: WT }),
      proc(100, 1, { command: '/Applications/Unity/Unity.app/Contents/MacOS/Unity -batchmode' }), proc(102, 100), // 팀이 띄운 Unity 와 그 자식
      proc(101, 1, { command: '다시 쓰인 pid' }),
      proc(200, 1, { cwd: `${WT}/app` }), // worktree 고아(사용자의 tmux 서버일 수도 있다)
      proc(201, 1, { cwd: WT, tty: true, command: 'zsh' }), proc(202, 1, { cwd: WT, command: '/Applications/Editor.app/Contents/MacOS/Editor' }), proc(203, 300, { cwd: WT }), // 사용자 것일 수 있음
      proc(204, 1, { cwd: `${WT}-other` }), proc(205, 1, { cwd: WT, uid: 0 }), proc(300, 1, { command: 'Terminal' }),
      proc(400, 1, { cwd: WT }), proc(401, 400, { cwd: WT }), // 다른 팀이 띄운 것
    ];
    const r = classifyLeft(list, { teams, others: [{ roots: [], seen: new Map([[400, 's400']]) }], selfPid: 10, uid: 501 });
    expect(r.filter((p) => p.sure).map((p) => p.pid)).toEqual([100, 102]);
    expect(r.filter((p) => !p.sure).map((p) => p.pid)).toEqual([200, 201, 202, 203]);
    // 팀이 띄운 tmux 에 사용자가 창을 붙였으면 끄지 않는다
    expect(classifyLeft([proc(100, 1), proc(102, 100, { tty: true })], { teams, others: [], selfPid: 10, uid: 501 }).some((p) => p.sure)).toBe(false);
  });

  it('두 팀 모두의 것으로 보이면 확인 안 됨', () => {
    const both = [...teams, { id: 'B', name: '팀B', roots: [], seen: new Map([[100, 's100']]), worktree: null }];
    expect(classifyLeft([proc(100, 1)], { teams: both, others: [], selfPid: 10, uid: 501 })[0]).toMatchObject({ pid: 100, sure: false });
  });

  for (const mode of ['notify', 'clean'] as const) it(`${mode === 'notify' ? '기본은 알리기만' : '「정리」면 확인된 것만 끝낸다'}`, async () => {
    const me = process.getuid!();
    let alive = true;
    const e = setup({ cfg: { procs: mode }, owned: async () => (alive ? [proc(100, 1, { uid: me }), proc(500, 1, { uid: me, command: '사용자 앱' })] : []) });
    const a = e.task();
    await e.tick(at(22, 20));
    (e.hours as unknown as { seen: Map<string, Map<number, string>> }).seen.set(a.id, new Map([[100, 's100']]));
    await e.close();
    expect(e.events('hours_end')[0].procs).toHaveLength(1);
    expect(e.events('hours_end')[0].procs[0]).toContain('pid 100');
    await sleep(60);
    if (mode === 'notify') { expect(e.killed).toEqual([]); expect(e.notifier.sent.some((n) => n.title.includes('남은 프로세스'))).toBe(true); }
    else expect(e.killed).toEqual(['SIGTERM:100', 'SIGKILL:100']);
    alive = false;
  });

  it('실제 프로세스: 부모를 잃은 백그라운드도 시작 시각으로 같은 것임을 안다', async () => {
    const sh = spawn('/bin/sh', ['-c', 'sleep 30 >/dev/null 2>&1 & sleep 1'], { stdio: 'ignore' });
    try {
      await sleep(200);
      const e = setup();
      const a = e.task();
      e.orch.rootPids = (id) => (id === a.id && sh.exitCode === null ? [sh.pid!] : []);
      const watch = (p: Proc[]) => (e.hours as unknown as { watchProcs(o: string, p: Proc[]): void }).watchProcs(DEFAULT_ORG, p);
      watch(await listProcs());
      await new Promise((r) => sh.once('exit', r));
      watch(await listProcs());
      const seen = (e.hours as unknown as { seen: Map<string, Map<number, string>> }).seen.get(a.id)!;
      const own = await listOwned();
      const r = classifyLeft(own, { teams: [{ id: a.id, name: 'a', roots: [], seen, worktree: null }], others: [], selfPid: process.pid, uid: process.getuid!() });
      expect(r).toHaveLength(1);
      expect(r[0]).toMatchObject({ sure: true, command: 'sleep 30' });
      process.kill(r[0]!.pid, 'SIGTERM');
    } finally { sh.kill(); }
  }, 15_000);
});

describe('운영 시간 HTTP·화면', () => {
  it('설정·팀 예외는 맥에서만, 지금 켜기는 원격에서도 · 잘못된 값 거절', async () => {
    const e = setup({ cfg: { on: false } });
    e.store.saveSettings({ ownerLogin: 'o@x' });
    const po = new PoHub({ cfg: e.cfg, store: e.store, runner: { runTurn: async () => { throw new Error('x'); } }, orch: e.orch, search: new Search(e.store), notifier: e.notifier });
    const app = createApp({ human: async () => null, session: async () => null, cfg: e.cfg, store: e.store, orch: e.orch, engine: e.engine, po, search: new Search(e.store), notifier: e.notifier, hours: e.hours });
    const req = (path: string, method: string, body: unknown, remote = false) => app.request(path, { method, headers: { host: remote ? 'mac.tail1234.ts.net' : `127.0.0.1:${e.cfg.port}`, 'content-type': 'application/json', 'x-hivelane': '1', ...(remote ? { 'tailscale-user-login': 'o@x' } : {}) }, body: method === 'GET' ? undefined : JSON.stringify(body) }, { incoming: { socket: { localPort: remote ? e.cfg.remotePort : e.cfg.port, remoteAddress: '127.0.0.1' } } } as never);
    const url = `/api/orgs/${DEFAULT_ORG}/hours`;
    expect((await req(url, 'PUT', { on: true }, true)).status).toBe(403);
    expect((await req(url, 'PUT', { on: true, start: '25:00' })).status).toBe(400);
    expect((await req(url, 'PUT', { start: '07:00', end: '07:00' })).status).toBe(400);
    expect((await req(url, 'PUT', { on: true, start: '18:00', end: '07:00', days: ALL })).status).toBe(200);
    e.clock.now = at(23, 9);
    expect((await req(`${url}/override`, 'POST', { mode: 'once' }, true)).status).toBe(200);
    expect((await req(`${url}/override`, 'POST', { mode: 'until', until: new Date(at(22, 1)).toISOString() })).status).toBe(400);
    const snap = await (await req('/api/state', 'GET', null)).json();
    expect(snap.hoursByOrg[DEFAULT_ORG]).toMatchObject({ override: { mode: 'once' }, endAt: new Date(at(24, 7)).toISOString() });
  });

  it('옛 서버(필드 없음)면 그리지 않고, 상태별로 그려진다', async () => {
    const g = globalThis as Record<string, unknown>;
    g.localStorage ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };
    g.window ??= { addEventListener: () => {}, removeEventListener: () => {}, scrollTo: () => {}, matchMedia: () => ({ matches: false, addEventListener: () => {} }) };
    g.location ??= { hash: '', search: '', pathname: '/', href: 'http://localhost/' };
    g.history ??= { replaceState: () => {} };
    const { HoursBar, HoursCard, nextClock } = await import('../web/src/OpHours.tsx');
    const o = { id: DEFAULT_ORG, name: 'x' } as never;
    expect(renderToString(createElement(HoursBar, { full: {} as never, org: DEFAULT_ORG }))).toBe('');
    expect(renderToString(createElement(HoursCard, { o, v: undefined, teams: [], ro: false }))).toBe('');
    const e = setup();
    e.clock.now = at(23, 9);
    const bar = renderToString(createElement(HoursBar, { full: { hoursByOrg: { [DEFAULT_ORG]: e.hours.view(DEFAULT_ORG) } } as never, org: DEFAULT_ORG }));
    expect(bar).toMatch(/이번만 켜기|Turn on this once/);
    expect(renderToString(createElement(HoursCard, { o, v: e.hours.view(DEFAULT_ORG), teams: [], ro: false }))).toMatch(/끝은 다음 날|ends the next day/);
    expect(nextClock('07:00', new Date(at(23, 9))).getTime()).toBe(at(24, 7));
  });
});
