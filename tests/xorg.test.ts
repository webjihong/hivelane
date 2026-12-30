import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { TurnHandle, TurnResult, TurnSpec } from '../server/agents/runner.ts';
import { NullNotifier } from '../server/notify/index.ts';
import { PoHub } from '../server/po/hub.ts';
import { HeavySlots } from '../server/po/slots.ts';
import { Search } from '../server/search/index.ts';
import { DEFAULT_BLOCKED, DEFAULT_HEAVY, DEFAULT_ORG } from '../server/store.ts';
import type { TeamTools } from '../server/teams/tools.ts';
import { Orchestrator, type TurnRunner } from '../server/teams/orchestrator.ts';
import { todosOf } from '../server/todos.ts';
import { flushPendingDeploys, headOf } from '../server/xorg.ts';
import type { PoTools } from '../server/po/agent.ts';
import { makeRepo, testEnv } from './helpers.ts';

/**
 * 조직 A 총괄이 B 에 전달 → B 총괄이 그 턴에 send_to_team → 팀 완료 → A 총괄 사건 큐에 회신(사용자 개입 없음).
 * B 팀이 서버 자신의 저장소를 고친 일이면 「재시작 대기」 → 재시작 때 「반영됨」 후속 회신.
 */
function world(selfRepo = false) {
  const { cfg, store } = testEnv();
  const repo = makeRepo();
  const b = store.insertOrg({ name: 'Hivelane' });
  const project = store.insertProject({ name: 'hivelane', path: repo, base_ref: 'main', deps_strategy: 'none', heavy_patterns: DEFAULT_HEAVY, blocked_patterns: DEFAULT_BLOCKED, memory_paths: [], default_template_id: 'tpl-ops', org_id: b.id });
  const runningSha = headOf(repo)!;
  let poTurn: ((spec: TurnSpec) => void) | null = null;
  const runner: TurnRunner = {
    async runTurn(spec: TurnSpec, _h: TurnHandle): Promise<TurnResult> {
      const base = { ok: true, subtype: 'success', text: '-', costUsd: 0, sessionId: 's', interrupted: false, error: null, contextTokens: 10 };
      if (!spec.team) { poTurn?.(spec); return base; } // 총괄 턴
      // 팀: 저장소를 고치고 커밋한 뒤 완료 보고
      writeFileSync(join(spec.cwd, 'fix.txt'), 'fixed\n');
      execFileSync('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '--allow-empty', '-qm', 'fix'], { stdio: 'pipe' });
      (spec.toolsImpl as TeamTools).report('done', '**결론: 고쳤습니다.** 커밋 abc · 테스트 통과');
      return base;
    },
  };
  const notifier = new NullNotifier();
  const orch = new Orchestrator({ cfg, store, runner, slots: new HeavySlots(2), notifier, selfRepo: selfRepo ? { root: repo, runningSha } : null });
  const hub = new PoHub({ cfg, store, runner, orch, search: new Search(store), notifier });
  const team = orch.createStanding({ org_id: b.id, name: 'hiveline', project_id: project.id, template_id: 'tpl-ops', brief: '유지보수' });
  return { store, orch, hub, b, team, repo, setPoTurn: (f: (spec: TurnSpec) => void) => { poTurn = f; } };
}
const until = async (f: () => boolean, ms = 8000) => { const t0 = Date.now(); while (!f() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 30)); };

describe('조직 간 요청 자동 회신', () => {
  it('A → B 전달, B 총괄이 그 턴에 send_to_team, 팀 완료 → A 총괄에게 자동 회신(사용자 개입 없음)', async () => {
    const w = world();
    // B 총괄 턴: 받은 전달을 팀에 맡긴다
    w.setPoTurn((spec) => { if (spec.prompt.includes('[다른 조직에서 전달]')) ((spec.toolsImpl as PoTools).sendToTeam(w.team.id, '버그 고쳐 줘')); });
    w.store.addPoEvent('forward', null, { from: DEFAULT_ORG, from_name: '렌시스', message: '총괄 send_to_team 버그 고쳐 주세요' }, w.b.id);
    await until(() => w.store.pendingPoEvents(DEFAULT_ORG).some((e) => e.type === 'xorg_reply'));
    const ev = w.store.pendingPoEvents(DEFAULT_ORG).find((e) => e.type === 'xorg_reply')!;
    const p = JSON.parse(ev.payload);
    expect(p).toMatchObject({ from: w.b.id, team_id: w.team.id, team_name: 'hiveline', status: 'done' });
    expect(p.asked).toContain('send_to_team 버그');
    expect(p.answer).toContain('고쳤습니다');
    expect(w.store.chat(50, undefined, w.b.id).some((c) => c.body.includes('자동 회신'))).toBe(true); // 우리 조직 기록
  });

  it('전달 없이 맡긴 일은 회신하지 않는다', async () => {
    const w = world();
    w.orch.message(w.team.id, '그냥 일', 'po');
    await w.orch.idle();
    expect(w.store.pendingPoEvents(DEFAULT_ORG).filter((e) => e.type === 'xorg_reply')).toHaveLength(0);
  });

  it('서버 자신의 저장소를 고친 일이면 「재시작 대기」로 회신하고, 재시작 때 「반영됨」을 보낸다', async () => {
    const w = world(true);
    w.setPoTurn((spec) => { if (spec.prompt.includes('[다른 조직에서 전달]')) ((spec.toolsImpl as PoTools).sendToTeam(w.team.id, '버그 고쳐 줘')); });
    w.store.addPoEvent('forward', null, { from: DEFAULT_ORG, from_name: '렌시스', message: '버그 고쳐 주세요' }, w.b.id);
    await until(() => w.store.pendingPoEvents(DEFAULT_ORG).some((e) => e.type === 'xorg_reply'));
    const first = JSON.parse(w.store.pendingPoEvents(DEFAULT_ORG).find((e) => e.type === 'xorg_reply')!.payload);
    expect(first.deploy).toContain('재시작 대기');
    expect(w.store.getKv<unknown[]>('xorg:pending_restart', [])).toHaveLength(1);
    // 재시작(서버 시작 때 부름)
    expect(flushPendingDeploys(w.store, headOf(w.repo))).toBe(1);
    const deployed = w.store.pendingPoEvents(DEFAULT_ORG).map((e) => JSON.parse(e.payload)).find((x) => x.kind === 'deployed');
    expect(deployed.answer).toContain('반영');
    expect(w.store.getKv<unknown[]>('xorg:pending_restart', [])).toHaveLength(0);
  });
});

describe('조직 간 요청 ↔ 할 일', () => {
  it('맡긴 할 일은 회신으로 확인 중 → 총괄이 전하면 끝남 · 받은 조직이 나중에 보내도 회신된다', async () => {
    const w = world(); const td = todosOf(w.store);
    const a = td.add(DEFAULT_ORG, { title: '버그 고치기 맡기기' }, '총괄').id;
    td.forwarded(DEFAULT_ORG, [a], { id: w.b.id, name: 'Hivelane' });
    w.setPoTurn((spec) => { if (spec.prompt.includes('[다른 조직에서 전달]')) (spec.toolsImpl as PoTools).todoAdd([{ title: '버그 고치기', team_id: w.team.id, why: '앞 일이 끝나면' }]); });
    w.store.addPoEvent('forward', null, { from: DEFAULT_ORG, from_name: '쇼핑몰', message: '버그 고쳐 주세요', todo: [a] }, w.b.id);
    await until(() => td.ready(w.b.id).length === 1 && !w.hub.busy);
    const b = td.ready(w.b.id)[0]!;
    expect(b.how).toContain('쇼핑몰'); expect(td.get(DEFAULT_ORG, b.id)).toBeNull(); // 조직이 다르면 안 보인다
    expect(w.hub.autoSend('green', Date.now() + 600_000)).toBe(1);
    await until(() => td.get(DEFAULT_ORG, a)!.state === 'done');
    expect(td.get(DEFAULT_ORG, a)).toMatchObject({ state: 'done', result: '고쳤습니다. 커밋 abc · 테스트 통과' });
    await until(() => td.get(w.b.id, b.id)!.state === 'done');
    expect(td.get(w.b.id, b.id)!.state).toBe('done');
  });
});
