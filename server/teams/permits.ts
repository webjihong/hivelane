/**
 * 「총괄이 권한 요청 판단」(조직 옵션, 기본 끔).
 * 켜면 팀의 명령 승인·임시 권한 요청이 사람 대신 그 조직 총괄에게 사건(permit_request)으로 가고,
 * 총괄은 approve_permission / deny_permission(근거 필수)으로 처리한다. 정해진 시간(5분) 안에 못 하면 사람에게 넘긴다.
 * 사용자가 팀 채널에서 직접 답하면 그게 우선.
 * 하드 차단(설정과 무관하게 늘 사람): 비밀값·자격증명, 강제 push, 보호·기준 브랜치 직접 push, 결제, 운영 배포·인프라,
 * 지우기·되돌리기 어려운 명령. (막힌 명령은 애초에 승인 대상이 아니고, 외부 연결 위험 항목은 따로 사람에게 간다)
 */
import type { Store } from '../store.ts';
import { nowIso, truncate } from '../util.ts';

export const PERMIT_WINDOW_MS = 5 * 60_000;

const HARD: [RegExp, string][] = [
  [/(security\s+(find|dump|export)-|keychain|\.env\b|credentials?|secret|private[_-]?key|id_rsa|id_ed25519|\.ssh\/|gh\s+auth\s+token|aws\s+configure|\bpasswd\b|password)/i, '비밀값·자격증명'],
  [/git\s+push\b[^\n]*(\s-f\b|--force)/i, '강제 push'],
  [/(stripe|paypal|toss|payment|결제|refund|환불|charge)/i, '결제'],
  [/(deploy|release|publish|prod(uction)?\b|terraform\s+(apply|destroy)|kubectl\s+(apply|delete)|helm\s+(install|upgrade)|db:prod|prod:sync|--profile\s+\w+)/i, '운영 배포·인프라'],
  [/(rm\s+-[a-z]*r[a-z]*f|rm\s+-[a-z]*f[a-z]*r|\bdrop\s+(table|database|schema)\b|\btruncate\s+table\b|git\s+reset\s+--hard|git\s+clean\s+-[a-z]*f|\bmkfs\b|\bdd\s+if=|delete\s+from\b)/i, '지우기·되돌리기 어려운 명령'],
];

/** 이 요청을 총괄이 판단하면 안 되는 이유(없으면 null) */
export function hardReason(kind: 'approval' | 'tools', command: string | undefined, tools: string[] | undefined, branches: string[]): string | null {
  if (kind === 'tools') return null; // 도구 묶음 권한: 막힌 명령·승인 규칙·쓰기 폴더는 그대로라 총괄이 판단해도 된다
  const cmd = command ?? '';
  for (const [re, why] of HARD) if (re.test(cmd)) return why;
  // 보호·기준 브랜치로 직접 push
  const push = cmd.match(/git\s+push\b(.*)/i)?.[1] ?? '';
  if (push && branches.some((b) => b && new RegExp(`(^|[\\s:/])${b.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\s|$)`).test(push))) return '보호·기준 브랜치 직접 push';
  void tools;
  return null;
}

export interface PermitLog { id: number; org_id: string | null; team_id: string; team_name: string; kind: string; subject: string; decision: 'po_review' | 'approve' | 'deny' | 'handoff' | 'hard'; by: string; reason: string; scope: string | null; created_at: string }

export function logPermit(store: Store, p: Omit<PermitLog, 'id' | 'created_at' | 'team_name' | 'org_id'>): void {
  const t = store.getTeam(p.team_id);
  store.db.prepare('INSERT INTO permit_log (org_id, team_id, kind, subject, decision, by, reason, scope, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(t?.org_id ?? null, p.team_id, p.kind, truncate(p.subject, 500), p.decision, p.by, truncate(p.reason, 1000), p.scope, nowIso());
}

export function permitLogs(store: Store, orgId: string, limit = 50): PermitLog[] {
  return store.db.prepare('SELECT l.*, coalesce(t.name, l.team_id) team_name FROM permit_log l LEFT JOIN teams t ON t.id = l.team_id WHERE l.org_id = ? ORDER BY l.id DESC LIMIT ?').all(orgId, limit) as PermitLog[];
}
