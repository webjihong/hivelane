/**
 * 읽기만 하는 도구·명령 판정 — 가드를 통과한 읽기는 PreToolUse 훅이 명시적으로 허용한다.
 *
 * 왜: 백그라운드 작업 알림(task-notification)으로 시작된 차례에서는 Claude Code 자체 권한 판정이 허용 목록에 있는 도구까지
 * 「The user doesn't want to take this action right now」로 거절한다(총괄 기록 12-15~17 다수: 감시 결과 cat·gh run view·get_task_status).
 * 훅의 명시적 allow 는 그 판정보다 앞서므로 읽기만 허용해 이 문제를 피하고, 쓰기·운영 명령은 지금처럼 둔다.
 */
import { isReadOnlyCommand } from '../ssh.ts';

/** 읽기 전용 내장 도구 */
export const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch', 'ToolSearch', 'TodoWrite']);
/** 읽기 전용 Hivelane 도구(총괄·팀) */
export const HIVELANE_READ = new Set([
  'list_projects', 'list_templates', 'list_teams', 'get_task_status', 'find_changes', 'get_timeline', 'search_records', 'system_status', 'recall',
  'read_team_patch', 'scan_git_cleanup', 'terminal_list', 'terminal_read', 'terminal_check', 'report_progress', 'read_team_records',
]);

/** 로컬 셸의 읽기 전용 하위 명령(isReadOnlyCommand 목록 + 개발 도구 조회) */
const LOCAL: Record<string, RegExp | true> = {
  gh: /^(run\s+(view|list|watch)|pr\s+(view|list|checks|status|diff)|repo\s+view|release\s+(view|list)|workflow\s+(list|view)|issue\s+(view|list)|auth\s+status|api\s+(?![^|]*(-X|--method)\s*(POST|PUT|PATCH|DELETE))(?![^|]*\s-[fF]\s)(?![^|]*--(field|raw-field|input)\b))/,
  aws: /^(--[\w-]+\s+\S+\s+)*\S+\s+(describe-|list-|get-(?!.*--output-file))\S*|^(--[\w-]+\s+\S+\s+)*s3\s+ls\b|^sts\s+get-caller-identity\b/,
  jq: true, test: true, '[': true, sleep: true, true: true, false: true, printf: true, basename: true, dirname: true, realpath: true, readlink: true,
  diff: true, cmp: true, column: true, nl: true,
  sed: /^(-n\s|-E\s+-n\s|-n\s+-E\s)(?!.*\s-i\b)/,
  cd: true,
};

function segmentOk(seg: string): boolean {
  let p = seg.trim();
  if (!p) return true;
  p = p.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S*)\s+)+/, ''); // 앞의 환경 변수
  p = p.replace(/\s+2>&1$/, '').replace(/\s+2?>\s*\/dev\/null$/, '');
  const [head = '', ...rest] = p.split(/\s+/);
  const name = head.split('/').pop()!;
  // 다른 명령을 실행하거나(env 명령) 파일을 쓰고 보내는(curl -o·-d·-X) 것은 읽기가 아니다
  if (name === 'env' && rest.length) return false;
  if (name === 'curl' && /(^|\s)(-o|-O|--output|-d|--data\S*|-X|--request|-T|--upload-file|-F|--form)\b/.test(rest.join(' '))) return false;
  if (name === 'awk' && /system|print\s*>|getline/.test(rest.join(' '))) return false;
  if (isReadOnlyCommand(p)) return true;
  const rule = LOCAL[name];
  if (rule === undefined) return false;
  return rule === true ? true : rule.test(rest.join(' '));
}

/** 로컬 Bash 명령이 읽기만 하는가(;·&&·||·| 로 이은 조각 모두 · 명령 바꿔치기·heredoc·파일 쓰기 리디렉션 없음) */
export function isReadOnlyLocal(cmd: string): boolean {
  const c = cmd.trim();
  if (!c || c.length > 4000) return false;
  if (/`|\$\(|<<|\btee\b|\bxargs\b|\bsudo\b/.test(c)) return false;
  // > 는 2>&1 · >/dev/null 만
  const noSafe = c.replace(/\d?>&\d(?=$|[\s;&|])/g, '').replace(/\d?>\s*\/dev\/null(?=$|[\s;&|])/g, '');
  if (/>/.test(noSafe)) return false;
  return c.split(/&&|\|\||;|\||\n/).every(segmentOk);
}

/**
 * 독립 검토 담당이 쓸 수 있는 명령인가 — 읽기 판정보다 더 좁다.
 * 훅의 읽기 판정은 이미 가드를 통과한 명령을 빨리 허용하는 데 쓰여 `sort -o`·`git branch -D`·`git diff --output` 까지 걸러 내지는 않는다.
 */
const REVIEW_CMD: Record<string, RegExp> = {
  // git 은 긴 옵션을 줄여 써도 알아듣는다(--outp=x) → 앞글자로 막는다
  git: /^(status|log|diff|show|rev-parse)\b(?!.*\s--(ou|ext|textc))/,
  sed: /^-n\s+\d+(,\d+)?p(\s+[^\s-]\S*)*$/,
  sort: /^(?!.*(^|\s)(-[^\s-]*o|--o|--c))/,
};
const REVIEW_PLAIN = new Set(['ls', 'pwd', 'cat', 'head', 'tail', 'grep', 'egrep', 'wc', 'cut', 'tr', 'stat', 'diff', 'cmp', 'nl', 'jq', 'cd', 'echo', 'basename', 'dirname', 'true']);
export function isReviewCommand(cmd: string): boolean {
  if (!isReadOnlyLocal(cmd)) return false;
  const c = cmd.trim().replace(/\d?>&\d(?=$|[\s;&|])/g, '').replace(/\d?>\s*\/dev\/null(?=$|[\s;&|])/g, '');
  // 여러 줄·주석(#)은 따옴표 짝을 속일 수 있어 받지 않는다
  if (/[\n\r#]/.test(c)) return false;
  // 따옴표 밖의 괄호(<( ) · =( ) · zsh 의 *(e:…:))는 다른 명령을 돌릴 수 있고, \ · $ · {a,b} 는 옵션을 가려 쓸 수 있다
  if (/[()]/.test(c.replace(/'[^']*'|"[^"]*"/g, '')) || /[\\$]|\{[^}]*(,|\.\.)/.test(c)) return false;
  return c.split(/&&|\|\||[;&|\n]/).every((seg) => {
    const [name = '', ...rest] = seg.replace(/['"]/g, '').trim().split(/\s+/); // 옵션에 붙인 따옴표를 풀고 본다
    return !name || REVIEW_PLAIN.has(name) || !!REVIEW_CMD[name]?.test(rest.join(' '));
  });
}

/** 이 도구 호출이 읽기만 하는가(훅이 명시적으로 허용할 대상) */
export function isReadCall(tool: string, input: unknown): boolean {
  if (READ_TOOLS.has(tool)) return true;
  const m = tool.match(/^mcp__hivelane__(.+)$/);
  if (m) return HIVELANE_READ.has(m[1]!);
  if (tool === 'Bash') return isReadOnlyLocal(String((input as { command?: unknown } | null)?.command ?? ''));
  return false;
}
