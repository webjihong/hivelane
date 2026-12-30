/** 1인 + 독립 검토 1회: 보고 관문 · 횟수 · 읽기 강제 · 사용자가 만든 것 유지 · 구성별 시간 비교 */
import { expect, it, vi } from 'vitest';
import { NullNotifier } from '../server/notify/index.ts';
import { PoHub } from '../server/po/hub.ts';
import { HeavySlots } from '../server/po/slots.ts';
import { Search } from '../server/search/index.ts';
import { Orchestrator, type TurnRunner } from '../server/teams/orchestrator.ts';
import { isReviewCommand } from '../server/agents/readOnly.ts';
import { keepReview } from '../server/teams/timeSpent.ts';
import { leadTimes, seedRoles, upsertRole, getRole, policyAt } from '../server/teams/roles.ts';
import type { TurnSpec } from '../server/agents/runner.ts';
import type { TeamTools } from '../server/teams/tools.ts';
import type { WorkType } from '../shared/roles.ts';
import { makeRepo, testEnv } from './helpers.ts';

type Hook = (i: unknown, id: string, o: { signal: AbortSignal }) => Promise<{ hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string; updatedInput?: { prompt?: string } } }>;
let hook: Hook | null = null;
vi.mock('@anthropic-ai/claude-agent-sdk', async (orig) => ({
  ...(await orig<object>()),
  query: ({ options }: { options: { hooks: { PreToolUse: { hooks: Hook[] }[] } } }) => {
    hook = options.hooks.PreToolUse[0]!.hooks[0]!;
    const g = (async function* () { await new Promise((r) => setTimeout(r, 300)); yield { type: 'result', subtype: 'success', result: 'x', session_id: 's', total_cost_usd: 0, usage: {}, is_error: false }; })();
    return Object.assign(g, { interrupt: async () => {}, stopTask: async () => {}, close: () => {} });
  },
}));

function world() {
  const { cfg, store } = testEnv();
  const specs: TurnSpec[] = [];
  const runner: TurnRunner = { runTurn: async (s) => { specs.push(s); return { ok: true, subtype: 'success', text: '-', costUsd: 0, sessionId: 's', interrupted: false, error: null, contextTokens: 0 }; } };
  const notifier = new NullNotifier();
  const orch = new Orchestrator({ cfg, store, runner, slots: new HeavySlots(1), notifier });
  const po = new PoHub({ cfg, store, runner, orch, search: new Search(store), notifier });
  const pid = store.insertProject({ name: 'shop', path: makeRepo(), base_ref: 'main', deps_strategy: 'none', heavy_patterns: [], blocked_patterns: [], memory_paths: [], default_template_id: null }).id;
  const org = store.getProject(pid)!.org_id ?? 'o-default';
  const make = (title: string, work_type: WorkType, x: object = {}) => {
    po.get(org).tools().proposeTeam({ project: pid, title, instruction: title, brief: title, work_type, priority: 'normal', ...x });
    return orch.createFromProposal(store.listProposals().find((p) => p.title === title)!.id).id;
  };
  const tools = (id: string) => (orch as unknown as { toolsFor(id: string): TeamTools }).toolsFor(id);
  let n = 0;
  const reviewed = (id: string, status = 'ok') => { const a = store.agentByRole(id, 'pm')!; const u = `rv${++n}`; store.startRun({ agent_id: a.id, team_id: id, tool_use_id: u, tool: 'Agent', command: 'review' }); store.endRun(u, status as 'ok'); };
  return { store, orch, po, pid, org, specs, make, tools, reviewed };
}

it('큰 일의 1인 팀: 검토 없이 완료 보고하면 한 번 되돌리고, 검토를 받으면 통과한다 · 구성은 1인 그대로', () => {
  const w = world();
  for (const t of ['major', 'new'] as const) {
    const id = w.make(`일 ${t}`, t);
    expect(w.store.teamAgents(id)).toHaveLength(1);
    expect(w.tools(id).report('done', '끝')).toContain('아직 보고를 받지 않았다');
    w.reviewed(id, 'error'); // 실패한 호출은 검토가 아니다
    w.reviewed(id);
    expect(w.tools(id).report('done', '끝')).toContain('보고를 받았다');
  }
});

it('검토 없이 두 번째로 보고하면 받되 기록에 남긴다 · 실패 보고는 막지 않는다 · 작은 일·검증 역할이 있는 팀은 강제하지 않는다', () => {
  const w = world();
  const a = w.make('새 것', 'new');
  expect(w.tools(a).report('failed', '못 함')).toContain('보고를 받았다');
  expect(w.tools(a).report('done', '문서만')).toContain('아직');
  expect(w.tools(a).report('done', '문서만')).toContain('보고를 받았다');
  expect(JSON.stringify(w.store.teamDetail(a)!.decisions)).toContain('독립 검토를 받지 않고 끝냄');
  for (const t of ['ui', 'simple', 'modify'] as const) expect(w.tools(w.make(`작은 ${t}`, t)).report('done', '끝')).toContain('보고를 받았다');
  const b = w.make('여러 명', 'new', { members: [{ role: 'pm' }, { role: 'dev' }, { role: 'qa' }], reason: '화면 확인을 따로 맡겨야 함' });
  expect(w.tools(b).report('done', '끝')).toContain('보고를 받았다');
  // 도중에 검증 역할이 붙으면 그 역할이 대신한다
  const c = w.make('커진 일', 'new');
  w.orch.expandTeam(c, [{ role: 'pm' }, { role: 'dev' }, { role: 'qa' }], '사용자', '커짐');
  expect(w.tools(c).report('done', '끝')).toContain('보고를 받았다');
  // 검증 역할이 빠지면 독립 검토가 다시 필요하다 · 되돌림과 기록은 팀마다 한 번
  w.store.setKv(`roles:${b}`, w.store.getKv(`roles:${a}`, []));
  expect(w.tools(b).report('done', '끝')).toContain('아직');
  expect(w.tools(b).report('done', '끝')).toContain('보고를 받았다');
  expect(w.tools(b).report('done', '추가 질문 답')).toContain('보고를 받았다');
  expect(w.store.teamDetail(b)!.decisions.filter((x) => JSON.stringify(x).includes('받지 않고'))).toHaveLength(1);
  // 이 기준 전에 만든 팀(표시 없음)은 그대로
  const d = w.make('예전 팀', 'new');
  w.store.setKv(`compose:${d}`, { reason: null, size: null, work_type: 'new' });
  expect(w.tools(d).report('done', '끝')).toContain('보고를 받았다');
});

it('턴 명세: 검토 담당은 읽기 도구만 · 한 일에 두 번까지', async () => {
  const w = world();
  const id = w.make('기능', 'new');
  await w.orch.start(id); await w.orch.idle();
  const s = w.specs[0]!;
  expect(s.systemAppend).toContain('독립 검토 1회 (이 일은 꼭 받는다)');
  const r = s.subagents!.review!;
  expect(r).toMatchObject({ readOnly: true, tools: ['Read', 'Glob', 'Grep', 'Bash'] });
  expect(r.prompt).toContain('한 번뿐인 검토');
  expect(s.agentGate!('review')).toBeNull();
  w.reviewed(id); expect(s.agentGate!('review')).toBeNull();
  w.reviewed(id); expect(s.agentGate!('review')).toContain('이미 받았다');
  expect(s.agentGate!('Explore')).toBeNull();
});

it('검토 명령: 읽기만 통과', () => {
  for (const c of ['git diff main...HEAD', 'git show HEAD --stat | head -20', 'git status && git log --oneline', "sed -n '1,40p' a.ts", 'cat a.ts 2>/dev/null', 'git diff 2>&1 | head', 'ls -la', "git diff main -- ':(exclude)a'", 'git show HEAD:a.ts | sort -u']) expect(isReviewCommand(c), c).toBe(true);
  for (const c of ['npm test', 'git branch -D x', 'git diff --output=x', 'git diff --ext-diff', 'sort -o a b', 'sort -uo a b', 'uniq a b', "sed -n 'w x' a", "sed -n '1p' a -i", 'cat a > b', 'echo $(rm a)', 'git status; rm a', 'git status & rm a', 'GIT_EXTERNAL_DIFF=x git diff', 'find . -delete', 'curl http://x', 'git commit -m x', 'python3 -V', '', 'diff <(npm test) /dev/null', 'nl <(python3 x.py)', 'diff =(rm a) b', "ls *(e:'rm a':)", "git diff '--output=x'", 'git diff --out"put"=x', 'git diff --outp=x', 'git diff --o\\utput=x', 'git diff --out{put,}=x', 'git diff --$x', "sort '-o' a b", 'sort --outp=a b', "sed -n '1p' '-i' a", 'file -C -m a', "echo # '\ndiff <(rm a) b #'", 'git status\nrm a', 'nl a >&1x', 'diff a b >&2out.txt', 'nl a >/dev/nullx']) expect(isReviewCommand(c), c).toBe(false);
});

it('실제 실행 훅: 검토 담당의 쓰기·시험·하위 호출은 거절, 읽기는 통과 · 인계 메모가 붙고 횟수 관문이 걸린다', async () => {
  const { AgentRunner, TurnHandle } = await import('../server/agents/runner.ts');
  const { store } = testEnv();
  const agent = store.insertAgent({ team_id: null, role_key: 'pm', role_name: '개발', model: 'opus', run_mode: 'session', system_prompt: '', allowed_tools: [] });
  const runner = new AgentRunner({ store, slots: new HeavySlots(1), pathToClaude: '/usr/bin/true' });
  let block = false;
  const review = { description: 'd', prompt: 'p', model: 'opus', tools: ['Read', 'Glob', 'Grep', 'Bash'], roleAgentId: agent.id, roleName: '독립 검토', readOnly: true };
  const spec = { agent, team: null, prompt: 'x', cwd: '/w/repo', systemAppend: '', allowedTools: ['Bash', 'Agent', 'Write'], writableRoots: ['/w/repo'], blockedPatterns: [], envMine: true, subagents: { review }, agentGate: () => (block ? '이미 받았다' : null) };
  const done = runner.runTurn(spec as unknown as Parameters<typeof runner.runTurn>[0], new TurnHandle());
  for (let i = 0; i < 100 && !hook; i++) await new Promise((r) => setTimeout(r, 5));
  let n = 0;
  const run = async (tool_name: string, tool_input: object, agent_type?: string) => (await hook!({ hook_event_name: 'PreToolUse', tool_name, tool_input, agent_type, cwd: '/w/repo', tool_use_id: `t${++n}` }, `t${n}`, { signal: new AbortController().signal })).hookSpecificOutput;
  for (const [t, i] of [['Write', { file_path: '/w/repo/a', content: 'x' }], ['Edit', { file_path: '/w/repo/a' }], ['Bash', { command: 'npm test' }], ['Bash', { command: 'echo x > a' }], ['Agent', { subagent_type: 'review', prompt: 'x' }], ['mcp__notion__notion-update-page', {}], ['mcp__hivelane__report', {}]] as const) expect((await run(t, i, 'review'))?.permissionDecision, `${t} ${JSON.stringify(i)}`).toBe('deny');
  expect((await run('Bash', { command: 'git diff main' }, 'review'))?.permissionDecision).toBe('allow');
  expect((await run('Read', { file_path: '/w/repo/a' }, 'review'))?.permissionDecision).not.toBe('deny');
  expect((await run('Agent', { subagent_type: 'review', prompt: 'x' }))?.permissionDecision).toBe('allow');
  block = true;
  expect((await run('Agent', { subagent_type: 'review', prompt: 'x' }))?.permissionDecisionReason).toContain('이미 받았다');
  await done;
});

it('사용자가 고친 역할·추천 구성은 그대로 · 안 고친 예전 설명만 새 글로 · 종류 없는 제안은 사용자 기본 구성을 따른다', () => {
  const w = world();
  const qa = getRole(w.store, 'qa')!;
  upsertRole(w.store, { ...qa, description: '우리 팀 QA' });
  const at = policyAt(w.store);
  seedRoles(w.store);
  expect(getRole(w.store, 'qa')!.description).toBe('우리 팀 QA');
  expect(policyAt(w.store)).toBe(at);
  upsertRole(w.store, { ...qa, description: '완료 기준 대조·테스트·타입 검사(고치지 않음)' });
  seedRoles(w.store);
  expect(getRole(w.store, 'qa')!.description).toContain('통과한 검사는 결과만');
  const dev = w.store.listTemplates().find((t) => t.id === 'tpl-dev')!;
  const mine = w.store.upsertTemplate({ id: 'tpl-mine', name: '우리 구성', description: '직접', roles: dev.roles });
  w.store.updateProject(w.pid, { default_template_id: mine.id });
  w.po.get(w.org).tools().proposeTeam({ project: w.pid, title: '종류 없음', instruction: 'x', brief: 'y', priority: 'normal' });
  expect(w.store.listProposals().find((p) => p.title === '종류 없음')!.roles.map((r) => r.key)).toEqual(dev.roles.map((r) => r.key));
});

it('구성별 시간: 지시 → 보고·병합·운영을 할 일에서, 기준 바꾸기 앞뒤를 나눠 잰다', () => {
  const w = world(); const db = w.store.db;
  const T = Date.now() - 86_400_000; const iso = (min: number) => new Date(T + min * 60_000).toISOString();
  w.store.setKv('policy:solo_review', { at: iso(500) });
  const run = (team: string, roles: string, from: number, to: number, spent: object | null = null) => db.prepare("INSERT INTO work_runs (team_id, org_id, title, ai_min, wait_min, cost_usd, steps, status, started_at, finished_at, roles, spent) VALUES (?, ?, 'x', ?, 0, 0, 1, 'done', ?, ?, ?, ?)").run(team, w.org, to - from, iso(from), iso(to), roles, spent ? JSON.stringify(spent) : null);
  const todo = (team: string, asked: number, report: number, dev: number | null, prod: number | null) => {
    const id = Number(db.prepare("INSERT INTO todos (org_id, title, state, by, created_at, updated_at, dev_at, prod_at) VALUES (?, 'x', 'done', 'x', ?, ?, ?, ?)").run(w.org, iso(asked), iso(asked), dev === null ? null : iso(dev), prod === null ? null : iso(prod)).lastInsertRowid);
    db.prepare("INSERT INTO todo_links (todo_id, kind, ref, created_at) VALUES (?, 'report', ?, ?)").run(id, `${team}:${iso(report)}`, iso(report));
  };
  run('t-a', 'PM+개발+QA', 10, 100); todo('t-a', 0, 100, 130, null);
  run('t-b', '1인(개발)', 610, 630, { handoff_list: [{ to: 'review', min: 3, lag_sec: null }] });
  todo('t-b', 600, 630, 640, 700); todo('t-b', 605, 630, null, null); // 한 번에 끝낸 할 일 둘 = 일 하나 · 하나라도 병합 안 됐으면 병합은 아직
  const r = leadTimes(w.store, w.org);
  expect(r).toEqual([
    { roles: '1인(개발)+검토', after: true, n: 1, ai: [20, 20, 1], report: [30, 30, 1], merge: null, prod: null, card: null },
    { roles: 'PM+개발+QA', after: false, n: 1, ai: [90, 90, 1], report: [100, 100, 1], merge: [130, 130, 1], prod: null, card: null },
  ]);
  const h = (to: string) => ({ to, min: 1, lag_sec: null });
  expect(keepReview([...Array(12).fill(h('Explore')), h('review')], 10).map((x) => x.to)).toEqual([...Array(9).fill('Explore'), 'review']);
  const text = w.po.get(w.org).tools().listRoles();
  expect(text).toMatch(/새 기준[\s\S]*1인\(개발\)\+검토\(1건\) · AI 20\/20분\(1건\) · 지시→보고 30[\s\S]*### 그 전[\s\S]*PM\+개발\+QA/);
});
