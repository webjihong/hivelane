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
    expect(await env.po.tools().sendToTeam(team.id, '테스트 하나 더 추가해')).toContain('다시 일한다');
    await env.orch.idle();
    expect(prompts.length).toBe(2);
    expect(prompts[1]).toContain('총괄 직접 지시: 테스트 하나 더 추가해');
    const t = env.store.getTeam(team.id)!;
    expect(t.state).toBe('waiting_human'); // 다시 완료 보고 → 다시 종료 확인 대기
    expect(JSON.parse(t.question!).kind).toBe('close');
  });
});

describe('PM 질문 대기 중 총괄 지시·재개', () => {
  it('ask_human 으로 기다리는 업무 팀에 총괄이 send_to_team 하면 질문의 답으로 처리해 바로 다시 일한다', async () => {
    const prompts: string[] = [];
    const env = setup(async (spec) => {
      prompts.push(spec.prompt);
      const tools = spec.toolsImpl as TeamTools;
      if (prompts.length === 1) tools.askHuman('어느 결제 상태를 기준으로 할까요?', ['completed', 'paid']); else tools.report('done', '끝');
    });
    const team = env.orch.createFromProposal(env.propose().id);
    await env.orch.start(team.id); await env.orch.idle();
    expect(env.store.getTeam(team.id)!.state).toBe('waiting_human');
    expect(env.store.getTeam(team.id)!.question).not.toBeNull();
    // 재개로는 질문 대기가 풀리지 않는다 → 거짓 「재개했다」 대신 실패와 이유
    const res = await env.po.tools().resumeTeam(team.id);
    expect(res).toContain('재개하지 못했다');
    expect(res).toContain('send_to_team');
    // 총괄 지시 한 번 → 질문 카드 답변됨(question 비움) + running → PM 이 그 답으로 이어서 일함
    expect(await env.po.tools().sendToTeam(team.id, 'paid 기준으로 해')).toContain('질문의 답으로 전달');
    expect(env.store.getTeam(team.id)!.question).toBeNull();
    expect(['running', 'waiting_human']).toContain(env.store.getTeam(team.id)!.state);
    await env.orch.idle();
    expect(prompts[1]).toContain('총괄 답변: paid 기준으로 해');
    const msgs = env.store.teamDetail(team.id)!.messages;
    expect(msgs.some((m) => m.from_label === 'PO' && m.kind === 'reply' && m.body === 'paid 기준으로 해')).toBe(true);
    expect(JSON.parse(env.store.getTeam(team.id)!.question!).kind).toBe('close'); // 끝나면 다시 종료 확인 대기
  });

  it('예산·승인처럼 사람만 답할 질문은 총괄이 풀지 못하고, 재개도 실패를 돌려준다', async () => {
    const env = setup(async (spec) => { (spec.toolsImpl as TeamTools).askHuman('x', []); });
    const team = env.orch.createFromProposal(env.propose().id);
    await env.orch.start(team.id); await env.orch.idle();
    env.store.updateTeam(team.id, { question: JSON.stringify({ text: '예산 상한', options: ['+50%', '여기서 마무리'], kind: 'budget' }) });
    expect(await env.po.tools().sendToTeam(team.id, '계속해')).toContain('사람만 답할 수 있는 질문');
    expect(env.store.getTeam(team.id)!.state).toBe('waiting_human');
    expect(await env.po.tools().resumeTeam(team.id)).toContain('재개하지 못했다');
  });
});

describe('총괄이 끝난 업무 팀 다시 살리기(reopen_team · send_to_team as:reopen)', () => {
  it('작업종료된 팀 → reopen_team(지시 포함) → 같은 PM 세션·작업 폴더로 이어서 일함 · 종료 조건·회신 연결 초기화 · 대화 한 줄', async () => {
    const prompts: { prompt: string; resume: string | null }[] = [];
    const env = setup(async (spec) => {
      prompts.push({ prompt: spec.prompt, resume: spec.resume ?? null });
      if (prompts.length === 1) writeFileSync(join(spec.cwd, 'app', 'index.js'), 'export const add = (a, b) => a + b; // fixed\n');
      (spec.toolsImpl as TeamTools).report('done', prompts.length === 1 ? '1차 끝' : '2차 끝');
      return { sessionId: 'sess-1' };
    });
    const team = env.orch.createFromProposal(env.propose().id);
    await env.orch.start(team.id); await env.orch.idle();
    env.orch.finalizeTask(team.id);
    const wt = env.store.getTeam(team.id)!.worktree_path!;
    env.store.setKv(`finishcond:${team.id}`, { text: '예전 조건', quote: 'x', at: '' });
    env.store.setKv(`xorg:team:${team.id}`, { from: 'o-other' });
    // 기본 send_to_team 은 거부하되 안내
    const refused = await env.po.tools().sendToTeam(team.id, '하나 더');
    expect(refused).toContain('reopen_team');
    expect(env.store.getTeam(team.id)!.state).toBe('done');

    const r = await env.po.tools().reopenTeam(team.id, '같은 화면에 버튼 하나 더 필요', '버튼도 고쳐 줘');
    expect(r).toContain('지시를 전했다');
    await env.orch.idle();
    expect(prompts.length).toBe(2);
    expect(prompts[1]!.prompt).toContain('버튼도 고쳐 줘');
    expect(prompts[1]!.resume).toBe('sess-1'); // 같은 PM 대화
    const t = env.store.getTeam(team.id)!;
    expect(t.worktree_path).toBe(wt);
    expect(readFileSync(join(wt, 'app', 'index.js'), 'utf8')).toContain('fixed');
    expect(JSON.parse(t.question!).kind).toBe('close'); // 끝나면 다시 종료 확인
    expect(env.store.getKv(`finishcond:${team.id}`, null)).toBeNull();
    expect(env.store.getKv(`xorg:team:${team.id}`, null)).toBeNull();
    expect(env.store.chat(50).some((c) => c.body.includes('업무팀 복귀(총괄)'))).toBe(true);
    expect(env.store.teamDetail(team.id)!.decisions.some((d) => d.action === 'reopen' && d.actor === 'agent')).toBe(true);
    // 진행률·실측은 새 일로 다시 시작(지난 일과 섞이지 않음)
    expect((env.store.db.prepare('SELECT title FROM team_progress WHERE team_id = ?').get(team.id) as { title: string }).title).toContain('버튼도 고쳐 줘');
  });

  it('worktree 가 지워진 끝난 팀은 브랜치로 복원 · send_to_team as:reopen 으로 한 번에', async () => {
    let n = 0;
    const env = setup(async (spec) => { n++; (spec.toolsImpl as TeamTools).report('done', `끝 ${n}`); });
    const team = env.orch.createFromProposal(env.propose().id);
    await env.orch.start(team.id); await env.orch.idle();
    env.orch.finalizeTask(team.id);
    const { rmSync } = await import('node:fs');
    rmSync(env.store.getTeam(team.id)!.worktree_path!, { recursive: true, force: true });
    expect(await env.po.tools().sendToTeam(team.id, '이어서 해', 'reopen')).toContain('복귀');
    const back = env.store.getTeam(team.id)!;
    expect(back.worktree_path && existsSync(back.worktree_path)).toBe(true);
    await env.orch.idle();
    expect(n).toBe(2);
  });

  it('보관된 팀·직속 팀·끝나지 않은 팀은 거부', async () => {
    const env = setup(async (spec) => { (spec.toolsImpl as TeamTools).report('done', '끝'); });
    const team = env.orch.createFromProposal(env.propose().id);
    await env.orch.start(team.id); await env.orch.idle();
    expect(await env.po.tools().reopenTeam(team.id, '이유')).toContain('끝난 팀이 아니다');
    env.orch.finalizeTask(team.id);
    await env.orch.closeTask(team.id, '사용자', '보관');
    expect(await env.po.tools().reopenTeam(team.id, '이유')).toContain('보관');
    expect(await env.po.tools().sendToTeam(team.id, 'x', 'reopen')).toContain('보관');
    expect(env.store.getTeam(team.id)!.state).toBe('archived');
    const s = env.orch.createStanding({ name: '직속', project_id: null, template_id: null, brief: 'x' });
    env.store.updateTeam(s.id, { state: 'archived' });
    expect(await env.po.tools().reopenTeam(s.id, '이유')).toContain('직속');
  });
});
