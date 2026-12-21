/**
 * PM → 팀원 넘김 인계 메모: PM 이 Agent 도구로 팀원을 부를 때 그 지시 끝에 자동으로 붙인다.
 * 실측(L 조직 여러 명 팀 77건): 넘김 자체 지연은 작지만, 팀원이 PM 이 이미 읽은 코드를 다시 읽고, QA 가 개발이 돌린 검사를 다시 돌리는 데 시간이 컸다.
 * 이번 일(지시 하나)에서 PM 이 읽은 파일·찾은 말, 팀원이 고친 파일, 이미 돌린 검사(결과)를 넘겨 같은 탐색·검사를 되풀이하지 않게 한다.
 */
import { relative, isAbsolute } from 'node:path';
import type { DB } from '../db/index.ts';
import { isEditRun } from './timeSpent.ts';

const CHECK = /\b(jest|vitest|pytest|playwright|tsc|eslint|node\s+--test)\b|\bnpm\s+(run\s+)?(test|typecheck|lint|check)\b|\bgo\s+test\b|\bcargo\s+test\b/;

const rel = (cwd: string, p: string) => (isAbsolute(p) && p.startsWith(cwd) ? relative(cwd, p) || '.' : p);
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** 인계 메모(없으면 null). since = 이번 일 시작 시각 */
export function handoffNote(db: DB, p: { teamId: string; pmId: string; since: string; cwd: string }): string | null {
  const runs = db.prepare('SELECT agent_id, tool, command, status FROM runs WHERE team_id = ? AND started_at >= ? ORDER BY id').all(p.teamId, p.since) as { agent_id: string; tool: string; command: string | null; status: string }[];
  if (!runs.length) return null;
  const uniq = (xs: string[], n: number) => [...new Set(xs)].slice(-n);
  const read = uniq(runs.filter((r) => r.agent_id === p.pmId && r.tool === 'Read' && r.command).map((r) => rel(p.cwd, r.command!)), 25);
  const searched = uniq(runs.filter((r) => r.agent_id === p.pmId && (r.tool === 'Grep' || r.tool === 'Glob') && r.command).map((r) => clip(r.command!, 80)), 8);
  const edited = uniq(runs.filter((r) => r.agent_id !== p.pmId && ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(r.tool) && r.command).map((r) => rel(p.cwd, r.command!)), 25);
  const bashEdits = runs.filter((r) => r.agent_id !== p.pmId && r.tool === 'Bash' && isEditRun('Bash', r.command)).length;
  const checks = runs.filter((r) => r.tool === 'Bash' && r.command && CHECK.test(r.command)).slice(-6)
    .map((r) => `- ${r.status === 'ok' ? '끝남' : r.status === 'error' ? '실패/오류' : r.status}: ${clip(r.command!.replace(/\s+/g, ' ').trim(), 160)}`);
  if (!read.length && !searched.length && !edited.length && !bashEdits && !checks.length) return null;
  const out = ['', '## 인계 메모(플랫폼이 붙임 — 이번 일에서 이미 한 것. 같은 탐색·검사를 되풀이하지 말고 필요한 곳만 확인하라)'];
  if (read.length) out.push(`- PM 이 이미 읽은 파일: ${read.join(', ')}`);
  if (searched.length) out.push(`- PM 이 찾아본 말: ${searched.join(' · ')}`);
  if (edited.length || bashEdits) out.push(`- 팀원이 이미 고친 파일: ${edited.join(', ') || '-'}${bashEdits ? ` (셸로 고친 것 ${bashEdits}번 더 · git status 로 확인)` : ''}`);
  if (checks.length) out.push(`- 이미 돌린 검사(최근):\n${checks.join('\n')}\n  → 그 뒤 바뀐 곳이 없으면 같은 검사를 다시 돌리지 말고, 빠진 범위만 확인하라.`);
  return out.join('\n');
}
