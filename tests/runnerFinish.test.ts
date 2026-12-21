import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { AgentRunner, isFinalAnswer, pendingBackground, TurnHandle } from '../server/agents/runner.ts';
import { HeavySlots } from '../server/po/slots.ts';
import { agentPhase } from '../server/agents/phase.ts';
import { testEnv, tmp } from './helpers.ts';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude-no-result.mjs', import.meta.url));

function setup(grace: number) {
  const { store } = testEnv();
  const agent = store.insertAgent({ team_id: null, role_key: 'po', role_name: '총괄', model: 'opus', run_mode: 'session', system_prompt: '', allowed_tools: [] });
  const runner = new AgentRunner({ store, slots: new HeavySlots(1), pathToClaude: FAKE, finishGraceMs: grace });
  const spec = { agent, team: null, prompt: 'hi', cwd: tmp('hl-cwd-'), systemAppend: '', allowedTools: ['Read'] };
  return { runner, spec, agent };
}

describe('턴 마무리 — 최종 답 뒤 result 가 없거나 ambient 작업만 남을 때', () => {
  it('ambient(아티팩트 실시간 갱신 감시) 작업은 기다릴 백그라운드로 세지 않는다', () => {
    expect(pendingBackground([{ task_id: 'a', ambient: true }])).toBe(0);
    expect(pendingBackground([{ task_id: 'a', ambient: true }, { task_id: 'b' }])).toBe(1);
    expect(pendingBackground(undefined)).toBe(0);
  });

  it('최종 답 = 메인 세션 end_turn 이고 도구 호출이 없을 때만', () => {
    const a = (stop: string, content: unknown[], parent: string | null = null) => ({ type: 'assistant', parent_tool_use_id: parent, message: { stop_reason: stop, content } }) as unknown as SDKMessage;
    expect(isFinalAnswer(a('end_turn', [{ type: 'text', text: 'x' }]))).toBe(true);
    expect(isFinalAnswer(a('tool_use', [{ type: 'tool_use' }]))).toBe(false);
    expect(isFinalAnswer(a('end_turn', [{ type: 'text', text: 'x' }], 'toolu_1'))).toBe(false);
  });

  it('result 가 끝내 안 오면 받은 답으로 턴을 마무리하고 프로세스를 남기지 않는다(마무리 대기 상태 표시)', async () => {
    const { runner, spec, agent } = setup(400);
    const handle = new TurnHandle();
    const p = runner.runTurn(spec as never, handle);
    await new Promise((r) => setTimeout(r, 250));
    expect(agentPhase(agent.id)?.kind).toBe('finishing');
    const res = await p;
    expect(res).toMatchObject({ ok: true, subtype: 'success', text: '결론: 최종 답입니다', answered: true, error: null });
    expect(handle.done).toBe(true);
    expect(agentPhase(agent.id)).toBeNull();
  }, 20_000);

  it('result 가 오면 ambient 작업이 남아 있어도 바로 끝낸다(백그라운드 대기로 멈추지 않음)', async () => {
    process.env.FAKE_MODE = 'result';
    try {
      const { runner, spec } = setup(60_000);
      const t0 = Date.now();
      const res = await runner.runTurn(spec as never);
      expect(res.ok).toBe(true);
      expect(Date.now() - t0).toBeLessThan(10_000);
    } finally { delete process.env.FAKE_MODE; }
  }, 20_000);

  it('입력을 닫아도 프로세스가 안 끝나면 강제 종료해 턴을 마무리한다', async () => {
    process.env.FAKE_STUCK = '1';
    try {
      const { runner, spec } = setup(300);
      const res = await runner.runTurn(spec as never);
      expect(res).toMatchObject({ ok: true, subtype: 'success', text: '결론: 최종 답입니다', error: null });
    } finally { delete process.env.FAKE_STUCK; }
  }, 20_000);

  it('마무리 대기 중 취소해도 answered 로 답을 알 수 있다', async () => {
    const { runner, spec } = setup(60_000);
    const handle = new TurnHandle();
    const p = runner.runTurn(spec as never, handle);
    await new Promise((r) => setTimeout(r, 400));
    await handle.interrupt();
    const res = await p;
    expect(res.interrupted).toBe(true);
    expect(res.answered).toBe(true);
    expect(res.text).toBe('결론: 최종 답입니다');
  }, 20_000);
});
