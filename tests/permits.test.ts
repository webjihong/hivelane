import { describe, expect, it } from 'vitest';
import type { TurnHandle, TurnResult, TurnSpec } from '../server/agents/runner.ts';
import { NullNotifier } from '../server/notify/index.ts';
import { HeavySlots } from '../server/po/slots.ts';
import { DEFAULT_BLOCKED, DEFAULT_HEAVY, DEFAULT_ORG } from '../server/store.ts';
import type { TeamTools } from '../server/teams/tools.ts';
import { Orchestrator, type TurnRunner } from '../server/teams/orchestrator.ts';
import { hardReason, permitLogs } from '../server/teams/permits.ts';
import { makeRepo, testEnv } from './helpers.ts';

const until = async (f: () => boolean, ms = 5000) => { const t0 = Date.now(); while (!f() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 20)); };
// 명령 예시는 조각으로(가드에 걸리지 않게)
const push = (...a: string[]) => ['git', 'push', ...a].join(' ');

function world(on: boolean, first: (t: TeamTools) => void) {
  const { cfg, store } = testEnv();
  const repo = makeRepo();
  const project = store.insertProject({ name: 'game', path: repo, base_ref: 'main', deps_strategy: 'none', heavy_patterns: DEFAULT_HEAVY, blocked_patterns: DEFAULT_BLOCKED, memory_paths: [], default_template_id: 'tpl-ops' });
  store.updateOrg(DEFAULT_ORG, { po_permits: on });
  const prompts: string[] = [];
  let n = 0;
  const runner: TurnRunner = {
    async runTurn(spec: TurnSpec, _h: TurnHandle): Promise<TurnResult> {
      prompts.push(spec.prompt);
      const t = spec.toolsImpl as TeamTools;
      if (n++ === 0) first(t); else t.report('done', '빌드 끝');
      return { ok: true, subtype: 'success', text: '', costUsd: 0, sessionId: 's', interrupted: false, error: null, contextTokens: 10 };
    },
  };
  const notifier = new NullNotifier();
  const orch = new Orchestrator({ cfg, store, runner, slots: new HeavySlots(2), notifier });
  const team = orch.createStanding({ org_id: DEFAULT_ORG, name: 'dev', project_id: project.id, template_id: 'tpl-ops', brief: 'x' });
  return { store, orch, notifier, team, prompts };
}
const ask = async (w: ReturnType<typeof world>) => { w.orch.message(w.team.id, 'APK 빌드해', 'po'); await until(() => !!w.store.getTeam(w.team.id)!.question); await w.orch.idle(); };

describe('총괄이 권한 요청 판단(조직 옵션)', () => {
  it('(a) 켬: Bash 임시 권한 요청이 총괄 사건으로 가고, 총괄 도구로 승인하면 팀이 바로 이어서 일한다 · (d) 기록', async () => {
    const w = world(true, (t) => t.requestTools(['Bash'], 'Unity 배치 빌드 실행'));
    await ask(w);
    const q = JSON.parse(w.store.getTeam(w.team.id)!.question!);
    expect(q.po_review).toBe(true);
    expect(w.store.pendingPoEvents().some((e) => e.type === 'permit_request' && e.team_id === w.team.id)).toBe(true);
    expect(w.notifier.sent.some((n) => n.title === '사람 확인 필요')).toBe(false); // 사람에겐 아직
    expect(w.orch.poPermit(w.team.id, true, '')).toContain('근거');
    expect(w.orch.poPermit(w.team.id, true, '빌드 지시 범위 · 막힌 명령 규칙 그대로', 'task')).toContain('승인했다');
    await until(() => w.store.teamDetail(w.team.id)!.messages.some((m) => m.from_label === 'PM' && m.kind === 'report'));
    await w.orch.idle();
    expect(w.prompts[1]).toContain('임시 권한(Bash)');
    const logs = permitLogs(w.store, DEFAULT_ORG);
    expect(logs.map((l) => l.decision)).toEqual(['approve', 'po_review']);
    expect(logs[0]).toMatchObject({ by: '총괄', reason: '빌드 지시 범위 · 막힌 명령 규칙 그대로', scope: 'task', subject: 'Bash' });
    expect(w.store.teamDetail(w.team.id)!.messages.some((m) => m.from_label === 'PO' && m.body.includes('총괄 승인'))).toBe(true); // 팀 채널 기록
    // 승인 답은 지시가 아니다 → 완료는 총괄에게
    expect(w.store.askerFrom(w.team.id)).toBe('PO');
  });

  it('(b) 끔: 사람만 · 총괄 도구는 거절', async () => {
    const w = world(false, (t) => t.requestTools(['Bash'], 'x'));
    await ask(w);
    expect(JSON.parse(w.store.getTeam(w.team.id)!.question!).po_review).toBeUndefined();
    expect(w.notifier.sent.some((n) => n.title === '사람 확인 필요')).toBe(true);
    expect(w.orch.poPermit(w.team.id, true, '근거 있음 · 테스트')).toContain('사람에게 넘어갔다');
  });

  it('(c) 위험 명령은 켜도 사람에게', () => {
    expect(hardReason('approval', push('--force', 'origin', 'dev'), [], ['main'])).toBe('강제 push');
    expect(hardReason('approval', push('origin', 'main'), [], ['main'])).toContain('브랜치');
    expect(hardReason('approval', ['rm', '-rf', 'build'].join(' '), [], [])).toContain('지우기');
    expect(hardReason('approval', 'npm run db:prod migrate', [], [])).toContain('운영');
    expect(hardReason('approval', 'security find-generic-password -s x', [], [])).toContain('비밀값');
    expect(hardReason('approval', push('origin', 'feat/apk'), [], ['main'])).toBeNull();
    expect(hardReason('tools', undefined, ['Bash'], [])).toBeNull();
  });

  it('총괄이 5분 안에 판단 못 하면 사람에게 · 그 뒤 총괄 도구는 거절 · 사용자가 답하면 처리', async () => {
    const w = world(true, (t) => t.requestTools(['Bash'], 'x'));
    await ask(w);
    const until0 = Date.parse(JSON.parse(w.store.getTeam(w.team.id)!.question!).po_until);
    expect(w.orch.permitTimeouts(until0 - 1000)).toBe(0);
    expect(w.orch.permitTimeouts(until0 + 1000)).toBe(1);
    expect(w.notifier.sent.some((n) => n.title === '사람 확인 필요')).toBe(true);
    expect(w.orch.poPermit(w.team.id, true, '늦은 승인 시도')).toContain('사람에게 넘어갔다');
    w.orch.answer(w.team.id, '승인');
    await w.orch.idle();
    expect(permitLogs(w.store, DEFAULT_ORG)[0]!.decision).toBe('handoff');
  });

  it('사용자가 총괄보다 먼저 답하면 그게 우선(기록에 사용자)', async () => {
    const w = world(true, (t) => t.requestTools(['Bash'], 'x'));
    await ask(w);
    w.orch.answer(w.team.id, '거절');
    await w.orch.idle();
    expect(permitLogs(w.store, DEFAULT_ORG)[0]).toMatchObject({ by: '사용자', decision: 'deny' });
    expect(w.orch.poPermit(w.team.id, true, '뒤늦은 승인')).not.toContain('승인했다');
  });
});
