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
import { redact } from '../mcp/index.ts';
import { moneyCommand } from './moneyAct.ts';
import { moneyWhy } from './superPerm.ts';

export const PERMIT_WINDOW_MS = 5 * 60_000;

const HARD: [RegExp | 'money', string][] = [
  [/(security\s+(find|dump|export)-|keychain|\.env\b|credentials?|secret|private[_-]?key|id_rsa|id_ed25519|\.ssh\/|gh\s+auth\s+token|aws\s+configure|\bpasswd\b|password)/i, '비밀값·자격증명'],
  [/git\s+push\b[^\n]*(\s-f\b|--force)/i, '강제 push'],
  ['money', '돈이 오가는 일'],
  [/(deploy|release|publish|prod(uction)?\b|terraform\s+(apply|destroy)|kubectl\s+(apply|delete)|helm\s+(install|upgrade)|db:prod|prod:sync|--profile\s+\w+)/i, '운영 배포·인프라'],
  [/(rm\s+-[a-z]*r[a-z]*f|rm\s+-[a-z]*f[a-z]*r|\bdrop\s+(table|database|schema)\b|\btruncate\s+table\b|git\s+reset\s+--hard|git\s+clean\s+-[a-z]*f|\bmkfs\b|\bdd\s+if=|delete\s+from\b)/i, '지우기·되돌리기 어려운 명령'],
];

/* ---------- 예외: 비공개 저장소의 테스트용 프리릴리스 ---------- */

/** 셸 명령을 낱말로(작은·큰따옴표·역슬래시). 명령 연결(; & | ` $( 리다이렉트·줄바꿈)이 따옴표 밖에 있으면 null */
export function shellWords(cmd: string): string[] | null {
  const out: string[] = [];
  let cur = '';
  let has = false;
  let q: '"' | "'" | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    if (q === "'") { if (ch === "'") q = null; else cur += ch; continue; }
    if (q === '"') {
      if (ch === '"') { q = null; continue; }
      if (ch === '\\' && i + 1 < cmd.length) { cur += cmd[++i]; continue; }
      if (ch === '`' || (ch === '$' && cmd[i + 1] === '(')) return null;
      cur += ch; continue;
    }
    if (ch === "'" || ch === '"') { q = ch; has = true; continue; }
    if (ch === '\\' && i + 1 < cmd.length) { cur += cmd[++i]; has = true; continue; }
    if (/[;&|`<>\n]/.test(ch) || (ch === '$' && cmd[i + 1] === '(')) return null;
    if (/\s/.test(ch)) { if (has || cur) out.push(cur); cur = ''; has = false; continue; }
    cur += ch; has = true;
  }
  if (q) return null;
  if (has || cur) out.push(cur);
  return out;
}

/** 허용하는 유일한 앞붙이: gh 가 쓸 계정 토큰을 gh 에서 바로 받는 것(토큰은 gh 프로세스로만 간다) */
const GH_TOKEN_PREFIX = /^\s*GH_TOKEN=\$\(gh auth token(?: --hostname github\.com)? -u ([A-Za-z0-9-]{1,39})\)\s+/;

export interface ReleaseCheck { ok: boolean; why: string; repo?: string; tag?: string; account?: string | null }

/**
 * `gh release create` 가 「비공개 저장소의 테스트용 프리릴리스」 꼴인가(저장소 공개 여부는 따로 확인).
 * 조건: --repo owner/name 명시 · --prerelease · 태그 test-* · 알려진 옵션만 · 명령 연결 없음.
 */
export function parseTestPrerelease(cmd: string): ReleaseCheck | null {
  let rest = cmd;
  let account: string | null = null;
  const m = rest.match(GH_TOKEN_PREFIX);
  if (m) { account = m[1]!; rest = rest.slice(m[0].length); }
  if (!/^\s*gh\s+release\s+create\b/.test(rest)) return null; // 이 예외의 대상이 아님
  const w = shellWords(rest);
  if (!w) return { ok: false, why: '명령 연결·치환이 섞여 있음' };
  const args = w.slice(3);
  const VAL = new Set(['--repo', '-R', '--target', '--title', '-t', '--notes-file', '-F', '--notes', '-n', '--discussion-category', '--notes-start-tag']);
  const FLAG = new Set(['--prerelease', '-p', '--draft', '-d', '--generate-notes', '--verify-tag', '--latest=false', '--fail-on-no-commits']);
  let repo: string | null = null;
  let pre = false;
  const pos: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const eq = a.match(/^(--[a-z-]+)=(.*)$/);
    const name = eq ? eq[1]! : a;
    if (a.startsWith('-') && a !== '-') {
      if (VAL.has(name)) {
        const v = eq ? eq[2]! : args[++i];
        if (v === undefined) return { ok: false, why: `${name} 값 없음` };
        if (name === '--repo' || name === '-R') repo = v;
        continue;
      }
      if (FLAG.has(a) || FLAG.has(name)) { if (name === '--prerelease' || name === '-p') pre = true; continue; }
      return { ok: false, why: `모르는 옵션 ${name}` };
    }
    pos.push(a);
  }
  const tag = pos[0];
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) return { ok: false, why: '--repo 로 저장소(owner/name)를 밝히지 않음' };
  if (!pre) return { ok: false, why: '--prerelease 없음(정식 릴리스)' };
  if (!tag || !/^test-/.test(tag)) return { ok: false, why: '태그가 test- 로 시작하지 않음' };
  return { ok: true, why: '', repo, tag, account };
}

/** 이 요청을 총괄이 판단하면 안 되는 이유(없으면 null) */
export function hardReason(kind: 'approval' | 'tools', command: string | undefined, tools: string[] | undefined, branches: string[]): string | null {
  if (kind === 'tools') return null; // 도구 묶음 권한(WebSearch·WebFetch·Bash 등): 막힌 명령·승인 규칙·쓰기 폴더는 그대로라 총괄이 판단해도 된다
  const cmd = command ?? '';
  const rel = parseTestPrerelease(cmd);
  if (rel) return rel.ok ? null : `하드 차단: 릴리스(${rel.why})`;
  for (const [re, why] of HARD) {
    if (re !== 'money') { if (re.test(cmd)) return `하드 차단: ${why}`; continue; }
    const hit = moneyCommand(cmd);
    if (hit) return `하드 차단: ${why}(${moneyWhy(hit)})`;
  }
  // 보호·기준 브랜치로 직접 push
  const push = cmd.match(/git\s+push\b(.*)/i)?.[1] ?? '';
  if (push && branches.some((b) => b && new RegExp(`(^|[\\s:/])${b.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\s|$)`).test(push))) return '하드 차단: 보호·기준 브랜치 직접 push';
  void tools;
  return null;
}

/** 저장소 공개 여부(gh api) — 'PRIVATE'·'PUBLIC'·'INTERNAL' 또는 확인 실패 null. 테스트는 주입 */
export type VisibilityFn = (repo: string, account: string | null) => Promise<string | null>;
export const ghVisibility: VisibilityFn = async (repo, account) => {
  const { run } = await import('../util.ts');
  const { existsSync } = await import('node:fs');
  const gh = process.env.HIVELANE_GH || (['/opt/homebrew/bin/gh', '/usr/local/bin/gh'].find((p) => existsSync(p)) ?? 'gh');
  let env: NodeJS.ProcessEnv = process.env;
  if (account) { const t = await run(gh, ['auth', 'token', '--hostname', 'github.com', '-u', account]); if (t.code === 0) env = { ...process.env, GH_TOKEN: t.stdout.trim() }; }
  const r = await run(gh, ['api', `repos/${repo}`, '--jq', '.visibility'], { env, timeoutMs: 15_000 });
  return r.code === 0 ? r.stdout.trim().toUpperCase() || null : null;
};

/**
 * 비동기 최종 판정: 프리릴리스 예외는 저장소가 실제로 비공개인지 확인(확인 실패면 사람에게).
 * 돌려주는 값: 총괄이 판단하면 안 되는 이유(없으면 null)
 */
export async function hardReasonAsync(kind: 'approval' | 'tools', command: string | undefined, tools: string[] | undefined, branches: string[], visibility: VisibilityFn = ghVisibility): Promise<string | null> {
  const sync = hardReason(kind, command, tools, branches);
  if (sync || kind !== 'approval') return sync;
  const rel = parseTestPrerelease(command ?? '');
  if (!rel?.ok) return null;
  const v = await visibility(rel.repo!, rel.account ?? null).catch(() => null);
  if (v === 'PRIVATE') return null;
  return v ? `하드 차단: 릴리스(저장소가 비공개가 아님: ${v})` : '하드 차단: 릴리스(저장소 공개 여부를 확인하지 못함)';
}

export interface PermitLog { id: number; org_id: string | null; team_id: string; team_name: string; kind: string; subject: string; decision: 'po_review' | 'approve' | 'deny' | 'handoff' | 'hard' | 'super' | 'on' | 'off'; by: string; reason: string; scope: string | null; created_at: string }

export function logPermit(store: Store, p: Omit<PermitLog, 'id' | 'created_at' | 'team_name' | 'org_id'>): void {
  const t = store.getTeam(p.team_id);
  store.db.prepare('INSERT INTO permit_log (org_id, team_id, kind, subject, decision, by, reason, scope, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(t?.org_id ?? null, p.team_id, p.kind, truncate(redact(p.subject), 500), p.decision, p.by, truncate(redact(p.reason), 1000), p.scope, nowIso());
}

export function permitLogs(store: Store, orgId: string, limit = 50): PermitLog[] {
  // 예전 기록에 남은 토큰 문자열도 보여 줄 때 가린다
  return (store.db.prepare('SELECT l.*, coalesce(t.name, l.team_id) team_name FROM permit_log l LEFT JOIN teams t ON t.id = l.team_id WHERE l.org_id = ? ORDER BY l.id DESC LIMIT ?').all(orgId, limit) as PermitLog[]).map((r) => ({ ...r, subject: redact(r.subject), reason: redact(r.reason) }));
}
