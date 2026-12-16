/** 「생각 중」 카드 행동 표시 — 도구별 제목(대상 포함)·가림·시간 짝짓기·묶기 */
import { describe, expect, it } from 'vitest';
import { commandGist, redactSecrets, stepDetail, stepTitle } from '../shared/stepTitle.ts';
import { errLine, pairSteps, parseStepBody } from '../server/agents/turnSteps.ts';
import { groupSteps, stepMs, tenths } from '../web/src/stepGroup.ts';
import type { TurnStep } from '../shared/types.ts';

const names = { team: (id: string) => ({ 's-1': '결제팀' } as Record<string, string>)[id] ?? null, terminal: (id: string) => (id === 'term-a' ? 'web-1' : null) };

describe('도구별 제목', () => {
  it('Bash: description 그대로, 없으면 명령 요약(cd·환경 변수 빼고 · 비밀값 가림)', () => {
    expect(stepTitle('Bash', { command: 'npm test', description: '테스트 돌리기' })).toBe('테스트 돌리기');
    expect(stepTitle('Bash', { command: 'cd /x/y && API_KEY=abc npm run build' })).toBe('npm run build');
    expect(stepTitle('Bash', { command: 'curl -H "Authorization: Bearer abcdefghijklmnopqrstuvwxyz12" https://a' })).toContain('Bearer ***');
  });
  it('파일·검색·웹', () => {
    expect(stepTitle('Read', { file_path: '/Users/me/proj/web/src/App.tsx' })).toBe('src/App.tsx 읽기');
    expect(stepTitle('Edit', { file_path: '/a/b/c.ts' }, 'en')).toBe('Editing b/c.ts');
    expect(stepTitle('Grep', { pattern: 'TurnStep', path: '/r/server/agents' })).toBe('검색: TurnStep (server/agents)');
    expect(stepTitle('Glob', { pattern: '**/*.ts' })).toBe('파일 찾기: **/*.ts');
    expect(stepTitle('WebSearch', { query: 'codex hooks' })).toBe('웹 검색: codex hooks');
    expect(stepTitle('WebFetch', { url: 'https://www.example.com/a/b' })).toBe('웹 읽기: example.com');
  });
  it('총괄·팀 도구: 대상 포함', () => {
    expect(stepTitle('mcp__hivelane__send_to_team', { team_id: 's-1', message: 'x' }, 'ko', names)).toBe('결제팀 팀에 전달');
    expect(stepTitle('mcp__hivelane__get_task_status', {}, 'ko', names)).toBe('팀 상태 조회');
    expect(stepTitle('mcp__hivelane__get_task_status', { team_id: 's-1' }, 'ko', names)).toBe('결제팀 상태 조회');
    expect(stepTitle('mcp__hivelane__get_task_status', { team_id: 's-zz' }, 'ko', names)).toBe('s-zz 상태 조회');
    expect(stepTitle('mcp__hivelane__search_records', { query: '토큰 게이지' })).toBe('기록 검색: 토큰 게이지');
    expect(stepTitle('mcp__hivelane__learn', { name: 'release-flow' })).toBe('배운 것 저장: release-flow');
    expect(stepTitle('mcp__hivelane__terminal_check', { target: 'term-a', command: 'df -h' }, 'ko', names)).toBe('web-1에서 점검: df -h');
    expect(stepTitle('mcp__hivelane__list_projects', {})).toBeNull();
  });
  it('외부 연결: 서비스 · 동작 · 대상(id 면 id)', () => {
    expect(stepTitle('mcp__make__scenarios_get', { scenarioId: 4415 })).toBe('Make · 시나리오 읽기 · 4415');
    expect(stepTitle('mcp__notion__notion-search', { query: '기능요청' })).toMatch(/^Notion · .*기능요청$/);
    expect(stepTitle('mcp__make__scenarios_list', {})).toBeNull();
  });
  it('원문(펼쳐 보기)은 명령만 · 가림 · 400자', () => {
    expect(stepDetail('Bash', { command: 'echo token=supersecretvalue123' })).toBe('echo token=***');
    expect(stepDetail('Read', { file_path: '/a' })).toBeNull();
    expect(stepDetail('Bash', { command: 'x'.repeat(1000) })!.length).toBe(400);
    expect(redactSecrets('ghp_abcdefghijklmnopqrstuvwxyz0123')).toBe('***');
    expect(commandGist('  ls   -la  ')).toBe('ls -la');
  });
});

describe('기록 → 행동(시간 짝짓기·제목·오류)', () => {
  const rows = [
    { kind: 'tool_use', name: 'Bash', body: '테스트 돌리기\n$ npm test', created_at: '2026-12-16T05:00:00.000Z' },
    { kind: 'tool_result', name: null, body: 'ok', created_at: '2026-12-16T05:00:00.340Z' },
    { kind: 'tool_use', name: 'Read', body: 'src/a.ts 읽기', created_at: '2026-12-16T05:00:01.000Z' },
    { kind: 'tool_error', name: null, body: '<tool_use_error>File does not exist.</tool_use_error>\nmore', created_at: '2026-12-16T05:00:01.050Z' },
    { kind: 'tool_use', name: 'mcp__hivelane__report_progress', body: '진행 알림', created_at: '2026-12-16T05:00:02.000Z' },
    { kind: 'tool_result', name: null, body: 'ok', created_at: '2026-12-16T05:00:02.010Z' },
    { kind: 'tool_use', name: 'Grep', body: '검색: x', created_at: '2026-12-16T05:00:03.000Z' },
  ];
  const st = pairSteps(rows);
  it('시작·끝을 각자 시각으로(0초가 아님) · 진행 알림은 목록에서 빠짐', () => {
    expect(st).toHaveLength(3);
    expect(stepMs(st[0]!, 0)).toBe(340);
    expect(tenths(stepMs(st[0]!, 0))).toBe('0.3');
    expect(st[2]!.end).toBeNull();
    expect(stepMs(st[2]!, Date.parse('2026-12-16T05:00:04.500Z'))).toBe(1500);
  });
  it('제목·원문·오류 첫 줄', () => {
    expect(st[0]).toMatchObject({ title: '테스트 돌리기', detail: 'npm test', ok: true, err: null });
    expect(st[1]).toMatchObject({ title: 'src/a.ts 읽기', ok: false, err: 'File does not exist.' });
    expect(parseStepBody('실행: 옛 기록')).toEqual({ title: '실행: 옛 기록', detail: null });
    expect(errLine('\n  \n token=abcdef boom')).toBe('token=*** boom');
  });
});

describe('묶기', () => {
  const S = (tool: string, ok: boolean | null, end: string | null = '2026-12-16T05:00:01.000Z'): TurnStep => ({ tool, at: '2026-12-16T05:00:00.000Z', end, ok });
  it('같은 도구가 연달아 성공하면 한 줄, 실패·진행 중은 따로', () => {
    const g = groupSteps([S('Read', true), S('Read', true), S('Read', true), S('Read', true), S('Bash', true), S('Read', false), S('Read', true), S('Read', null, null)]);
    expect(g.map((x) => `${x[0]!.tool}×${x.length}`)).toEqual(['Read×4', 'Bash×1', 'Read×1', 'Read×1', 'Read×1']);
  });
});
