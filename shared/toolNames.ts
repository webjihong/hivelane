/**
 * 도구 원래 이름(Bash · mcp__hivelane__archive_team · mcp__make__scenarios_list …) → 사람 말(한·영) + 아이콘.
 * 화면(「생각 중」 카드·행동 타임라인)과 서버(지금 단계 글)가 같이 쓴다.
 */
export interface ToolLabel { icon: string; ko: string; en: string }

const L = (icon: string, ko: string, en: string): ToolLabel => ({ icon, ko, en });

/** 내장 도구 */
const BUILTIN: Record<string, ToolLabel> = {
  Bash: L('⌨️', '명령 실행', 'Running a command'),
  Read: L('📄', '파일 읽기', 'Reading a file'),
  Write: L('✏️', '파일 쓰기', 'Writing a file'),
  Edit: L('✏️', '파일 고치기', 'Editing a file'),
  MultiEdit: L('✏️', '파일 고치기', 'Editing a file'),
  NotebookEdit: L('✏️', '노트북 고치기', 'Editing a notebook'),
  Glob: L('🔎', '파일 찾기', 'Finding files'),
  Grep: L('🔎', '코드 검색', 'Searching code'),
  Agent: L('👥', '팀원에게 맡김', 'Delegating to a member'),
  Task: L('👥', '팀원에게 맡김', 'Delegating to a member'),
  TodoWrite: L('📝', '할 일 정리', 'Updating the to-do list'),
  WebFetch: L('🌐', '웹 페이지 읽기', 'Reading a web page'),
  WebSearch: L('🌐', '웹 검색', 'Searching the web'),
  ToolSearch: L('🧰', '도구 찾기', 'Looking up tools'),
  Skill: L('📘', '스킬 불러오기', 'Loading a skill'),
};

/** Hivelane 도구(총괄·팀) */
const HIVELANE: Record<string, ToolLabel> = {
  // 총괄
  list_projects: L('📁', '프로젝트 목록 보기', 'Listing projects'),
  list_templates: L('🧩', '팀 템플릿 보기', 'Listing team templates'),
  list_roles: L('🧩', '역할 목록 보기', 'Listing roles'),
  list_teams: L('👥', '팀 목록 보기', 'Listing teams'),
  get_task_status: L('📋', '팀 진행 확인', 'Checking team progress'),
  find_changes: L('🔎', '바뀐 파일 찾기', 'Finding changed files'),
  get_timeline: L('🕒', '작업 기록 보기', 'Reading the timeline'),
  search_records: L('🔎', '기록 검색', 'Searching records'),
  forward_to_org: L('📨', '다른 조직에 전달', 'Forwarding to another organization'),
  propose_team: L('🧩', '팀 구성 제안', 'Proposing a team'),
  system_status: L('🖥️', '맥 상태 확인', 'Checking the Mac'),
  learn: L('🧠', '배운 것 저장', 'Saving what it learned'),
  recall: L('🧠', '배운 것 꺼내기', 'Recalling a skill'),
  forget: L('🧠', '배운 것 지우기', 'Forgetting a note'),
  create_standing_team: L('👥', '직속 팀 만들기', 'Creating a standing team'),
  update_standing_team: L('👥', '직속 팀 고치기', 'Updating a standing team'),
  end_standing_team: L('👥', '직속 팀 끝내기', 'Ending a standing team'),
  read_team_patch: L('📄', '팀 변경 내용 읽기', 'Reading a team’s changes'),
  scan_git_cleanup: L('🧹', 'git 정리 거리 찾기', 'Scanning for git cleanup'),
  git_cleanup: L('🧹', 'git 정리', 'Cleaning up git'),
  finish_team: L('✅', '업무팀 작업종료', 'Ending a task team'),
  send_to_team: L('📨', '팀에 전달', 'Sending to a team'),
  reopen_team: L('↩️', '끝난 팀 다시 살리기', 'Reopening a finished team'),
  expand_team: L('➕', '팀 넓히기', 'Expanding a team'),
  request_expand: L('➕', '팀 확장 요청', 'Requesting a bigger team'),
  approve_permission: L('🛂', '권한 허용', 'Allowing a permission'),
  deny_permission: L('🛂', '권한 거절', 'Refusing a permission'),
  set_priority: L('⚖️', '우선순위 바꾸기', 'Changing priority'),
  archive_team: L('🗄️', '팀 정리', 'Archiving a team'),
  pause_team: L('⏸️', '팀 멈추기', 'Pausing a team'),
  resume_team: L('▶️', '팀 재개', 'Resuming a team'),
  pin_team: L('📌', '「멈추지 않음」 설정', 'Pinning a team'),
  terminal_list: L('🖥️', '터미널 목록 보기', 'Listing terminals'),
  terminal_read: L('🖥️', '터미널 읽기', 'Reading a terminal'),
  terminal_check: L('🖥️', '서버 점검', 'Checking a server'),
  terminal_type: L('⌨️', '터미널 입력', 'Typing in a terminal'),
  terminal_run: L('▶️', '터미널에서 실행(허락 받음)', 'Running in a terminal (with permission)'),
  report_progress: L('📍', '진행 알림', 'Reporting progress'),
  // 팀
  set_plan: L('🗂️', '계획 세우기', 'Making a plan'),
  check_item: L('✅', '할 일 체크', 'Checking off a step'),
  set_stage: L('🚩', '단계 바꾸기', 'Changing stage'),
  ask_human: L('🙋', '사람에게 질문', 'Asking you'),
  request_approval: L('🛂', '명령 승인 요청', 'Requesting approval'),
  request_tools: L('🛂', '임시 권한 요청', 'Requesting tools'),
  report: L('📮', '보고', 'Reporting'),
  delegate: L('👥', '팀원에게 맡김', 'Delegating to a member'),
  read_team_records: L('📚', '다른 팀 기록 읽기', 'Reading another team’s records'),
  image_generate: L('🎨', '이미지 만들기', 'Generating an image'),
};

/** 외부 연결 서비스 이름 */
const SERVICE: Record<string, string> = {
  github: 'GitHub', notion: 'Notion', slack: 'Slack', make: 'Make', browser: '브라우저', 'claude-artifacts': 'claude.ai 아티팩트',
};
const SERVICE_EN: Record<string, string> = { browser: 'Browser', 'claude-artifacts': 'claude.ai artifacts' };

/** 도구 동사(끝 단어 기준) → 사람 말 */
const VERB: [RegExp, string, string][] = [
  [/^(list|browse)$/, '조회', 'list'],
  [/^(search|find|query|lookup)$/, '검색', 'search'],
  [/^(get|read|fetch|view|describe|show|retrieve|guide|whoami|snapshot|screenshot|download)$/, '읽기', 'read'],
  [/^(publish|deploy)$/, '게시', 'publish'],
  [/^(create|add|new|upload|generate)$/, '만들기', 'create'],
  [/^(update|edit|set|patch|replace|copy|move|rename|write)$/, '고치기', 'update'],
  [/^(delete|remove|archive|purge|drop)$/, '지우기', 'delete'],
  [/^(run|execute|trigger|replay|evaluate|activate|deactivate)$/, '실행', 'run'],
  [/^(send|post|reply|comment|share)$/, '보내기', 'send'],
  [/^(navigate|open|goto)$/, '페이지 열기', 'open page'],
  [/^(click|press|hover|drag|drop|select)$/, '누르기', 'click'],
  [/^(type|fill)$/, '입력', 'type'],
];

/** 흔한 대상 단어 → 한국어(없으면 그대로) */
const TARGET_KO: Record<string, string> = {
  scenario: '시나리오', scenarios: '시나리오', execution: '실행 기록', executions: '실행 기록', connection: '연결', connections: '연결',
  page: '페이지', pages: '페이지', issue: '이슈', issues: '이슈', pull: 'PR', request: '', requests: '', file: '파일', files: '파일',
  artifact: '아티팩트', artifacts: '아티팩트', version: '버전', message: '메시지', messages: '메시지', channel: '채널', channels: '채널',
  hook: '웹훅', hooks: '웹훅', data: '데이터', store: '저장소', stores: '저장소', records: '기록', record: '기록', comment: '댓글', comments: '댓글',
  database: '데이터베이스', databases: '데이터베이스', user: '사용자', users: '사용자', repository: '저장소', repositories: '저장소', branch: '브랜치',
  commit: '커밋', commits: '커밋', tab: '탭', tabs: '탭', screenshot: '화면', type: '종류', types: '종류', team: '팀', teams: '팀',
};
const koTarget = (t: string) => t.split(' ').map((w) => TARGET_KO[w] ?? w).filter(Boolean).join(' ');

/** 접두사 없는 도구 이름(scenarios_list) → 대상(scenarios) · 동사 */
function splitTool(name: string, service = ''): { target: string; verbKo: string | null; verbEn: string | null } {
  const svc = service.toLowerCase().split(/[_-]/);
  const parts = name.toLowerCase().split(/[_-]/).filter((p) => p && !svc.includes(p) && !svc.includes(`${p}s`));
  for (const [i, p] of parts.entries()) {
    const hit = VERB.find(([re]) => re.test(p));
    if (hit) { const rest = [...parts.slice(0, i), ...parts.slice(i + 1)].join(' '); return { target: rest, verbKo: hit[1], verbEn: hit[2] }; }
  }
  return { target: parts.join(' '), verbKo: null, verbEn: null };
}

/** 도구 하나의 사람 말 이름 */
export function toolLabel(tool: string): ToolLabel {
  if (BUILTIN[tool]) return BUILTIN[tool]!;
  const m = tool.match(/^mcp__(.+?)__(.+)$/);
  if (!m) return L('🔧', tool, tool);
  const [, server, name] = m as unknown as [string, string, string];
  if (server === 'hivelane') return HIVELANE[name] ?? L('🔧', name.replace(/_/g, ' '), name.replace(/_/g, ' '));
  // claude.ai 연결(cai_notion) · 직접 추가(x_…) · 카탈로그 서비스
  const svcKey = server.replace(/^cai_/, '');
  const titled = svcKey.split(/[_-]/).map((w) => (w ? w[0]!.toUpperCase() + w.slice(1) : w)).join(' ');
  const svcKo = SERVICE[svcKey] ?? (server.startsWith('x_') ? '연결' : titled);
  const svcEn = SERVICE_EN[svcKey] ?? SERVICE[svcKey] ?? (server.startsWith('x_') ? 'Connection' : titled);
  const { target, verbKo, verbEn } = splitTool(name, svcKey);
  const tk = koTarget(target);
  const ko = verbKo ? `${tk ? `${tk} ` : ''}${verbKo}` : koTarget(name.replace(/[_-]/g, ' '));
  const en = verbEn ? `${verbEn}${target ? ` ${target}` : ''}` : name.replace(/[_-]/g, ' ');
  return L(server === 'browser' ? '🌐' : '🔌', `${svcKo} · ${ko}`, `${svcEn} · ${en}`);
}

/** 언어에 맞는 이름 */
export const toolText = (tool: string, lang: 'ko' | 'en'): string => toolLabel(tool)[lang];
