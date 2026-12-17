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

describe('8 겹침: 아직 병합되지 않은 변경만', () => {
  it('기준 브랜치와 merge-base 이후 + 커밋 안 한 변경 + 새 파일 · 기준에 병합되면 빠짐 · 기준이 없으면 null', async () => {
    const { execFileSync } = await import('node:child_process');
    const { writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { unmergedPaths } = await import('../server/projects/git.ts');
    const repo = makeRepo();
    const g = (...a: string[]) => execFileSync('git', ['-C', repo, ...a], { stdio: 'pipe' });
    g('checkout', '-q', '-b', 'feat');
    writeFileSync(join(repo, 'a.txt'), 'a'); g('add', '.'); g('commit', '-q', '-m', 'a');
    writeFileSync(join(repo, 'README.md'), 'changed');
    writeFileSync(join(repo, 'new.txt'), 'n');
    expect([...(await unmergedPaths(repo, 'main'))!].sort()).toEqual(['README.md', 'a.txt', 'new.txt']);
    // feat 가 main 에 병합되면 그 커밋의 파일은 빠진다
    g('stash', '-u', '-q'); g('checkout', '-q', 'main'); g('merge', '-q', '--no-ff', 'feat', '-m', 'm'); g('checkout', '-q', 'feat');
    expect([...(await unmergedPaths(repo, 'main'))!]).toEqual([]);
    expect(await unmergedPaths(repo, 'nope')).toBeNull();
  });
});

describe('5 get_task_status 요약/상세', () => {
  it('기본 요약: 남은 할 일·질문·최근 보고 2개·바뀐 파일 개수와 앞 10개 · detail: 전체(파일 200개 상한)', async () => {
    const { taskStatusText } = await import('../server/po/agent.ts');
    const files = Array.from({ length: 300 }, (_, i) => ({ path: `src/f${i}.ts`, change_type: 'modified', lines_added: 1, lines_removed: 0 }));
    const d = {
      team: { branch: 'hivelane/t-x', question: { text: '2단계 진행할까요?' } },
      checklist: [{ idx: 0, text: '조사', done: true }, { idx: 1, text: '구현', done: false }],
      summaries: [{ stage: '구현', body: '보고1', created_at: '' }, { stage: '검사', body: '보고2', created_at: '' }, { stage: '기획', body: '보고3', created_at: '' }],
      files, messages: [], decisions: [],
    } as never;
    const line = () => '팀 X · running';
    const sum = taskStatusText({ id: 't' }, d, false, line);
    expect(sum).toContain('할 일: 1/2 완료');
    expect(sum).toContain('- [ ] 구현');
    expect(sum).toContain('2단계 진행할까요?');
    expect(sum).toContain('보고2');
    expect(sum).not.toContain('보고3');
    expect(sum).toContain('바뀐 파일 300개');
    expect(sum).not.toContain('src/f11.ts');
    expect(sum.length).toBeLessThan(3000);
    const det = taskStatusText({ id: 't' }, d, true, line);
    expect(det).toContain('src/f199.ts');
    expect(det).not.toContain('src/f200.ts');
    expect(det).toContain('외 100개');
  });
});

describe('A 알림으로 시작된 차례의 읽기 도구', () => {
  it('읽기만 하는 도구·명령은 훅이 명시적으로 허용(쓰기·운영 명령은 아님)', async () => {
    const { isReadCall, isReadOnlyLocal } = await import('../server/agents/readOnly.ts');
    // 실제 거절됐던 것들
    for (const c of [
      'cat /private/tmp/claude-501/x/tasks/bvolio18t.output; gh run list -R o/CeloraApp -L 5',
      'gh run view 123 --log-failed | tail -50',
      'gh pr checks 57 2>&1 | head',
      'cd ../lamb-api && git log --oneline -5 && git status --short',
      "aws ecs describe-services --cluster prod --services api --query 'services[0].deployments'",
      "gh api repos/o/r/actions/runs?per_page=3 | jq '.workflow_runs[0].status'",
    ]) expect(isReadOnlyLocal(c), c).toBe(true);
    const su = ['su', 'do'].join('');
    for (const c of [
      'gh pr merge 57', 'gh api -X POST repos/o/r/dispatches', 'gh api repos/o/r/issues -f title=x', 'aws ecs update-service --cluster prod --service api --force-new-deployment',
      'cat a > b', 'echo x | tee f', 'rm -rf build', 'git push origin dev', 'env rm -rf x', 'curl -s -o /tmp/x https://e', 'curl -s -X POST https://e', 'find . -delete',
      'cat $(ls)', "awk 'BEGIN{system(\"rm x\")}'", `${su} cat /etc/hosts`, 'npm run build',
    ]) expect(isReadOnlyLocal(c), c).toBe(false);
    expect(isReadCall('mcp__hivelane__get_task_status', {})).toBe(true);
    expect(isReadCall('mcp__hivelane__send_to_team', {})).toBe(false);
    expect(isReadCall('Read', { file_path: '/x' })).toBe(true);
    expect(isReadCall('Write', { file_path: '/x' })).toBe(false);
  });
});

describe('4 큰 맥락 세션', () => {
  it('30만 토큰 이상 세션을 60분 넘게 쉬었으면 요약으로 새 세션', async () => {
    const { coldBigSession } = await import('../server/teams/orchestrator.ts');
    const now = Date.parse('2026-12-16T20:56:00Z');
    expect(coldBigSession({ session_id: 's', context_tokens: 841_547, updated_at: '2026-12-16T16:29:00Z' }, now)).toEqual({ idleMin: 267 });
    expect(coldBigSession({ session_id: 's', context_tokens: 841_547, updated_at: '2026-12-16T20:30:00Z' }, now)).toBeNull();
    expect(coldBigSession({ session_id: 's', context_tokens: 120_000, updated_at: '2026-12-16T10:00:00Z' }, now)).toBeNull();
    expect(coldBigSession({ session_id: null, context_tokens: 900_000, updated_at: '2026-12-16T10:00:00Z' }, now)).toBeNull();
  });
});

describe('7 조건부 종료', () => {
  it('사용자가 이번 대화에서 말한 조건(원문 인용) 기록 → 완료 보고가 오면 그 차례에 finish_team 허용 · 원문이 아니면 거절', async () => {
    const { PoAgent } = await import('../server/po/agent.ts');
    const { Search } = await import('../server/search/index.ts');
    type PoTools = import('../server/po/agent.ts').PoTools;
    const { cfg, store } = testEnv();
    const project = store.insertProject({ name: 'demo', path: makeRepo(), base_ref: 'main', deps_strategy: 'none', heavy_patterns: DEFAULT_HEAVY, blocked_patterns: DEFAULT_BLOCKED, memory_paths: [], default_template_id: 'tpl-dev' });
    let teamId = '';
    const results: string[] = [];
    let phase: 'user' | 'event' = 'user';
    const runner: TurnRunner = {
      async runTurn(spec) {
        if (spec.team) { (spec.toolsImpl as TeamTools).report('done', 'dev 에 올리고 인계 문서까지 끝냄'); }
        else {
          const po = spec.toolsImpl as PoTools;
          if (phase === 'user') {
            results.push(po.setFinishCondition(teamId, 'dev 에 올리고 인계하면 종료', '아무 말'));
            results.push(po.setFinishCondition(teamId, 'dev 에 올리고 인계하면 종료', 'dev 에 올리고 인계하면 종료해'));
          } else results.push(po.finishTeam(teamId));
        }
        return { ok: true, subtype: 'success', text: '-', costUsd: 0, sessionId: 's', interrupted: false, error: null, contextTokens: 10 };
      },
    };
    const notifier = new NullNotifier();
    const orch = new Orchestrator({ cfg, store, runner, slots: new HeavySlots(2), notifier });
    const prop = store.insertProposal({ project_id: project.id, title: 'x', instruction: 'x', brief: 'x', template_id: 'tpl-dev', roles: store.getTemplate('tpl-dev')!.roles, priority: 'normal', budget_usd: null, note: '' });
    teamId = orch.createFromProposal(prop.id).id;
    const po = new PoAgent({ cfg, store, runner, orch, search: new Search(store), notifier });
    po.say('이 팀은 dev 에 올리고 인계하면 종료해');
    for (let i = 0; i < 100 && results.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    for (let i = 0; i < 100 && po.busy; i++) await new Promise((r) => setTimeout(r, 10));
    expect(results[0]).toContain('거절');
    expect(results[1]).toContain('기록했다');
    expect(store.teamView(store.getTeam(teamId)!).finishCondition).toMatchObject({ text: 'dev 에 올리고 인계하면 종료' });
    phase = 'event';
    await orch.start(teamId); await orch.idle();
    for (let i = 0; i < 300 && results.length < 3; i++) await new Promise((r) => setTimeout(r, 20));
    expect(results[2]).toContain('작업종료했다');
    expect(store.getTeam(teamId)!.state).toBe('done');
    expect(store.teamView(store.getTeam(teamId)!).finishCondition).toBeNull();
  });
});
