/** 서버와 화면이 함께 쓰는 타입. */

import type { OpHoursView } from './opHours.ts';
import type { RestartBrief } from './restart.ts';
import type { SplitCfg, SplitView } from './split.ts';
export type Priority = 'urgent' | 'normal' | 'low';
/** 언어: 화면은 기기마다(web/src/i18n.ts), AI 답변·알림·서버 글은 settings.lang */
export type Lang = 'ko' | 'en';
export type Model = 'opus' | 'sonnet' | 'haiku';
export type RunMode = 'session' | 'subagent';
export type ToolPreset = 'pm' | 'write' | 'verify' | 'read';
export type Zone = 'green' | 'yellow' | 'red';

/** 팀 상태. standing 팀은 idle(대기)·running·down·reviving 을 쓴다. */
export type TeamState = 'queued' | 'running' | 'paused' | 'waiting_human' | 'done' | 'failed' | 'idle' | 'down' | 'reviving' | 'archived';
export type AgentState = 'idle' | 'busy' | 'stop';
export type Stage = 0 | 1 | 2 | 3 | 4; // 기획 구현 검사 보고 (4 = 끝)
export const STAGES = ['기획', '구현', '검사', '보고'] as const;

export interface TemplateRole {
  key: string;          // 팀 안에서 유일: pm, dev, dev2, qa ...
  name: string;         // 화면 이름: PM, 개발, QA ...
  model: Model;
  mode: RunMode;        // pm 은 항상 session
  tools: ToolPreset;
  prompt?: string;      // 비우면 역할 기본 프롬프트
  /** 이 역할이 쓸 AI 계정 id. 비우면 설정의 기본 계정. Agent 도구로 부르는 팀원(subagent)은 PM 과 같은 계정을 쓴다 */
  account?: string | null;
  /** 외부 연결(서비스별) 권한: none 없음 · read 읽기만 · write 쓰기 허용(쓰기는 승인 규칙을 거침). 비우면 기본(PM: 1인 팀이면 write, 아니면 read · 다른 역할 none) */
  connections?: Record<string, McpAccess>;
  /** 역할 조립: 역할 목록의 어느 역할에서 왔나(키) — 권한 상한 판정 */
  role?: string;
  /** 1인 팀(PM 없이 한 명)의 권한 상한 — 역할 목록의 권한 수준(조사 1명이면 read). 비우면 1인 팀은 모두 */
  cap?: ToolPreset;
  /** 이 일에 맞춘 덧붙임(총괄이 쓴 메모 · 프롬프트 끝에 붙고 권한은 바꾸지 못한다) */
  note?: string;
}

/** 역할 목록(팀을 조립하는 재료) — 역할마다 권한 수준·모델·실행 방식·기본 프롬프트가 정해져 있다 */
export interface RoleDef {
  key: string;
  name: string;
  description: string;
  tools: ToolPreset;
  model: Model;
  mode: RunMode;
  /** 비우면 권한 수준별 기본 프롬프트 */
  prompt: string;
  /** 검증 역할(QA·검토): 위험 영역 일에는 하나 이상 필수 */
  verify: boolean;
  builtin: boolean;
}

/** 총괄이 고른 팀 구성의 한 줄 */
export interface MemberPick { role: string; count?: number; note?: string }

/* ---------- 외부 연결(MCP) ---------- */
export type McpAccess = 'none' | 'read' | 'write';
export type McpCategory = 'comm' | 'issues' | 'dev' | 'ops' | 'design' | 'db' | 'pay' | 'workflow' | 'devtools' | 'browser' | 'custom';
export type McpToolClass = 'read' | 'write' | 'danger';
export interface McpCatalogView { service: string; name: string; category: McpCategory; transport: 'http' | 'stdio'; url: string | null; auth: 'token' | 'oauth' | 'oauth-app' | 'none'; tokenOk: boolean; tokenHint: string | null; docs: string; phase: number }
/** 연결(서비스 + 계정). 비밀값은 키체인에만 — 화면엔 「있음」만 */
export interface McpConnectionView {
  id: string; service: string; label: string; transport: 'http' | 'stdio'; url: string | null; command: string | null; args: string[];
  auth: 'token' | 'oauth' | 'oauth-app' | 'none'; account_name: string | null; secret_set: boolean;
  /** new 처음 · ok 연결됨 · expired 만료 · error 실패 · needs-login 로그인 필요 */
  status: 'new' | 'ok' | 'expired' | 'error' | 'needs-login'; status_note: string | null;
  tools: { name: string; cls: McpToolClass }[]; checked_at: string | null; created_at: string;
  /** 사용자가 등록한 앱(Slack 등)의 Client ID — 공개값 */
  client_id?: string | null;
  /** 이 연결을 켠 조직 */
  orgs: { org_id: string; enabled: boolean; po_enabled: boolean }[];
}
/** 조직 브라우저(1-c): dedicated 전용 브라우저(조직별 프로필) · chrome 지금 쓰는 Chrome(확장) */
export interface BrowserConfig { enabled: boolean; mode: 'dedicated' | 'chrome'; headless: boolean; chromeProfile: string | null; allowed: string[]; blocked: string[]; po: boolean;
  /** 아무도 안 쓰면 이 분 뒤 창을 닫는다(0 = 닫지 않음) */ idleMin: number;
  /** 사람의 로그인·답을 기다리는 동안은 이 분까지 창을 남긴다(0 = 끝까지) */ loginHoldMin: number }
/** first_ok 처음 1회 허락(팀) · auto 이 도구 항상 허락 · conn 이 연결 전체 항상 허락(위험 제외, 키는 <연결>:*) · deny 이 도구 항상 거절 */
export interface McpGrantView { org_id: string; grant_key: string; level: 'first_ok' | 'auto' | 'conn' | 'deny' | /** 브라우저 「이 사이트 모두 허락」(site:<호스트>) */ 'site' | /** 돈 관련까지 */ 'site_money'; granted_at: string; granted_by: string }
/** 기다리는 승인(팀 카드·총괄 대화 카드) */
export interface McpApprovalView { id: string; org_id: string; team_id: string | null; who: 'po' | 'team'; service: string; label: string; tool: string; cls: McpToolClass; preview: string; created_at: string; /** 카드 선택지 */ options?: ('once' | 'session' | 'tool' | 'conn' | 'site' | 'deny' | 'deny_tool')[]; /** 「이 사이트 모두 허락」이 등록할 사이트 */ site?: string }

export interface TeamTemplate {
  id: string;
  name: string;
  description: string;
  roles: TemplateRole[];
  builtin: boolean;
}

export interface Project {
  /** 조직(워크스페이스) id · 기억은 null 이면 공통 메모 */
  org_id?: string | null;
  id: string;
  name: string;
  path: string;
  base_ref: string;
  deps_strategy: 'symlink' | 'install' | 'none';
  heavy_patterns: string[];
  blocked_patterns: string[];
  memory_paths: string[];
  default_template_id: string | null;
  /** none: 커밋·푸시·PR 막음 · push: 커밋·푸시·PR 만들기 허용(보호 브랜치 푸시·강제 푸시·PR 병합은 막음) */
  git_mode: 'none' | 'push';
  /** git_mode=push 일 때 팀이 직접 푸시하면 안 되는 브랜치 */
  protected_branches: string[];
}

export interface EngineSettings {
  cap: number;
  slotsGreen: number;
  slotsYellow: number;
  cpuY: number;
  cpuR: number;
  memY: number;
  memR: number;
  memHard: number;
  sustainSec: number;
  resumeSec: number;
  hardPauseSec: number;
  pauseEverySec: number;
  stallMin: number;
  beatSec: number;
}

export interface Settings {
  engine: EngineSettings;
  autoApprove: boolean;
  /** null = 무제한 */
  defaultBudgetUsd: number | null;
  /** 비용($) 표시(구독 로그인이면 API 환산 금액이 의미 없어 끔) · null = 아직 안 정함(첫 실행 때 계정을 보고 정함) */
  showCost?: boolean | null;
  poModel: Model;
  contextLimitTokens: number;
  ownerLogin: string | null;
  slackWebhook: string | null;
  /** 읽지 않은 답변이 있으면 이 간격(분)마다 다시 알림. 0 = 끔 */
  remindUnreadMin: number;
  /** 총괄이 맡긴 일의 완료·답을 팀 알림으로도 받기(기본 끔 — 총괄 알림만) */
  leadWorkTeamNotify: boolean;
  /** 총괄이 맡긴 일의 결과를 총괄이 이 시간(분) 안에 전하지 않으면 팀 알림을 대신 보낸다 */
  leadNotifyFallbackMin: number;
  /** PC 를 쓰는 중에는 휴대폰 알림을 미룬다(끄면 늘 둘 다) */
  phoneHold: boolean;
  /** 이 시간(분) 동안 맥 입력이 없으면 자리를 비운 것으로 본다 */
  phoneAwayMin: number;
  /** 맥에서 확인하지 않으면 이 시간(분) 뒤 휴대폰으로 */
  phoneWaitMin: number;
  embedding: { provider: 'off' | 'ollama' | 'voyage'; model: string; url: string };
  /** 끝난 업무 팀의 worktree 를 이 일수가 지나면 변경을 패치로 남기고 자동 정리. 0 = 끔 */
  autoCleanDays: number;
  /** 기본 AI 계정 id(역할에 계정을 안 고르면 이것) */
  defaultAccount: string;
  /** 총괄이 쓸 계정 id. null = 기본 계정 */
  poAccount: string | null;
  /** 계정 사용량이 기준을 넘으면 다음 계정으로: off 끔 · ask 알리고 한 번 눌러 전환 · auto 자동 */
  accountSwitch: { mode: 'off' | 'ask' | 'auto'; thresholdPct: number; order: string[] };
  /** AI 답변·알림·서버가 만드는 글의 언어. 처음엔 맥 언어(한국어가 아니면 영어) */
  lang?: Lang;
  /** 팀원 수 상한(PM 포함) — 역할 조립 안전 규칙 */
  maxTeamMembers?: number;
}

export const DEFAULT_SETTINGS: Settings = {
  engine: {
    cap: 3, slotsGreen: 2, slotsYellow: 1,
    cpuY: 70, cpuR: 85, memY: 75, memR: 85, memHard: 95,
    sustainSec: 30, resumeSec: 120, hardPauseSec: 120, pauseEverySec: 60,
    stallMin: 20, beatSec: 60,
  },
  autoApprove: false,
  defaultBudgetUsd: null,
  showCost: null,
  remindUnreadMin: 30,
  leadWorkTeamNotify: false,
  leadNotifyFallbackMin: 5,
  phoneHold: true,
  phoneAwayMin: 2,
  phoneWaitMin: 3,
  poModel: 'opus',
  defaultAccount: 'default',
  poAccount: null,
  accountSwitch: { mode: 'off', thresholdPct: 90, order: [] },
  contextLimitTokens: 150_000,
  ownerLogin: null,
  slackWebhook: null,
  embedding: { provider: 'off', model: 'bge-m3', url: 'http://127.0.0.1:11434' },
  autoCleanDays: 7,
  maxTeamMembers: 5,
};

export interface AgentView {
  id: string;
  team_id: string | null;
  role_key: string;
  role_name: string;
  model: Model;
  run_mode: RunMode;
  state: AgentState;
  current_step: string;
  cost_usd: number;
  tokens_in: number;
  tokens_out: number;
  session_id: string | null;
}

/** 지금 일(지시 하나)의 진행률 — shared/progress.ts 로 계산. 화면은 at 이후 흐른 시간만큼 이어서 보간한다 */
export interface TeamProgressView {
  title: string;
  started_at: string;
  done_at: string | null;
  status: string | null;
  phase: import('./progress.ts').ProgPhase;
  steps: import('./progress.ts').ProgStep[];
  /** 서버가 계산한 시각(ms)의 일한 시간(ms) */
  active_ms: number;
  at: number;
  shown: number;
  reported: number | null;
  note: string | null;
  pct: number;
  current: number | null;
  remaining_min: number | null;
  est_total_min: number | null;
  /** 과거 실측(분당 비용)으로 낸 예상 비용 */
  est_cost: number | null;
  /** 사람 기다림 등 일하지 않은 분 */
  wait_min: number;
  /** AI 예상 10분 이상 또는 실제 10분 넘게 일함 */
  worthy: boolean;
  /** 예상이 빠진 단계를 과거 실측(없으면 5분)으로 채운 임시 예상 */
  provisional?: boolean;
}

/** 선행 조건: done 완료 보고 · pr_merged PR 병합 */
export type WaitCond = 'done' | 'pr_merged';
/** 다른 팀 기다림(사람 기다림과 다름) · blocked = 선행 팀 실패·보관·PR 닫힘(총괄이 정함) */
export interface TeamWaitView { id: string; team_id: string | null; name: string; cond: WaitCond; pr: number | null; blocked: boolean; why: string }
/** 제안 카드의 선행 조건(승인되면 이것이 풀린 뒤 시작) */
export interface ProposalWait { team_id?: string | null; proposal_id?: string | null; cond: WaitCond; pr?: number | null; note?: string; name: string }

export interface TeamView {
  /** 다른 팀 기다림(새 서버 · API 17+) */
  waiting_on?: TeamWaitView[];
  /** 조직(워크스페이스) id · 기억은 null 이면 공통 메모 */
  org_id?: string | null;
  id: string;
  /** 사용자가 미리 말한 「완료 보고 시 자동 종료」 조건(원문 인용) — 없으면 null/없음 */
  finishCondition?: { text: string; quote: string; at: string } | null;
  task_id: string | null;
  project_id: string | null;
  project_name: string | null;
  name: string;
  title: string;
  managed_by: 'po' | 'user';
  lifetime: 'task' | 'standing';
  state: TeamState;
  stage: number;
  priority: Priority;
  pinned: boolean;
  paused_reason: string | null;
  /** engine-soft | engine-hard | user | hours | deps(다른 팀 기다림) | null */
  pause_kind: string | null;
  /** 사람이 재개해서 자동 멈춤에서 보호되는 시각(이때까지) */
  resume_grace_until?: string | null;
  /** 내가 아직 안 본 PM 답변·보고·질문 수 */
  unread: number;
  /** 총괄이 맡긴 일이라 팀 쪽 화면 표시(안 읽음·종료 확인·실패)를 줄임 — 총괄이 전한다 */
  lead_quiet?: boolean;
  /** isolated: 저장소 규칙만 · mine: 내 Claude Code 설정·플러그인·MCP·메모리 쓰기 + 운영 명령은 승인 후 실행 */
  env_mode: 'isolated' | 'mine';
  /** 마지막 PM 답·보고·질문(채널 목록·새 소식 미리보기) */
  last_msg: { body: string; kind: string; to: string | null; at: string } | null;
  /** 지금(또는 마지막) 일의 진행률 */
  progress?: TeamProgressView | null;
  question: { text: string; options: string[]; asked_at: string; /** 사람이 맥의 브라우저 창에서 할 일 */ browser?: { id: string; url: string; auto: boolean } } | null;
  cost_usd: number;
  budget_usd: number | null;
  branch: string | null;
  worktree_path: string | null;
  error: string | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
  last_activity_at: string | null;
  last_heartbeat_at: string | null;
  revived_count: number;
  standing_brief: string;
  check_command: string | null;
  check_interval_sec: number | null;
  last_check_at: string | null;
  last_check_ok: boolean | null;
  readable_team_ids: string[];
  /** 팀을 만든 템플릿(직속 팀은 kv standing_tpl:팀id · 업무 팀은 업무의 템플릿 · 모르면 null) */
  template_id: string | null;
  agents: AgentView[];
  /** 지금 구성(프롬프트 뺌 · 끝난 업무 팀은 없음) · 예약된 구성 변경(직속 팀은 다음 대기 때, 업무 팀은 지금 턴이 끝나면) */
  members?: TemplateRole[];
  members_pending?: { picks: MemberPick[]; by: string; at: string } | null;
  busy_note: string | null;
  /** PM 의 지금 상태(새 서버 · API 14+) */
  busy_phase?: AgentPhase | null;
  /** 팀 세션이 뒤에서 돌리는 작업(없으면 옛 서버) */
  background?: BgTaskView[];
  /** 팀 구성 이유(총괄이 역할을 조립할 때 쓴 것) */
  compose_reason?: string | null;
  /** 나눔 판단(조직 나누기 정책을 켰을 때만) */
  split?: SplitView | null;
  /** 작업 종류 */
  work_type?: import('./roles.ts').WorkType | null;
  /** 작업 중 변경: worktree 의 커밋 안 한 변경 수(git status · 1분마다) — 「바뀐 파일」이 0이어도 일하는 중임을 보인다 */
  wip?: { n: number; at: string } | null;
  /** 조직 운영 시간을 켰을 때만: 지금 시간 밖이라 깨우지 않음 · 예외 팀 · 지금만 켬 · 받아 둔 지시 수 */
  hours?: { closed: boolean; exempt: boolean; now: boolean; deferred: number } | null;
}

/** 「시간을 어디에 썼나」(분) — 팀원별 합이라 여러 명이 함께 일하면 total 보다 클 수 있다 */
export interface TimeSpent {
  total_min: number;
  /** 일 시작 → 처음 파일 수정 */
  first_edit_min: number | null;
  /** PM → 팀원 넘김 횟수·걸린 시간·첫 움직임까지 지연 합 */
  handoffs: number;
  handoff_min: number;
  handoff_lag_min: number;
  handoff_list: { to: string; min: number; lag_sec: number | null }[];
  /** 무거운 명령 줄 대기 */
  queue_min: number;
  /** 도구 실행(넘김·줄 대기 빼고) */
  tool_min: number;
  /** 모델 응답 대기(앞 도구 끝 → 다음 도구 시작) */
  model_min: number;
  agents: number;
}

export interface ProposalView {
  /** 조직(워크스페이스) id · 기억은 null 이면 공통 메모 */
  org_id?: string | null;
  id: string;
  project_id: string | null;
  project_name: string | null;
  title: string;
  instruction: string;
  brief: string;
  template_id: string | null;
  template_name: string | null;
  roles: TemplateRole[];
  priority: Priority;
  budget_usd: number | null;
  note: string;
  status: 'pending' | 'approved' | 'rejected';
  task_id: string | null;
  /** 역할 조립: 크기 힌트·구성 이유·지시에서 찾은 위험 영역(있으면 검증 역할 필수) */
  size?: 'small' | 'normal' | 'large' | null;
  reason?: string | null;
  risk?: string[];
  /** 선행 조건(다른 팀이 끝난 뒤 시작) */
  after?: ProposalWait[] | null;
  /** 나눔 판단(조직 나누기 정책을 켰을 때만) */
  split?: SplitView | null;
  /** 작업 종류(모두 1인으로 시작 · major·new 는 끝에 독립 검토 1회) */
  work_type?: import('./roles.ts').WorkType | null;
  /** 도중 확장 카드: 이 팀에 역할을 더한다(새 팀을 만들지 않음) */
  expand_team_id?: string | null;
}

export interface ChatView {
  /** 조직(워크스페이스) id · 기억은 null 이면 공통 메모 */
  org_id?: string | null;
  id: number;
  role: 'user' | 'po' | 'event';
  body: string;
  proposal_id: string | null;
  links: { label: string; href: string }[];
  tone: string | null;
  team_id: string | null;
  created_at: string;
  /** 총괄 답: 그 답을 만들며 한 행동 요약 */
  activity?: TurnActivity | null;
}

export interface ResourceView {
  cpu: number;
  mem: number;
  zone: Zone;
  heavyRunning: number;
  heavyWaiting: number;
  takenAt: string;
}

/** 저장 공간 */
export interface StorageView {
  takenAt: string; home: string;
  db: { file: number; wal: number; shm: number; free: number };
  groups: { label: string; note: string; bytes: number }[];
  counts: { teams: number; messages: number; events: number; chat: number; docs: number; patches: number };
  dirs: { key: string; label: string; path: string; bytes: number | null; note: string }[];
}

/** 검색 색인 상태 */
export interface SearchStatusView {
  vecReady: boolean; enabled: boolean; provider: string; model: string; dim: number | null;
  /** 전문 검색에 들어간 기록 수 · 그중 벡터로도 들어간 수 */
  docs: number; vectors: number;
  /** 벡터로 만드는 기록 수(바뀐 파일 줄은 빼고) — vectors 는 이 가운데 들어간 수. 28 까지의 서버에는 없다 */
  targets?: number;
  /** 지금 벡터를 만든 방식·모델(다르면 다시 색인 필요) */
  indexedWith: { provider: string | null; model: string } | null; modelMismatch: boolean;
  lastFullAt: string | null; lastFullCount: number | null; lastAddAt: string | null;
  lastError: string | null; lastErrorAt: string | null;
  job: { running: boolean; done: number; total: number; error: string | null; startedAt: string } | null;
}

/** 벡터 검색용 Ollama 상태(설치·실행·모델·진행 중 작업) */
export interface OllamaView {
  brew: boolean; installed: boolean; running: boolean; version: string | null;
  /** Hivelane 이 띄운 ollama serve 인가(아니면 앱·brew services 등 다른 데서 돌고 있음) */
  managed: boolean; local: boolean;
  model: string; hasModel: boolean; models: string[];
  job: { kind: 'install' | 'pull'; model?: string; pct: number | null; line: string; error: string | null; done: boolean } | null;
}

/** 정리 기록 한 줄 */
export interface CleanupLogView { id: number; at: string; project_id: string | null; project_name: string | null; team_id: string | null; team_name: string | null; kind: 'worktree' | 'branch'; target: string; branch: string | null; by: string; discarded: boolean; patch: boolean; patch_files: number; note: string | null }
/** 끝난 팀 목록(전체 보기) 한 줄 */
export interface FinishedTeamView { id: string; name: string; title: string; project_id: string | null; project_name: string | null; state: TeamState; finished_at: string | null; created_at: string; cost_usd: number; branch: string | null; worktree: boolean; patch: boolean; summary: string | null }

/** worktree·로컬 브랜치 정리(사이드바 버튼) */
export type CleanVerdict = 'remove' | 'ask' | 'keep';
export interface CleanItem { id: string; kind: 'worktree' | 'branch'; label: string; sub: string | null; verdict: CleanVerdict; why: string; dirty?: string[] }
export interface CleanScanView { project_id: string; project_name: string; base: string; items: CleanItem[] }
export interface GitCleanSummary { remove: number; ask: number; takenAt: string | null; running: boolean }

/** Claude 플랜 사용량: 한도 창별 사용 %(0~100) */
export interface UsageWindow { key: string; label: string; pct: number; resets_at: string | null }
export interface UsageView { available: boolean; plan: string | null; windows: UsageWindow[]; takenAt: string | null; error: string | null; login?: LoginInfo | null }
/** AI 계정. claude 는 계정마다 로그인 폴더(CLAUDE_CONFIG_DIR)를 따로 둔다. id 'default' = 이 맥의 기본 로그인(~/.claude) */
export type Provider = 'claude' | 'codex';
export interface AiAccount { id: string; provider: Provider; name: string; configDir: string | null; created_at: string }
/** claude.ai 계정 연결 하나(그 AI 계정의 claude.ai 로그인에 딸림) · key 는 조직 설정·세션 서버 이름에 쓰는 이름 */
export interface ClaudeAiConnector { key: string; name: string; url: string; id: string | null; status: 'ok' | 'needs-auth' | 'error' | 'builtin'; tools: number | null; builtin?: boolean }
/** 계정 하나의 claude.ai 연결 목록(마지막으로 읽은 것) */
export interface ClaudeAiListView { account_id: string; at: string | null; error: string | null; items: ClaudeAiConnector[] }
/** 설정 › 연결 「claude.ai 계정 연결」 */
export interface ClaudeAiState {
  accounts: (ClaudeAiListView & { name: string; loggedIn: boolean | null })[];
  /** 조직 → 연결 키 → 켬·총괄도 */
  orgs: Record<string, Record<string, { enabled: boolean; po: boolean }>>;
  /** 조직 → 총괄 계정 id · 그 조직 팀들이 쓰는 계정 id(중복 없음) */
  orgAccounts: Record<string, { lead: string; teams: string[] }>;
  /** 아티팩트 연결에 쓸 맥의 claude 실행 파일이 있는지 */
  localCli: boolean;
}
/** 상단 토큰 게이지: 계정별 사용량 + 조직 총괄(lead)·팀(team)이 지금 쓰는 계정 id(자동 전환 반영) */
export interface AcctUsageSnap {
  accounts: { id: string; name: string; provider: Provider; plan: string | null; windows: UsageWindow[]; takenAt: string | null; available: boolean; /** 조회 실패 이유(있으면) */ error?: string | null; /** 로그인 상태(모르면 null) */ loggedIn?: boolean | null; /** 로그인 방식(claude.ai · API 키 등) */ method?: string | null; /** 로그인 만료 시각 */ expiresAt?: string | null; /** 화면에서 로그인하는 중 */ loginWaiting?: boolean; /** 로그인이 풀려 새 턴을 멈춘 시각(다시 로그인하면 이어서 함) */ blockedAt?: string | null }[];
  lead: Record<string, string>;
  team: Record<string, string>;
}
export interface AiAccountView extends AiAccount { usage: UsageView | null; loginFlow: AuthLoginView; isDefault: boolean; usedBy: string[]; /** 가장 많이 쓴 한도 창의 % (없으면 null) */ peakPct: number | null; /** Hivelane 화면에서 마지막으로 로그인한 기록 */ lastLogin: AcctLoginRecord | null; /** 로그인이 풀려 새 턴을 멈춘 시각 */ blockedAt?: string | null }
/** 사용량 기준 전환 상태: 지금 다른 계정으로 돌려 쓰는 중인 것 · 전환을 권하는 것 */
export interface AccountSwitchView { overrides: { from: string; to: string; at: string; auto: boolean }[]; suggestions: { from: string; to: string; pct: number; /** 사용량이 아니라 로그인이 풀려서 */ login?: boolean }[] }
/** claude auth status 요약 */
export interface LoginInfo { loggedIn: boolean; method: string | null; expiresAt: string | null; email: string | null; error?: string }
/** 화면에서 띄운 claude auth login 진행 */
export interface AuthLoginView { phase: 'idle' | 'waiting' | 'done' | 'failed'; url: string | null; output: string; startedAt: string | null; error: string | null; /** Codex 기기 로그인: 브라우저에 넣을 일회용 코드 */ userCode?: string | null; /** 넘긴 코드를 CLI 가 거절함(아직 기다리는 중이라 다시 넣을 수 있음) */ codeError?: string | null }
/** AI 계정 로그인 기록: 언제 · 어느 접속에서 · 어느 계정에. 코드·토큰은 담지 않는다 */
export interface AcctLoginRecord { at: string; account_id: string; name: string; from: 'mac' | 'remote'; device: string | null; login: string | null; email: string | null; prev_email: string | null; /** 전과 다른 계정으로 로그인함 */ changed: boolean }

/** 배운 것의 수: 조직마다 그 조직 것만 · 공통은 따로 · rev 는 목록이 바뀌면 달라짐 */
export interface KnowledgeCounts { byOrg: Record<string, number>; common: number; rev: string }

/** PO 가 배운 것. skill = 절차(필요할 때 꺼내 씀), note = 늘 기억할 사실·선호 */
export interface KnowledgeView {
  /** 조직(워크스페이스) id · 기억은 null 이면 공통 메모 */
  org_id?: string | null;
  id: string; kind: 'skill' | 'note'; name: string; when_to_use: string; body: string; source: string;
  uses: number; last_used_at: string | null; created_at: string; updated_at: string;
}

/** 등록된 저장소의 PR(열린 것 + 최근 3일 안에 닫히거나 병합된 것) */
export interface PrView {
  project_id: string; project_name: string; number: number; title: string; url: string;
  state: 'OPEN' | 'CLOSED' | 'MERGED'; draft: boolean; head: string; base: string; author: string;
  created_at: string; updated_at: string; merged_at: string | null;
  /** APPROVED | CHANGES_REQUESTED | REVIEW_REQUIRED | null */
  review: string | null;
  checks: 'pass' | 'fail' | 'pending' | 'none';
  /** 검사(GitHub Actions 등) 하나하나 */
  check_list: { name: string; state: 'pass' | 'fail' | 'pending' | 'skip'; url: string | null }[];
  /** MERGEABLE | CONFLICTING | UNKNOWN */
  mergeable: string;
  /** CLEAN | BLOCKED | BEHIND | DIRTY | UNSTABLE | HAS_HOOKS | DRAFT | UNKNOWN */
  merge_state: string;
  /** 이 PR 을 만든 Hivelane 팀 */
  team_id: string | null;
}

/** 등록된 저장소(메인 폴더) 상태 */
export interface RepoView {
  project_id: string; project_name: string; path: string;
  branch: string | null; upstream: string | null;
  /** 연결된 원격 저장소(origin) · 없으면 이 맥에만 있는 저장소 */
  remote: { name: string; url: string; web: string | null; label: string } | null;
  /** 원격보다 앞선/뒤처진 커밋 수 */
  ahead: number; behind: number;
  /** 커밋 안 된 로컬 변경 파일 수 */
  dirty: number;
  /** 받으면 바뀌는 파일 수(원격에서 들어올 파일) */
  incoming: number;
  /** 받을 파일 중 로컬에서 고친 파일(겹치면 받기가 거절될 수 있음) */
  overlap: string[];
  fetched_at: string | null; error: string | null; pulling: boolean;
}

/** 스크립트 버튼 */
export interface ScriptRunView {
  id: number; script_id: string; command: string; cwd: string; started_at: string; finished_at: string | null; exit_code: number | null; by: 'local' | 'remote'; output?: string;
  /** 실행 패널용(옛 서버면 없음) — 이름 · 스크립트/명령 조각 · 무거운 명령 자리 기다리는 중 · 기다린 시간 */
  name?: string; kind?: 'script' | 'snippet'; waiting?: boolean; waited_ms?: number | null;
}
export interface ScriptView {
  id: string; project_id: string | null; project_name: string | null; name: string; command: string;
  /** 비우면 프로젝트 폴더(프로젝트 없으면 홈). 프로젝트 기준 상대 경로도 됨 */
  cwd: string;
  /** 실행 전 한 번 더 확인 */
  confirm: boolean;
  /** 실행 패널(기본) 또는 터미널 탭에서(입력을 기다리는 스크립트) */
  run_in?: 'panel' | 'terminal';
  running_run_id: number | null;
  last_run: ScriptRunView | null;
}

/** 터미널 그룹: 이름 + 시작 폴더(그룹의 「+ 터미널」은 이 폴더에서 시작) */
/** 그룹에 저장해 둔 터미널: 「그룹 실행」 때 이 이름으로 열고, 폴더(비우면 그룹 폴더 · 상대 경로면 그룹 폴더 기준)에서 시작 명령을 실행한다 */
export type TerminalKind = 'local' | 'ssh' | 'tunnel';
export interface TerminalPreset {
  id: string; name: string; cwd?: string; command?: string;
  /** 로컬 셸(기본) · SSH 서버 · 포트 포워딩 터널 */
  kind?: TerminalKind;
  /** SSH·터널: 접속 대상 「user@host:port」 또는 ~/.ssh/config 별칭 */
  target?: string;
  /** SSH·터널: 키 파일(비우면 ssh 기본·ssh-agent) */
  identity?: string;
  /** 터널: 「L 5432:localhost:5432」·「R 8080:localhost:3000」·「D 1080」 */
  forward?: string;
}
/** 명령 조각: 누르면 지금 터미널에 입력(run 이면 Enter 까지). {이름} 자리는 넣을 때 물어본다. groupId 가 없으면 모든 그룹 */
export interface TerminalSnippet { id: string; name: string; command: string; groupId: string | null; run: boolean; /** 단축키로 실행할 때: 실행 패널(기본) 또는 터미널 */ runIn?: 'panel' | 'terminal' }
export interface TerminalGroup { id: string; name: string; cwd: string; order: number; /** 저장된 터미널(없으면 빈 목록) */ items?: TerminalPreset[] }
/** 서버가 들고 있는 터미널 하나(서버가 다시 시작하면 사라진다) */
export interface TerminalView {
  id: string;
  groupId: string;
  /** 그룹 안 번호(기본 이름에 붙는다) */
  seq: number;
  /** 그룹에 저장된 터미널로 연 것이면 그 항목 id(「그룹 실행」이 이미 열린 것을 건너뛸 때 본다) */
  presetId?: string | null;
  kind?: TerminalKind;
  /** SSH·터널 접속 대상 */
  target?: string | null;
  /** 터널 포워딩 */
  forward?: string | null;
  name: string;
  cwd: string;
  pid: number;
  alive: boolean;
  exitCode: number | null;
  createdAt: string;
  cols: number;
  rows: number;
}
export interface TerminalsView { groups: TerminalGroup[]; terminals: TerminalView[]; /** node-pty 를 못 불러왔으면 이유 */ unavailable: string | null; /** tmux 로 돌아서 서버가 다시 시작해도 터미널이 살아 있는가 */ persistent?: boolean; snippets?: TerminalSnippet[] }

/** 설치 방식: Homebrew cask · DMG 로 옮긴 맥 앱 · 저장소에서 직접 */
export type InstallKind = 'brew' | 'app' | 'source';

/** 새 버전 확인 결과(GitHub 최신 릴리스) */
export interface UpdateView {
  current: string;
  latest: string | null;
  hasUpdate: boolean;
  url: string | null;
  publishedAt: string | null;
  notes: string | null;
  checkedAt: string | null;
  error: string | null;
  install: InstallKind;
  /** 앱에서 누른 brew 업데이트(없으면 한 번도 안 함) */
  upgrade?: UpgradeState | null;
}

/** 「업데이트하기」(brew upgrade --cask hivelane) 진행 상태 */
export interface UpgradeState {
  state: 'running' | 'done' | 'failed';
  startedAt: string;
  finishedAt: string | null;
  /** 누를 때 버전 */
  from: string;
  /** 끝난 뒤 디스크에 깔린 버전 */
  installed: string | null;
  /** brew 출력 끝부분 */
  log: string;
}

/** 조직(워크스페이스): 총괄·직속 팀·업무 팀·기억을 나누는 단위. 자원 엔진·AI 계정·알림 채널은 공통 */
export interface OrgView {
  id: string;
  name: string;
  color: string;
  icon: string | null;
  /** 엔진 가중치(100 = 보통) */
  weight: number;
  /** 긴급(urgent) 팀은 조직과 상관없이 먼저 */
  urgent_first: boolean;
  /** 자리가 나면 이 조직 팀을 최소 1개 먼저(빨강 구간 제외) */
  guarantee: boolean;
  po_brief: string;
  po_model: Model | null;
  po_account: string | null;
  /** 「내 환경 그대로」 팀이 사용자 Claude Code 의 MCP 서버를 쓸지(기본 끔 · claude.ai 계정 연결은 늘 차단) */
  user_mcp?: boolean;
  /** 팀의 명령 승인·임시 권한 요청을 이 조직 총괄이 판단(기본 끔 · 위험 명령은 늘 사람) */
  po_permits?: boolean;
  auto_approve: boolean | null;
  default_budget_usd: number | null;
  sort: number;
  archived: boolean;
}

/** 이관 초안·미분류 */
export interface OrgMigrationDraft {
  orgs: { key: string; name: string; color: string; projectIds: string[] }[];
  projects: { id: string; name: string; org: string }[];
  standing: { id: string; name: string; project_id: string | null; org: string | null }[];
  unassigned: {
    teams: { id: string; name: string; state: string; lifetime: string }[];
    proposals: { id: string; title: string; status: string }[];
    knowledge: { id: string; name: string; kind: string; suggest: string | null }[];
  };
  knowledge: { id: string; name: string; kind: string; org: string | null }[];
  busyTeams: number;
  migrated: boolean;
}

/** 한 턴 안의 행동 하나(도구 호출) — tool 은 원래 이름(화면이 사람 말로 바꿈) */
export interface TurnStep {
  tool: string; at: string; end: string | null; ok: boolean | null;
  /** 표시 제목(대상 포함 · shared/stepTitle.ts) — 없으면 도구 이름 */
  title?: string | null;
  /** 펼쳐 볼 원문(명령 · 짧게·비밀값 가림) */
  detail?: string | null;
  /** 실패면 오류 첫 줄 */
  err?: string | null;
}
/** 끝난 턴의 행동 요약(답 메시지 위 「행동 n개 · 1분 12초」) */
export interface TurnActivity { count: number; ms: number; steps: TurnStep[] }
/** 일하는 중인 총괄의 지금 상태(화면 「생각 중」 카드) */
/** 엔진 감시(watch) 하나 — CI·배포·터미널 명령을 총괄 대신 지켜보고 끝나면 사건으로 */
export interface WatchView {
  id: string; org_id: string;
  kind: 'gh_run' | 'gh_pr' | 'ecs' | 'terminal';
  label: string;
  status: 'running' | 'success' | 'failure' | 'timeout' | 'cancelled' | 'input' | 'unknown';
  started_at: string; finished_at: string | null;
  summary: string | null;
}
/** 총괄 대기열의 메시지 하나(id = 총괄 대화 메시지 id) — queue: 차례대로 · inject: 지금 작업에 반영 · first: 멈추고 먼저 */
export interface PoQueueItem { id: number; text: string; at: string; mode: 'queue' | 'inject' | 'first'; state: 'queued' | 'processing' | 'injected'; /** 대기 순서(대기 중일 때 1부터, 아니면 0) */ pos: number }
export interface PoQueueView {
  items: PoQueueItem[];
  /** 「멈추고 먼저」로 잠시 멈춘 일(끝나면 자동으로 이어서) */
  resume: { text: string; doing: string | null; at: string } | null;
  /** 최근 취소한 메시지 id(대화에 「취소됨」 표시) */
  cancelled: number[];
}
/**
 * 지금 무엇을 기다리는가(화면 「생각 중」 한 줄) — 실행기가 메인 세션 기준으로 기록한다.
 * tool 도구 실행 중 · model 모델 응답 대기(도구 사이 생각·글 쓰기) · heavy 무거운 명령 자리 대기 ·
 * background 백그라운드 작업 끝나기 대기 · gate 외부 연결 허락 확인 중(카드가 뜨면 화면이 카드 요약을 보여 준다)
 */
/** finishing = 메인 세션이 최종 답(end_turn)을 냈고 Claude Code 의 턴 끝(result)을 기다리는 중 */
export interface AgentPhase { kind: 'tool' | 'model' | 'heavy' | 'background' | 'gate' | 'finishing'; since: string; detail?: string | null; n?: number | null }
/** AI 가 뒤에서 돌리는 작업(명령은 비밀값을 가린 것) */
export interface BgTaskView { id: string; description: string; command: string | null; since: string }
export interface PoActivity {
  since: string;
  /** 지금 상태(새 서버 · API 14+) */
  phase?: AgentPhase | null;
  /** 총괄이 report_progress 로 알린 것 */
  progress: { doing: string; eta_min: number | null; at: string } | null;
  /** 지금 단계 글(도구 호출 기록) */
  step: string | null;
  /** 이번 턴의 행동(최근 20개) · total 은 전체 개수 */
  steps: TurnStep[];
  total: number;
}
export interface StateSnapshot {
  /** 서버 데이터 모양 버전(shared/apiVersion.ts · 없으면 옛 서버) */
  api?: number;
  /** 조직 목록(보관 제외) · 화면은 고른 조직의 것만 보여 준다 */
  orgs?: OrgView[];
  /** 조직별 안 읽은 총괄 답 · 일하는 중 여부 */
  /** 할 일 수(조직마다). 목록은 /api/todos — rev 가 바뀌면 다시 받는다 */
  todosByOrg?: Record<string, TodoCounts>;
  poByOrg?: Record<string, { unread: number; busy: boolean; /** 일하는 중이면 지금 상태 */ activity?: PoActivity | null; /** 총괄이 생각 중일 때 보낸 메시지 대기열(없으면 옛 서버) */ queue?: PoQueueView; /** 총괄 세션이 뒤에서 돌리는 작업 */ background?: BgTaskView[]; /** 엔진이 지켜보는 CI·배포·터미널 명령 */ watches?: WatchView[] }>;
  /** 조직별 팀 CPU(%)·메모리(MB) 합계 */
  orgUsage?: Record<string, { cpu: number; rss: number }>;
  /** 조직별 끝난 팀 수 · 정리 거리 */
  finishedByOrg?: Record<string, { done: number; failed: number; archived: number }>;
  gitCleanByOrg?: Record<string, GitCleanSummary>;
  version: string;
  /** 새 버전 확인(없으면 아직 확인 기능이 없는 서버) */
  update?: UpdateView;
  /** 서버 재시작(없으면 이 기능이 없는 옛 서버) */
  restart?: RestartBrief;
  /** 터미널 그룹·열린 터미널(없으면 터미널 기능이 없는 옛 서버) */
  terminals?: TerminalsView;
  access: 'local' | 'remote';
  settings: Settings;
  resource: ResourceView;
  usage: UsageView;
  /** 계정별 사용량·지금 쓰는 계정(없으면 옛 서버 → usage 로 표시) */
  acctUsage?: AcctUsageSnap;
  gitClean: GitCleanSummary;
  /** 끝난 팀 전체 수(스냅샷엔 최근 것만 실림) */
  finishedCount: { done: number; failed: number; archived: number };
  projects: Project[];
  templates: TeamTemplate[];
  /** 역할 목록(없으면 옛 서버) */
  roleCatalog?: RoleDef[];
  teams: TeamView[];
  proposals: ProposalView[];
  poBusy: boolean;
  /** 총괄이 배운 것의 수(조직마다 · 공통은 따로). 없으면 전체 합만 주던 옛 서버 → 화면은 수를 숨긴다 */
  knowledge?: KnowledgeCounts;
  /** 내가 아직 안 본 PO 답변 수 */
  poUnread: number;
  prs: PrView[];
  repos: RepoView[];
  scripts: ScriptView[];
  prErrors: Record<string, string>;
  /** 기다리는 외부 연결 허락 카드(묶어서 답하기용) */
  mcpApprovals?: McpApprovalView[];
  /** 조직별 슈퍼 권한(켜져 있을 때만) */
  /** 조직 운영 시간(설정·지금 상태·다음 시작) */
  hoursByOrg?: Record<string, OpHoursView>;
  /** 조직별 나누기 정책 */
  splitByOrg?: Record<string, SplitCfg>;
  superByOrg?: Record<string, { on: boolean; until: string | null; safeSecrets: boolean; safeDestructive: boolean; by: string; at: string; autoProdTerminal?: boolean; warnSoon?: boolean } | null>;
  vapidPublicKey: string | null;
  /** AI 실행 파일(맥 앱은 내려받아 씀 · 없으면 옛 서버) */
  binaries?: Record<'claude' | 'codex', BinaryView>;
}

/** AI 실행 파일 상태 — ok: 쓸 수 있음 · downloading: 받는 중 · missing: 아직 안 받음 · error: 받기 실패 */
export interface BinaryView {
  state: 'ok' | 'downloading' | 'missing' | 'error';
  version: string | null;
  /** installed = 설치된 패키지(소스 설치) · downloaded = ~/.hivelane/bin 에 받은 것 */
  source: 'installed' | 'downloaded' | null;
  got: number;
  total: number;
  startedAt: string | null;
  error: string | null;
}

export interface TeamDetail {
  team: TeamView;
  messages: { id: number; from_label: string; to_label: string | null; kind: string; body: string; created_at: string }[];
  checklist: { idx: number; text: string; done: boolean; est_min?: number | null }[];
  /** 바뀐 파일(앞 500개). 끝이 / 인 것은 새 파일이 아주 많은 폴더 한 줄(lines_added = 파일 수) */
  files: { path: string; change_type: string; lines_added: number; lines_removed: number }[];
  /** 바뀐 파일 전체 수(files 는 앞부분만) */
  files_total?: number;
  decisions: { id: number; actor: string; action: string; reason: string; created_at: string }[];
  summaries: { stage: string; body: string; created_at: string }[];
  /** 이 팀의 이미지 생성 기록(최근 것부터) */
  images?: ImageGenRecord[];
  /** 지금(또는 마지막) 일의 시간 분해 */
  spent?: TimeSpent | null;
  /** 구성에서 빠진 팀원(기록은 남음) */
  former?: AgentView[];
}

/** 이미지 생성(Codex) 설정 */
export interface ImageGenConfig {
  enabled: boolean;
  /** 비우면 자동 감지 */
  codexPath: string | null;
  /** 하루 장수 상한(모든 팀 합계) */
  dailyLimit: number;
  /** 호출 한 번에 최대 장수 */
  perCallMax: number;
  timeoutSec: number;
  /** all = 모든 팀 · selected = 아래 프로젝트·팀만 */
  scope: 'all' | 'selected';
  projectIds: string[];
  teamIds: string[];
}

export interface ImageGenRecord {
  id: number;
  at: string;
  team_id: string;
  project_id: string | null;
  by: string;
  prompt: string;
  out_dir: string;
  files: string[];
  n_requested: number;
  n_made: number;
  ms: number;
  ok: boolean;
  error: string | null;
}

export interface ImageGenView {
  config: ImageGenConfig;
  /** 실제로 쓸 codex(설정값 또는 자동 감지) */
  codexPath: string | null;
  usedToday: number;
  queue: number;
  running: { teamId: string; since: string } | null;
  recent: ImageGenRecord[];
}

export interface AgentDetail {
  agent: AgentView & { system_prompt: string; allowed_tools: string[] };
  events: { id: number; kind: string; name: string | null; body: string; created_at: string }[];
  runs: { id: number; tool: string; command: string | null; status: string; waited_ms: number; started_at: string; ended_at: string | null }[];
}

/** 1인 팀: pm 외 역할이 없으면 PM 이 조사·수정·테스트·배포까지 혼자 한다. */
export function isSolo(roles: Pick<TemplateRole, 'key'>[]): boolean {
  return !roles.some((r) => r.key !== 'pm');
}
export const SOLO_TOOLS_LABEL = '모두(조사·수정·실행·커밋)';

export const TOOL_PRESET_LABEL: Record<ToolPreset, string> = {
  pm: '읽기·검색, 팀 지휘(delegate·ask·report)',
  write: '읽기·쓰기·Bash (커밋·푸시·운영 명령 차단)',
  verify: '읽기·Bash (검사 명령)',
  read: '읽기·검색만',
};

/* ---------- 백업 ---------- */
export type BackupTargetType = 'local' | 'webdav' | 's3';
/** 백업 저장소. 비밀값(비밀번호·S3 비밀 키)은 맥 키체인에만 두고 여기엔 없다 */
export interface BackupTarget {
  id: string; type: BackupTargetType; name: string; enabled: boolean;
  /** local: 폴더 경로(시놀로지 NAS 를 Finder 로 연결한 /Volumes/… 도 여기) */
  path?: string;
  /** webdav: 주소(예: https://nas.local:5006/backup/hivelane) · 사용자 */
  url?: string; username?: string;
  /** s3: 버킷·지역·접근 키 ID · S3 호환(시놀로지 C2·MinIO)이면 엔드포인트 · 폴더(접두사) */
  bucket?: string; region?: string; endpoint?: string; prefix?: string; accessKeyId?: string;
}
/** 자동 백업 주기: interval = everyMin 분마다(자정 기준으로 맞춤: 30분이면 :00·:30) · daily = 매일 time · weekly = 매주 weekday 요일 time */
export interface BackupSchedule { mode: 'off' | 'interval' | 'daily' | 'weekly'; time: string; weekday: number; everyMin: number }
/** 작업 폴더 정리 패치에서 뺄 파일: 이 크기(MB) 넘는 파일 · 확장자 · 폴더(이름) — 바이너리는 늘 뺀다 */
export interface PatchRules { maxFileMB: number; exts: string[]; dirs: string[] }
export interface BackupConfig {
  schedule: BackupSchedule; keep: number; skipUnchanged: boolean; targets: BackupTarget[];
  /** 정리 패치(archive/)도 백업(기본 끔) — 켜도 코드 패치만(바이너리·데이터 폴더·50MB 넘는 패치는 빼고 manifest 에 목록) */
  includePatches?: boolean;
  /** 의미 검색 색인(벡터)을 백업에서 뺌(기본 켬) — 복구 뒤 다시 만든다 */
  skipVectors?: boolean;
  /** 작업 폴더 정리 패치를 만들 때 뺄 파일 기준 */
  patchRules?: PatchRules;
}
export interface BackupRunResult { at: string; ok: boolean; reason: string; file: string | null; size: number; skipped?: boolean; results: { target: string; ok: boolean; error?: string }[]; error?: string }
export interface BackupItem { target: string; name: string; size: number; at: string | null }
export interface BackupView {
  config: Omit<BackupConfig, 'targets'> & { targets: (BackupTarget & { hasSecret: boolean })[] };
  last: BackupRunResult | null; running: boolean; nextAt: string | null;
  items: BackupItem[]; listErrors: Record<string, string>;
}

/* ---------- 할 일 ---------- */
/** order = 지시 · self = 총괄·팀이 스스로 정한 것 · defect = 찾은 결함 */
export type TodoKind = 'order' | 'self' | 'defect';
/** ready 보낼 것 · sent 보냄(팀이 계획에 아직 안 넣음) · doing 하는 중 · check 확인 중 · ask 답 필요 · done 끝남 · cancelled 취소 */
export type TodoState = 'ready' | 'sent' | 'doing' | 'check' | 'ask' | 'done' | 'cancelled';
/** 스스로 정한 것을 올리는 기준: 눈에 보이는 변화 · 지시와 다름 · 돈/데이터 · 계속 쓸 규칙 */
export type TodoBasis = 'visible' | 'differs' | 'risk' | 'rule';
export interface TodoView {
  id: number; kind: TodoKind; basis: TodoBasis | null; title: string; how: string; why: string; area: string; options: string[];
  team_id: string | null; team_name: string | null; state: TodoState; urgent: boolean;
  /** 자동으로 보내지 않음(사람·총괄이 보낼 때만) */
  hold: boolean;
  /** 총괄이 기록을 빠뜨려 서버가 대신 만든 것 */
  auto: boolean;
  result: string;
  /** 스스로 정한 것: 0 아직 · 1 확인함 · 2 바꾸라고 함 */
  ack: number;
  dev_at: string | null; prod_at: string | null; by: string;
  /** 개발 확인까지 끝나 운영 배포만 남음(총괄이 정한 것만 · 모르면 false) */
  prod_left: boolean;
  /** result 가 다시 맡기기 전의 것(지금 상태가 아님) */
  old_result: boolean;
  /** 서버가 확실히 아는 지금: 배포를 지켜보는 중 · 서버 재시작 기다림 */
  now: 'dev_deploy' | 'prod_deploy' | 'restart' | null;
  /** 출처 메시지가 완전 삭제되어 내용을 비움 */
  gone: boolean;
  created_at: string; updated_at: string; sent_at: string | null; done_at: string | null;
  /** 이 할 일이 나온 총괄 대화 메시지 */
  chat_ids: number[];
  prs: { url: string; label: string; state: string }[];
  /** 승인을 기다리는 팀 제안 */
  proposal: boolean;
  /** 팀 계획에서 이 할 일에 이어진 단계 */
  steps: { done: number; total: number; now: string | null } | null;
}
export interface TodoCounts { ask: number; self: number; ready: number; doing: number; rev: string; auto: boolean }
export interface TodoList {
  items: TodoView[];
  /** 끝난 것·취소가 더 있음(찾기로 본다) */
  more: boolean; done_total: number;
  /** 할 일로 안 만든 내 메시지(최근 것부터) */
  unmade: { n: number; items: { id: number; body: string; at: string }[] };
}
export interface TodoDetail {
  item: TodoView;
  sources: { src: 'chat' | 'team'; id: number; body: string; at: string; team_id: string | null }[];
  log: { by: string; what: string; note: string; at: string }[];
  steps: { text: string; done: boolean; now: boolean }[];
}
