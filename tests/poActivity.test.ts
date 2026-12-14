import { describe, expect, it } from 'vitest';
import type { TurnSpec } from '../server/agents/runner.ts';
import { NullNotifier } from '../server/notify/index.ts';
import type { PoTools } from '../server/po/agent.ts';
import { PoAgent } from '../server/po/agent.ts';
import { HeavySlots } from '../server/po/slots.ts';
import { Search } from '../server/search/index.ts';
import { Orchestrator, type TurnRunner } from '../server/teams/orchestrator.ts';
import { sleep } from '../server/util.ts';
import { testEnv } from './helpers.ts';

describe('총괄 「생각 중」에 지금 상태', () => {
  it('일하는 동안: 시작 시각 · 총괄이 알린 진행(무엇·예상 분) · 지금 단계 · 최근 행동 / 끝나면 없음 · 진행 알리기 도구와 지침이 있다', async () => {
    const { cfg, store } = testEnv();
    let seen: ReturnType<PoAgent['activity']> = null;
    let spec0: TurnSpec | null = null;
    let po!: PoAgent;
    const runner: TurnRunner = {
      async runTurn(spec) {
        spec0 = spec;
        const impl = spec.toolsImpl as PoTools;
        store.addAgentEvent({ agent_id: spec.agent.id, team_id: null, kind: 'tool_use', name: 'Bash', body: 'git log 확인\n$ git log' });
        store.updateAgent(spec.agent.id, { current_step: 'git log 확인' });
        impl.reportProgress('#47 커밋 8개의 DB 변경 확인 중', 3);
        seen = po.activity();
        return { ok: true, subtype: 'success', text: '끝', costUsd: 0, sessionId: 's', interrupted: false, error: null, contextTokens: 10 };
      },
    };
    const notifier = new NullNotifier();
    const orch = new Orchestrator({ cfg, store, runner, slots: new HeavySlots(1), notifier });
    po = new PoAgent({ cfg, store, runner, orch, search: new Search(store), notifier });
    expect(po.activity()).toBeNull();
    po.say('배포 진행해줘');
    for (let i = 0; i < 100 && !seen; i++) await sleep(20);
    expect(seen).toMatchObject({ progress: { doing: '#47 커밋 8개의 DB 변경 확인 중', eta_min: 3 }, step: 'git log 확인' });
    expect(seen!.recent.map((r) => r.text)).toEqual(['git log 확인']);
    for (let i = 0; i < 100 && po.busy; i++) await sleep(20);
    expect(po.activity()).toBeNull();
    expect(spec0!.allowedTools).toContain('mcp__hivelane__report_progress');
    expect(spec0!.systemAppend).toContain('report_progress');
  });
});
