import { describe, expect, it } from 'vitest';
import { statusOf, SLOW_MS } from '../web/src/phase.ts';
import { agentPhase, setPhase } from '../server/agents/phase.ts';
import type { McpApprovalView, TurnStep } from '../shared/types.ts';

const T0 = Date.parse('2026-12-21T10:00:00Z');
const iso = (ms: number) => new Date(T0 + ms).toISOString();
const done: TurnStep = { tool: 'mcp__claude-artifacts__publish_files', at: iso(0), end: iso(1400), ok: true, title: 'claude.ai 아티팩트 · 파일 게시' };

describe('「생각 중」 상태 한 줄', () => {
  it('마지막 행동이 끝난 뒤 7분 넘게 → 도구가 아니라 「다음 단계 생각 중 · 마지막 행동 끝난 지」 + 5분 넘으면 오래 걸림', () => {
    const s = statusOf({ phase: { kind: 'model', since: iso(1400) }, steps: [done], now: T0 + 1400 + 7 * 60_000 });
    expect(s).toMatchObject({ kind: 'model', icon: '💭', after: true, slow: true });
    expect(s.since).toBe(T0 + 1400);
    expect(statusOf({ phase: { kind: 'model', since: iso(1400) }, steps: [done], now: T0 + 60_000 }).slow).toBe(false);
    expect(SLOW_MS).toBe(5 * 60_000);
  });

  it('도구 실행 중이면 그 행동 제목과 시작 시각(실시간 경과)', () => {
    const run: TurnStep = { tool: 'Bash', at: iso(5000), end: null, ok: null, title: '시험 실행' };
    expect(statusOf({ phase: { kind: 'tool', since: iso(5000) }, steps: [done, run], now: T0 + 130_000, stepName: (x) => x.title ?? x.tool })).toMatchObject({ kind: 'tool', icon: '▶', title: '시험 실행', since: T0 + 5000 });
    // 옛 서버(phase 없음)도 끝나지 않은 행동으로
    expect(statusOf({ steps: [done, run], now: T0 + 9000 }).kind).toBe('tool');
  });

  it('최종 답을 받고 턴 끝을 기다리면 「답 받음 · 마무리 대기」(1분 넘으면 곧 마무리 표시)', () => {
    const s = statusOf({ phase: { kind: 'finishing', since: iso(1400) }, steps: [done], now: T0 + 1400 + 30_000 });
    expect(s).toMatchObject({ kind: 'finishing', icon: '✅', since: T0 + 1400, slow: false });
    expect(statusOf({ phase: { kind: 'finishing', since: iso(1400) }, steps: [done], now: T0 + 1400 + 61_000 }).slow).toBe(true);
  });

  it('허락 카드가 있으면 가장 먼저 · 무거운 명령 차례 · 백그라운드 작업', () => {
    const ap: McpApprovalView = { id: 'ap1', org_id: 'o', team_id: null, who: 'po', service: 'notion', label: 'Notion', tool: 'mcp__notion__notion-update-page', cls: 'write', preview: '{"page":"x"}', created_at: iso(0) };
    const s = statusOf({ phase: { kind: 'gate', since: iso(0) }, steps: [], approvals: [ap], now: T0 + 1000 });
    expect(s).toMatchObject({ kind: 'approval', icon: '⏳', approvalId: 'ap1' });
    expect(s.title).toContain('notion-update-page');
    expect(statusOf({ phase: { kind: 'heavy', since: iso(0), detail: 'npm test', n: 2 }, now: T0 })).toMatchObject({ kind: 'heavy', n: 2 });
    expect(statusOf({ phase: { kind: 'background', since: iso(0), n: 3 }, steps: [done], now: T0 })).toMatchObject({ kind: 'background', n: 3 });
  });

  it('행동이 없으면 턴 시작부터 생각 중(마지막 행동 문구 없음)', () => {
    expect(statusOf({ steps: [], turnSince: iso(0), now: T0 + 1000 })).toMatchObject({ kind: 'model', after: false, since: T0 });
  });
});

describe('서버 상태 기록', () => {
  it('setPhase → agentPhase · null 이면 지움', () => {
    setPhase('ag-1', 'background', null, 2);
    expect(agentPhase('ag-1')).toMatchObject({ kind: 'background', n: 2 });
    setPhase('ag-1', null);
    expect(agentPhase('ag-1')).toBeNull();
  });
});
