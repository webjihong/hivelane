/**
 * 도구 호출 하나를 사람이 알아볼 한 줄로 — 「생각 중」 카드·끝난 답의 행동 목록·팀 「지금 단계」가 같이 쓴다.
 * 예: Bash → 에이전트가 적은 description(없으면 명령 앞부분) · Read → 파일 이름 · send_to_team → 「결제팀 팀에 전달」
 *     외부 연결 → 「Make · 시나리오 조회 · 4415」.
 * 순수 함수(이름 바꾸기는 names 로 받음) — 서버가 기록할 때 쓰고, 테스트한다.
 */
import { toolLabel } from './toolNames.ts';

type Lang = 'ko' | 'en';
export interface StepNames { team?(id: string): string | null; terminal?(id: string): string | null }
type In = Record<string, unknown>;

const s = (v: unknown): string => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '');
const one = (v: string, n = 70): string => { const l = v.replace(/\s+/g, ' ').trim(); return l.length > n ? `${l.slice(0, n - 1)}…` : l; };
/** 경로 → 마지막 두 조각(a/b/c/d.ts → c/d.ts) */
export const shortPath = (p: string): string => { const parts = p.split('/').filter(Boolean); return parts.length <= 2 ? p : parts.slice(-2).join('/'); };
const host = (u: string): string => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return one(u, 50); } };

/** 비밀값 가리기(토큰·키·비밀번호·Bearer) */
export function redactSecrets(v: string): string {
  return v
    .replace(/("?(?:password|passwd|pwd|secret|token|api[_-]?key|authorization)"?\s*[:=]\s*)"[^"]*"/gi, '$1"***"')
    .replace(/\b((?:password|passwd|pwd|secret|token|api[_-]?key)\s*=\s*)[^\s"']+/gi, '$1***')
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abposr]-[A-Za-z0-9-]{10,}|sk-(?:ant-|proj-|live_|test_)?[A-Za-z0-9_-]{20,}|[rs]k_(?:live|test)_[A-Za-z0-9]{16,}|secret_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})\b/g, '***')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]{20,}=*/gi, '$1***');
}

/** 명령 앞부분 요약(cd 접두·환경 변수 앞부분 빼고) */
export function commandGist(cmd: string): string {
  let c = cmd.replace(/\s+/g, ' ').trim();
  c = c.replace(/^cd\s+\S+\s*&&\s*/, '');
  c = c.replace(/^(?:[A-Z_][A-Z0-9_]*=\S*\s+)+/, '');
  return one(redactSecrets(c), 60);
}

/** Hivelane 도구 → 대상이 들어간 문장 */
function hivelaneTitle(name: string, i: In, lang: Lang, names: StepNames): string | null {
  const ko = lang === 'ko';
  const team = () => { const id = s(i.team_id); return id ? (names.team?.(id) ?? id) : ''; };
  const term = (id: string) => (id ? (names.terminal?.(id) ?? id) : '');
  switch (name) {
    case 'send_to_team': { const tm = team(); return ko ? `${tm} 팀에 전달` : `Sending to ${tm}`; }
    case 'get_task_status': { const tm = team(); return tm ? (ko ? `${tm} 상태 조회` : `Checking ${tm}`) : (ko ? '팀 상태 조회' : 'Checking teams'); }
    case 'read_team_patch': { const tm = team(); const p = s(i.path); return ko ? `${tm} 변경 내용${p ? `: ${shortPath(p)}` : ''}` : `${tm} changes${p ? `: ${shortPath(p)}` : ''}`; }
    case 'pause_team': return ko ? `${team()} 멈추기` : `Pausing ${team()}`;
    case 'resume_team': return ko ? `${team()} 재개` : `Resuming ${team()}`;
    case 'archive_team': return ko ? `${team()} 정리` : `Archiving ${team()}`;
    case 'finish_team': return ko ? `${team()} 작업종료` : `Ending ${team()}`;
    case 'pin_team': return ko ? `${team()} 「멈추지 않음」 ${i.on ? '켜기' : '끄기'}` : `${i.on ? 'Pinning' : 'Unpinning'} ${team()}`;
    case 'set_priority': return ko ? `${team()} 우선순위: ${s(i.priority)}` : `${team()} priority: ${s(i.priority)}`;
    case 'search_records': return ko ? `기록 검색: ${one(s(i.query), 50)}` : `Searching records: ${one(s(i.query), 50)}`;
    case 'find_changes': { const p = s(i.path_contains); return p ? (ko ? `바뀐 파일 찾기: ${p}` : `Finding changes: ${p}`) : null; }
    case 'learn': return ko ? `배운 것 저장: ${one(s(i.name), 50)}` : `Saving what it learned: ${one(s(i.name), 50)}`;
    case 'recall': return ko ? `배운 것 꺼내기: ${one(s(i.name), 50)}` : `Recalling: ${one(s(i.name), 50)}`;
    case 'forget': return ko ? `배운 것 지우기: ${one(s(i.name), 50)}` : `Forgetting: ${one(s(i.name), 50)}`;
    case 'forward_to_org': return ko ? `${s(i.org)} 조직에 전달` : `Forwarding to ${s(i.org)}`;
    case 'terminal_check': return ko ? `${term(s(i.target))}에서 점검: ${commandGist(s(i.command))}` : `Checking on ${term(s(i.target))}: ${commandGist(s(i.command))}`;
    case 'terminal_read': return ko ? `${term(s(i.terminal_id))} 읽기` : `Reading ${term(s(i.terminal_id))}`;
    case 'terminal_run': return ko ? `${term(s(i.target))}에서 실행: ${commandGist(s(i.command))}` : `Running on ${term(s(i.target))}: ${commandGist(s(i.command))}`;
    case 'terminal_type': return ko ? `${term(s(i.terminal_id))}에 입력: ${commandGist(s(i.command))}` : `Typing in ${term(s(i.terminal_id))}: ${commandGist(s(i.command))}`;
    case 'scan_git_cleanup': case 'git_cleanup': { const p = s(i.project); return p ? `${toolLabel(`mcp__hivelane__${name}`)[lang]}: ${p}` : null; }
    case 'list_teams': { const st = s(i.state); return st ? (ko ? `팀 목록 보기: ${st}` : `Listing teams: ${st}`) : null; }
    case 'ask_human': return ko ? `사람에게 질문: ${one(s(i.question), 50)}` : `Asking you: ${one(s(i.question), 50)}`;
    case 'request_approval': return ko ? `승인 요청: ${commandGist(s(i.command))}` : `Requesting approval: ${commandGist(s(i.command))}`;
    case 'request_tools': { const t = Array.isArray(i.tools) ? i.tools.join(', ') : ''; return ko ? `임시 권한 요청: ${t}` : `Requesting tools: ${t}`; }
    case 'set_stage': { const n = Number(i.stage); const ko4 = ['기획', '구현', '검사', '보고'], en4 = ['planning', 'building', 'checking', 'reporting']; return Number.isInteger(n) && n >= 0 && n < 4 ? (ko ? `단계: ${ko4[n]}` : `Stage: ${en4[n]}`) : null; }
    case 'check_item': return ko ? `할 일 ${Number(i.index) + 1}번 ${i.done === false ? '체크 해제' : '체크'}` : `Step ${Number(i.index) + 1} ${i.done === false ? 'unchecked' : 'checked'}`;
    case 'delegate': { const r = s(i.role) || s(i.role_key) || s(i.to); return r ? (ko ? `${r}에게 맡김` : `Delegating to ${r}`) : null; }
    case 'image_generate': return ko ? `이미지 만들기: ${one(s(i.prompt), 40)}` : `Generating an image: ${one(s(i.prompt), 40)}`;
    default: return null;
  }
}

/** 외부 연결 도구 입력에서 대상 하나(이름·제목·검색어·주소·id) */
function mcpTarget(i: In): string {
  const pref = ['name', 'title', 'query', 'q', 'search', 'url', 'path', 'channel', 'repo', 'repository', 'scenarioId', 'pageId', 'page_id', 'issue_number', 'id'];
  for (const k of pref) { const v = s(i[k]); if (v) return k === 'url' ? host(v) : one(v, 50); }
  for (const [k, v] of Object.entries(i)) if (/id$/i.test(k) && s(v)) return one(s(v), 40);
  return '';
}

/**
 * 도구 호출의 표시 제목(대상 포함). 알 수 없으면 null — 화면은 도구 이름(toolLabel)을 쓴다.
 */
export function stepTitle(tool: string, input: unknown, lang: Lang = 'ko', names: StepNames = {}): string | null {
  const i = (input && typeof input === 'object' ? input : {}) as In;
  const ko = lang === 'ko';
  switch (tool) {
    case 'Bash': { const d = s(i.description); return d ? one(d, 80) : s(i.command) ? commandGist(s(i.command)) : null; }
    case 'Read': return s(i.file_path) ? (ko ? `${shortPath(s(i.file_path))} 읽기` : `Reading ${shortPath(s(i.file_path))}`) : null;
    case 'Write': return s(i.file_path) ? (ko ? `${shortPath(s(i.file_path))} 쓰기` : `Writing ${shortPath(s(i.file_path))}`) : null;
    case 'Edit': case 'MultiEdit': case 'NotebookEdit': { const p = s(i.file_path) || s(i.notebook_path); return p ? (ko ? `${shortPath(p)} 고치기` : `Editing ${shortPath(p)}`) : null; }
    case 'Glob': { const p = s(i.pattern); const at = s(i.path); return p ? (ko ? `파일 찾기: ${p}${at ? ` (${shortPath(at)})` : ''}` : `Finding files: ${p}${at ? ` (${shortPath(at)})` : ''}`) : null; }
    case 'Grep': { const p = one(s(i.pattern), 50); const at = s(i.path) || s(i.glob); return p ? (ko ? `검색: ${p}${at ? ` (${shortPath(at)})` : ''}` : `Searching: ${p}${at ? ` (${shortPath(at)})` : ''}`) : null; }
    case 'WebSearch': return s(i.query) ? (ko ? `웹 검색: ${one(s(i.query), 60)}` : `Web search: ${one(s(i.query), 60)}`) : null;
    case 'WebFetch': return s(i.url) ? (ko ? `웹 읽기: ${host(s(i.url))}` : `Reading ${host(s(i.url))}`) : null;
    case 'Agent': case 'Task': { const d = s(i.description); return d ? one(d, 70) : null; }
    case 'Skill': return s(i.skill) ? (ko ? `스킬: ${s(i.skill)}` : `Skill: ${s(i.skill)}`) : null;
    default: break;
  }
  const m = tool.match(/^mcp__(.+?)__(.+)$/);
  if (!m) return null;
  if (m[1] === 'hivelane') return hivelaneTitle(m[2]!, i, lang, names);
  const target = mcpTarget(i);
  return target ? `${toolLabel(tool)[lang]} · ${target}` : null;
}

/** 펼쳐 볼 원문(짧게·비밀값 가림) — Bash·터미널 명령만 */
export function stepDetail(tool: string, input: unknown): string | null {
  const i = (input && typeof input === 'object' ? input : {}) as In;
  const cmd = tool === 'Bash' ? s(i.command) : /__terminal_(check|type|run)$/.test(tool) ? s(i.command) : '';
  if (!cmd) return null;
  const c = redactSecrets(cmd);
  return c.length > 400 ? `${c.slice(0, 399)}…` : c;
}
