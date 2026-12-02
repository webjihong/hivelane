import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { TurnHandle, TurnResult, TurnSpec } from '../server/agents/runner.ts';
import { NullNotifier } from '../server/notify/index.ts';
import { PO_GIT_BLOCKED, PoAgent } from '../server/po/agent.ts';
import { HeavySlots } from '../server/po/slots.ts';
import { Search } from '../server/search/index.ts';
import { DEFAULT_BLOCKED, DEFAULT_HEAVY } from '../server/store.ts';
import type { TeamTools } from '../server/teams/tools.ts';
import { Orchestrator, type TurnRunner } from '../server/teams/orchestrator.ts';
import { makeRepo, testEnv } from './helpers.ts';

type Script = (spec: TurnSpec, handle: TurnHandle) => Promise<Partial<TurnResult> | void>;

function setup(script: Script = async () => {}) {
  const { cfg, store } = testEnv();
  const repo = makeRepo();
  const project = store.insertProject({ name: 'demo', path: repo, base_ref: 'main', deps_strategy: 'none', heavy_patterns: DEFAULT_HEAVY, blocked_patterns: DEFAULT_BLOCKED, memory_paths: [], default_template_id: 'tpl-dev' });
  const runner: TurnRunner = { async runTurn(spec, handle) { const r = (await script(spec, handle)) ?? {}; return { ok: true, subtype: 'success', text: '', costUsd: 0, sessionId: 's', interrupted: false, error: null, contextTokens: 10, ...r }; } };
  const notifier = new NullNotifier();
  const orch = new Orchestrator({ cfg, store, runner, slots: new HeavySlots(2), notifier });
  const po = new PoAgent({ cfg, store, runner, orch, search: new Search(store), notifier });
  const propose = () => store.insertProposal({ project_id: project.id, title: '더하기 고치기', instruction: 'x', brief: 'x', template_id: 'tpl-dev', roles: store.getTemplate('tpl-dev')!.roles, priority: 'normal', budget_usd: null, note: '' });
  return { cfg, store, orch, po, propose };
}

describe('업무 팀 완료 → 「업무팀 작업종료」 확인 · 끝난 팀에서 복귀', () => {
  it('완료 보고는 바로 끝내지 않고 종료 확인을 기다린다(총괄 대화·팀 채널에 단추)', async () => {
    const env = setup(async (spec) => { (spec.toolsImpl as TeamTools).report('done', '더하기 고침'); });
    const team = env.orch.createFromProposal(env.propose().id);
    await env.orch.start(team.id); await env.orch.idle();
    const t = env.store.getTeam(team.id)!;
    expect(t.state).toBe('waiting_human');
    expect(t.finished_at).toBeNull();
    const q = JSON.parse(t.question!);
    expect(q.kind).toBe('close');
    expect(q.options).toContain('업무팀 작업종료');
    const chat = env.store.chat(50);
    expect(chat.some((c) => c.links.some((l) => l.href === `action:finish-team:${team.id}`))).toBe(true);
    const ev = env.store.pendingPoEvents().find((e) => e.team_id === team.id && e.type === 'report')!;
    expect(JSON.parse(ev.payload).awaiting_close).toBe(true);
    // 팀 채널의 단추(답)로 종료
    env.orch.answer(team.id, '업무팀 작업종료');
    const done = env.store.getTeam(team.id)!;
    expect(done.state).toBe('done');
    expect(done.finished_at).not.toBeNull();
    expect(env.store.getTask(done.task_id)!.status).toBe('done');
  });

  it('총괄은 사용자 턴에서만 작업종료할 수 있다 · 화면 단추(finalize)는 바로', async () => {
    const env = setup(async (spec) => { (spec.toolsImpl as TeamTools).report('done', '끝'); });
    const team = env.orch.createFromProposal(env.propose().id);
    await env.orch.start(team.id); await env.orch.idle();
    expect(env.po.tools().finishTeam(team.id)).toContain('거절');
    expect(env.store.getTeam(team.id)!.state).toBe('waiting_human');
    env.orch.finalizeTask(team.id, '사용자');
    expect(env.store.getTeam(team.id)!.state).toBe('done');
  });

  it('끝난 팀(보관·worktree 정리됨 포함)을 업무팀으로 복귀: 브랜치로 worktree 를 다시 만들고 보관한 변경을 되살린다', async () => {
    const env = setup(async (spec) => {
      writeFileSync(join(spec.cwd, 'app', 'index.js'), 'export const add = (a, b) => a + b; // fixed\n');
      (spec.toolsImpl as TeamTools).report('done', '고침');
    });
    const team = env.orch.createFromProposal(env.propose().id);
    await env.orch.start(team.id); await env.orch.idle();
    env.orch.finalizeTask(team.id);
    await env.orch.closeTask(team.id, '사용자', '보관');
    const archived = env.store.getTeam(team.id)!;
    expect(archived.state).toBe('archived');
    expect(archived.worktree_path).toBeNull();
    const r = await env.orch.reopenTask(team.id);
    const back = env.store.getTeam(team.id)!;
    expect(back.state).toBe('waiting_human');
    expect(back.finished_at).toBeNull();
    expect(back.worktree_path && existsSync(back.worktree_path)).toBe(true);
    expect(r.patch).toBe('applied');
    expect(readFileSync(join(back.worktree_path!, 'app', 'index.js'), 'utf8')).toContain('fixed');
    expect(env.store.getTask(back.task_id)!.status).toBe('open');
    // 지시하면 같은 팀으로 이어서 일한다
    env.orch.answer(team.id, '하나 더 고쳐 줘');
    await env.orch.idle();
    expect(['waiting_human', 'running', 'done']).toContain(env.store.getTeam(team.id)!.state);
    await expect(env.orch.reopenTask(team.id)).rejects.toThrow();
  });
});

describe('총괄 PR 권한', () => {
  const blocked = (c: string) => PO_GIT_BLOCKED.some((p) => new RegExp(p).test(c));
  const ghPr = (sub: string) => ['gh', 'pr', sub].join(' ');
  it('어느 브랜치든 PR 만들기·병합·고치기·닫기는 되고, 저장소·릴리스 조작은 막힌다', () => {
    expect(blocked(`${ghPr('create')} --base main --head feat`)).toBe(false);
    expect(blocked(`${ghPr('merge')} 12 --squash`)).toBe(false);
    expect(blocked(`${ghPr('edit')} 3 --base dev`)).toBe(false);
    expect(blocked(['gh', 'repo', 'delete', 'x'].join(' '))).toBe(true);
    expect(blocked(['gh', 'release', 'create', 'v1'].join(' '))).toBe(true);
    expect(blocked('git push origin main')).toBe(true);
    // 팀 기본 규칙은 그대로 막는다
    expect(DEFAULT_BLOCKED.some((p) => new RegExp(p).test(`${ghPr('merge')} 1`))).toBe(true);
  });
});

describe('종료 확인 대기 중 총괄 지시', () => {
  it('완료 보고 뒤(작업종료 대기) 총괄이 send_to_team 하면 그 지시로 바로 이어서 일한다', async () => {
    const prompts: string[] = [];
    const env = setup(async (spec) => { prompts.push(spec.prompt); (spec.toolsImpl as TeamTools).report('done', prompts.length === 1 ? '1차 끝' : '추가 지시도 끝'); });
    const team = env.orch.createFromProposal(env.propose().id);
    await env.orch.start(team.id); await env.orch.idle();
    expect(env.store.getTeam(team.id)!.state).toBe('waiting_human');
    expect(env.po.tools().sendToTeam(team.id, '테스트 하나 더 추가해')).toBe('전달했다.');
    await env.orch.idle();
    expect(prompts.length).toBe(2);
    expect(prompts[1]).toContain('총괄 직접 지시: 테스트 하나 더 추가해');
    const t = env.store.getTeam(team.id)!;
    expect(t.state).toBe('waiting_human'); // 다시 완료 보고 → 다시 종료 확인 대기
    expect(JSON.parse(t.question!).kind).toBe('close');
  });
});
