import { describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beginJob, endJob } from '../server/progress.ts';
import { DEFAULT_BLOCKED, DEFAULT_HEAVY, pickTemplate, soloTemplate } from '../server/store.ts';
import { wipCount } from '../server/projects/git.ts';
import { isEditRun, timeSpent } from '../server/teams/timeSpent.ts';
import { handoffNote } from '../server/teams/handoff.ts';
import { taskStatusText } from '../server/po/agent.ts';
import { makeRepo, testEnv } from './helpers.ts';

function env() {
  const { store } = testEnv();
  const repo = makeRepo();
  const project = store.insertProject({ name: 'demo', path: repo, base_ref: 'main', deps_strategy: 'none', heavy_patterns: DEFAULT_HEAVY, blocked_patterns: DEFAULT_BLOCKED, memory_paths: [], default_template_id: 'tpl-dev' });
  const team = store.insertTeam({ name: 't', project_id: project.id, lifetime: 'task', managed_by: 'po', state: 'running', worktree_path: repo } as never);
  const pm = store.insertAgent({ team_id: team.id, role_key: 'pm', role_name: 'PM', model: 'opus', run_mode: 'session', system_prompt: '', allowed_tools: [] });
  const dev = store.insertAgent({ team_id: team.id, role_key: 'dev', role_name: '개발', model: 'opus', run_mode: 'subagent', parent_agent_id: pm.id, system_prompt: '', allowed_tools: [] });
  return { store, repo, team: store.getTeam(team.id)!, pm, dev };
}

const T0 = Date.parse('2026-12-21T00:00:00.000Z');
const at = (sec: number) => new Date(T0 + sec * 1000).toISOString();
function run(store: ReturnType<typeof env>['store'], r: { agent: string; team: string; tool: string; cmd?: string; s: number; e: number; waited?: number; status?: string }) {
  store.db.prepare('INSERT INTO runs (agent_id, team_id, tool_use_id, tool, command, status, waited_ms, started_at, ended_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(r.agent, r.team, `tu-${Math.random()}`, r.tool, r.cmd ?? null, r.status ?? 'ok', r.waited ?? 0, at(r.s), at(r.e));
}

describe('시간을 어디에 썼나(timeSpent)', () => {
  it('첫 수정까지 · 넘김 횟수·지연 · 줄 대기 · 도구 vs 모델', () => {
    const { store, team, pm, dev } = env();
    run(store, { agent: pm.id, team: team.id, tool: 'Read', cmd: '/r/a.ts', s: 10, e: 11 });
    run(store, { agent: pm.id, team: team.id, tool: 'Agent', s: 30, e: 330 });
    run(store, { agent: dev.id, team: team.id, tool: 'Bash', cmd: 'cat a.ts', s: 40, e: 42 });
    run(store, { agent: dev.id, team: team.id, tool: 'Bash', cmd: "python3 - <<'EOF'\nopen(p,'w').write(s)\nEOF", s: 60, e: 61 });
    run(store, { agent: dev.id, team: team.id, tool: 'Bash', cmd: 'npx vitest run', s: 100, e: 280, waited: 60_000 });
    const s = timeSpent(store.db, team.id, at(0), at(400))!;
    expect(s.total_min).toBeCloseTo(6.7, 1);
    expect(s.first_edit_min).toBe(1); // 60초
    expect(s.handoffs).toBe(1);
    expect(s.handoff_list[0]).toEqual({ to: 'dev', min: 5, lag_sec: 10 });
    expect(s.queue_min).toBe(1);
    // 도구: Read 1초 + cat 2초 + python 1초 + vitest 180-60=120초 = 124초
    expect(s.tool_min).toBeCloseTo(2.1, 1);
    // 모델: PM Read→Agent 19초 · dev 42→60 18초 + 61→100 39초 = 76초
    expect(s.model_min).toBeCloseTo(1.3, 1);
    expect(s.agents).toBe(2);
  });

  it('파일을 쓰는 Bash 판정(읽기·리다이렉트 /dev/null 은 아님)', () => {
    expect(isEditRun('Edit', null)).toBe(true);
    expect(isEditRun('Bash', "sed -i '' 's/a/b/' x.ts")).toBe(true);
    expect(isEditRun('Bash', 'cat > src/a.ts <<EOF')).toBe(true);
    expect(isEditRun('Bash', 'npx tsc --noEmit 2>&1 | tail -5')).toBe(false);
    expect(isEditRun('Bash', 'grep -n foo a.ts > /dev/null')).toBe(false);
    expect(isEditRun('Read', '/x/a.ts')).toBe(false);
  });

  it('일이 끝나면 work_runs 에 실측(spent)을 남긴다', () => {
    const { store, team, pm } = env();
    beginJob(store, team, '작은 일', T0);
    const started = (store.db.prepare('SELECT started_at FROM team_progress WHERE team_id = ?').get(team.id) as { started_at: string }).started_at;
    store.db.prepare("UPDATE team_progress SET active_ms = 120000 WHERE team_id = ?").run(team.id);
    store.db.prepare('INSERT INTO runs (agent_id, team_id, tool_use_id, tool, command, status, waited_ms, started_at, ended_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(pm.id, team.id, 'x', 'Edit', '/r/a.ts', 'ok', 0, started, started);
    const w = endJob(store, store.getTeam(team.id)!, 'done')!;
    const row = store.db.prepare('SELECT spent FROM work_runs WHERE id = ?').get(w.id) as { spent: string };
    expect(JSON.parse(row.spent)).toMatchObject({ first_edit_min: 0, handoffs: 0 });
    // 팀 상세도 같은 값(마지막 일)
    expect(store.teamDetail(team.id)!.spent).toMatchObject({ first_edit_min: 0 });
  });
});

describe('작업 중 변경(커밋 전)', () => {
  it('git status 로 세고 팀 목록·get_task_status 에 보인다', async () => {
    const { store, repo, team } = env();
    expect(await wipCount(repo)).toBe(0);
    writeFileSync(join(repo, 'README.md'), '# changed\n');
    writeFileSync(join(repo, 'new.txt'), 'x\n');
    expect(await wipCount(repo)).toBe(2);
    store.setWip(team.id, 2);
    expect(store.teamView(store.getTeam(team.id)!).wip?.n).toBe(2);
    const d = store.teamDetail(team.id)!;
    expect(taskStatusText(team, d, false, () => team.name as never)).toContain('작업 중 변경 2개');
    // 끝난 팀은 지운다
    store.keepWip(new Set());
    expect(store.teamView(store.getTeam(team.id)!).wip).toBeNull();
    expect(await wipCount('/no/such/dir')).toBeNull();
  });
});

describe('소규모·긴급 빠른 경로(템플릿 고르기)', () => {
  it('size small · urgent → 1인팀, large → 큰 기능 팀, 보통 → 프로젝트 기본, 직접 고른 템플릿은 그대로', () => {
    const { store } = env();
    const solo = soloTemplate(store)!;
    expect(solo.roles).toHaveLength(1);
    expect(pickTemplate(store, { size: 'small' }).id).toBe(solo.id);
    expect(pickTemplate(store, { priority: 'urgent' }).id).toBe(solo.id);
    expect(pickTemplate(store, { priority: 'urgent', size: 'normal', projectDefault: 'tpl-research' }).id).toBe('tpl-research');
    expect(pickTemplate(store, { size: 'large' }).id).toBe('tpl-big');
    expect(pickTemplate(store, {}).id).toBe('tpl-dev');
    expect(pickTemplate(store, { template_id: 'tpl-dev', size: 'small' }).id).toBe('tpl-dev');
  });

  it('사용자가 만든 1인팀(역할 하나)이 있으면 그것을 먼저', () => {
    const { store } = env();
    store.upsertTemplate({ id: 'tpl-1', name: '1인팀', description: '', roles: [{ key: 'pm', name: 'PM', model: 'opus', mode: 'session', tools: 'pm' }] });
    expect(soloTemplate(store)!.id).toBe('tpl-1');
  });
});

describe('넘김 인계 메모', () => {
  it('PM 이 읽은 파일·팀원이 고친 파일·이미 돌린 검사를 붙인다', () => {
    const { store, team, pm, dev } = env();
    run(store, { agent: pm.id, team: team.id, tool: 'Read', cmd: '/r/src/a.ts', s: 1, e: 2 });
    run(store, { agent: pm.id, team: team.id, tool: 'Grep', cmd: 'PAYMENT_METHOD', s: 3, e: 4 });
    run(store, { agent: dev.id, team: team.id, tool: 'Edit', cmd: '/r/src/b.ts', s: 5, e: 6 });
    run(store, { agent: dev.id, team: team.id, tool: 'Bash', cmd: 'npx vitest run src/b.test.ts', s: 7, e: 20 });
    const n = handoffNote(store.db, { teamId: team.id, pmId: pm.id, since: at(0), cwd: '/r' })!;
    expect(n).toContain('PM 이 이미 읽은 파일: src/a.ts');
    expect(n).toContain('PAYMENT_METHOD');
    expect(n).toContain('팀원이 이미 고친 파일: src/b.ts');
    expect(n).toContain('끝남: npx vitest run src/b.test.ts');
    // 기록이 없으면 붙이지 않는다
    expect(handoffNote(store.db, { teamId: team.id, pmId: pm.id, since: at(100), cwd: '/r' })).toBeNull();
  });
});
