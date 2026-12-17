/** L 조직 개선 요청 — 정체 기준(1) · send_to_team 답/새 지시(3) */
import { describe, expect, it } from 'vitest';
import type { TurnHandle, TurnResult, TurnSpec } from '../server/agents/runner.ts';
import { NullNotifier } from '../server/notify/index.ts';
import { stallMinutes } from '../server/po/engine.ts';
import { HeavySlots } from '../server/po/slots.ts';
import { DEFAULT_BLOCKED, DEFAULT_HEAVY } from '../server/store.ts';
import type { TeamTools } from '../server/teams/tools.ts';
import { Orchestrator, type TurnRunner } from '../server/teams/orchestrator.ts';
import { makeRepo, testEnv } from './helpers.ts';

describe('1 정체 경보 기준', () => {
  it('마지막 활동과 running 이 된 시각 중 늦은 것부터 센다(사람 답·종료 확인 대기는 정체가 아님)', () => {
    const now = Date.parse('2026-12-16T20:56:36Z');
    // 16:29 질문 → 20:56 답으로 다시 running: 예전엔 267분, 이제 0분
    expect(stallMinutes({ lastActivity: '2026-12-16T16:29:21Z', runningSince: Date.parse('2026-12-16T20:56:33Z'), now })).toBe(0);
    // 계속 running 인데 활동이 없으면 그대로 센다
    expect(stallMinutes({ lastActivity: '2026-12-16T20:00:00Z', runningSince: Date.parse('2026-12-16T19:00:00Z'), now })).toBe(57);
  });
});

describe('3 send_to_team: 질문의 답 / 새 지시', () => {
  type Script = (spec: TurnSpec, handle: TurnHandle) => Promise<Partial<TurnResult> | void>;
  function setup(script: Script) {
    const { cfg, store } = testEnv();
    const project = store.insertProject({ name: 'demo', path: makeRepo(), base_ref: 'main', deps_strategy: 'none', heavy_patterns: DEFAULT_HEAVY, blocked_patterns: DEFAULT_BLOCKED, memory_paths: [], default_template_id: 'tpl-dev' });
    const runner: TurnRunner = { async runTurn(spec, h) { const r = (await script(spec, h)) ?? {}; return { ok: true, subtype: 'success', text: '', costUsd: 0, sessionId: 's', interrupted: false, error: null, contextTokens: 10, ...r }; } };
    const orch = new Orchestrator({ cfg, store, runner, slots: new HeavySlots(2), notifier: new NullNotifier() });
    const prop = store.insertProposal({ project_id: project.id, title: 'x', instruction: 'x', brief: 'x', template_id: 'tpl-dev', roles: store.getTemplate('tpl-dev')!.roles, priority: 'normal', budget_usd: null, note: '' });
    return { store, orch, team: orch.createFromProposal(prop.id) };
  }
  it('instruction: 질문은 그대로 두고 새 지시로 이어서 일함 · answer(기본): 질문의 답으로', async () => {
    const prompts: string[] = [];
    let asked = false;
    const env = setup(async (spec) => {
      prompts.push(spec.prompt);
      if (!asked) { asked = true; await (spec.toolsImpl as TeamTools).askHuman('2단계 진행해도 될까요?', []); }
    });
    await env.orch.start(env.team.id); await env.orch.idle();
    expect(env.store.getTeam(env.team.id)!.state).toBe('waiting_human');
    env.orch.message(env.team.id, 'admin 테마 기본색 env 빈 값 처리만 고쳐라', 'po', 'instruction');
    await env.orch.idle();
    const kicked = prompts.find((p) => p.includes('새 지시'))!;
    expect(kicked).toContain('2단계 진행해도 될까요?');
    expect(kicked).toContain('답이 아니다');
    expect(kicked).toContain('테마');
    expect(env.store.teamDetail(env.team.id)!.messages.some((m) => m.kind === 'answer' && m.body.includes('테마'))).toBe(false);
  });
});
