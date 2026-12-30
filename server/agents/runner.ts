import { st } from '../i18n.ts';
import { spawn } from 'node:child_process';
import {
  query, type AgentDefinition, type HookCallbackMatcher, type HookInput, type HookJSONOutput, type McpServerConfig, type Options, type Query,
  type SDKMessage, type SDKUserMessage, type SpawnedProcess, type SpawnOptions,
} from '@anthropic-ai/claude-agent-sdk';
import { logger } from '../log.ts';
import type { AgentRow, Store, TeamRow } from '../store.ts';
import { matchesAny, truncate } from '../util.ts';
import { checkWritePath, judgeBash, describeTool, isHeavy, writeTarget, WRITE_TOOLS } from './guard.ts';
import type { HeavySlots } from '../po/slots.ts';
import type { Priority, Provider, ToolPreset } from '../../shared/types.ts';
import { setPhase } from './phase.ts';
import { runCodexTurn } from './codex.ts';

import { localClaudeBin } from '../mcp/claudeai.ts';
import { ensureBin } from '../binaries.ts';
import { isReadCall, isReviewCommand } from './readOnly.ts';
import { redactSecrets, stepDetail } from '../../shared/stepTitle.ts';
import { bgTasks, stopWithChildren, syncBg, type BgSession, type BgTask } from './background.ts';
import { handoffNote } from '../teams/handoff.ts';

const log = logger('runner');

/**
 * 0단계 MCP 격리: Hivelane 이 넘긴 MCP 서버만 쓴다.
 * claude.ai 계정 연결(Drive·Gmail 등)은 조직과 무관하게 붙으므로 늘 차단하고, 사용자 Claude Code 의 MCP(설정·플러그인)는
 * 조직이 허용한 「내 환경 그대로」 팀만 쓴다.
 */
/**
 * 권한 모드. 기본 dontAsk(허용 목록 밖은 거절).
 * claude-artifacts 세션은 default + canUseTool: Claude Code 가 공유된 아티팩트 쓰기에 사람 확인을 요구하면 dontAsk 는 훅이 허락해도 거절한다(실측 2.1.341)
 * → 그 확인은 Hivelane 훅(가드·역할 도구·외부 연결 게이트 = 허락 카드·허락 기록)을 통과한 호출(cleared)에만 내주고, 나머지는 dontAsk 처럼 거절한다.
 *   (훅을 통과한 일반 도구도 포함해야 한다: default 모드는 허용 목록의 Bash 라도 heredoc 등에 따로 확인을 요구해, 게이트 통과만 허락하면 Bash 가 막혔다)
 */
export function permissionFor(spec: { claudeArtifacts?: boolean }, cleared: Set<string>): Pick<Options, 'permissionMode' | 'canUseTool'> {
  const gated = cleared;
  if (!spec.claudeArtifacts) return { permissionMode: 'dontAsk' };
  return {
    permissionMode: 'default',
    canUseTool: async (tool, input, o) => (gated.has(o.toolUseID)
      ? { behavior: 'allow', updatedInput: input }
      : { behavior: 'deny', message: `Permission to use ${tool} has been denied because it is not pre-approved. 이 세션에 허용되지 않은 도구다.` }),
  };
}

/** 열어 둔 입력(첫 메시지 + push 로 이어 넣기 + close 할 때까지 대기) — 문자열 프롬프트와 달리 첫 결과 뒤에도 훅·권한 응답이 오간다 */
export function openPrompt(text: string): { iter: AsyncIterable<SDKUserMessage>; close: () => void; push: (text: string) => void } {
  let done = false;
  let wake: (() => void) | null = null;
  const box = [text];
  const close = () => { done = true; wake?.(); };
  const push = (x: string) => { box.push(x); wake?.(); };
  const iter = (async function* () {
    for (;;) {
      while (box.length) yield { type: 'user', message: { role: 'user', content: box.shift()! }, parent_tool_use_id: null, session_id: '' } as SDKUserMessage;
      if (done) return;
      await new Promise<void>((r) => { wake = r; });
    }
  })();
  return { iter, close, push };
}

export function mcpIsolation(spec: { envMine?: boolean; userMcp?: boolean; claudeArtifacts?: boolean }): { options: { strictMcpConfig: boolean }; env: Record<string, string> } {
  // claude-artifacts(조직이 켠 claude.ai 계정 연결)는 CLI 내장 항목이라 strict 면 붙지 않는다 → 그 세션만 strict 를 끄고 CLAUDE_CODE_ARTIFACT=1.
  // claude.ai 연결 자동 목록(env=false)은 그대로 막고, 켠 claude.ai 연결은 mcpServers 로 하나씩 넘긴다. 세션에 없는 연결의 도구는 게이트·허용 목록이 거절한다.
  if (spec.claudeArtifacts) return { options: { strictMcpConfig: false }, env: { ENABLE_CLAUDEAI_MCP_SERVERS: 'false', CLAUDE_CODE_ARTIFACT: '1' } };
  return { options: { strictMcpConfig: !(spec.envMine && spec.userMcp) }, env: { ENABLE_CLAUDEAI_MCP_SERVERS: 'false' } };
}

export interface TurnSpec {
  agent: AgentRow;
  team: TeamRow | null;
  prompt: string;
  cwd: string;
  systemAppend: string;
  allowedTools: string[];
  additionalDirectories?: string[];
  writableRoots?: string[];
  heavyPatterns?: string[];
  blockedPatterns?: string[];
  mcpServers?: Record<string, McpServerConfig>;
  subagents?: Record<string, AgentDefinition & { roleAgentId: string; roleName: string; /** 읽기만: 환경과 상관없이 tools 밖의 도구와 읽기가 아닌 셸 명령을 막는다 */ readOnly?: boolean }>;
  /** 메인이 팀원(subagent_type)을 부르기 전 확인 — 안 되면 이유 */
  agentGate?: (type: string) => string | null;
  settingSources?: Options['settingSources'];
  /** 내 Claude Code 와 같은 환경: 사용자 설정·플러그인·MCP 를 불러오고 역할별 도구 제한 없이 */
  envMine?: boolean;
  /** 외부 MCP 도구(mcp__<연결>__…) 호출 전 확인 — 승인 카드를 기다릴 수 있다(hivelane 자체 도구는 제외) */
  mcpGate?: (tool: string, input: unknown, signal: AbortSignal) => Promise<{ allow: true } | { allow: false; reason: string }>;
  /** 슈퍼 권한: 원래라면 막히거나 승인이 필요했던 명령(패턴)이 실행되면 기록 */
  superRelaxed?: { patterns: string[]; log: (cmd: string) => void };
  /** 외부 MCP 도구 결과 확인(인증 실패면 갱신·만료 표시) → 모델에게 덧붙일 글 */
  mcpAfter?: (tool: string, response: unknown) => Promise<string | null>;
  /** envMine 팀이 사용자 Claude Code 의 MCP 서버(설정·플러그인)를 쓸지 — 조직 옵션. 끄면 Hivelane 이 넘긴 서버만 */
  userMcp?: boolean;
  /** 조직이 claude.ai 계정 연결 「claude-artifacts」를 켬(맥의 claude 실행 파일 · CLAUDE_CODE_ARTIFACT=1) */
  claudeArtifacts?: boolean;
  /** 사람 승인 뒤에만 실행하는 명령 패턴과 승인된 명령 확인(한 번 쓰면 소진) */
  approval?: { patterns: string[]; /** 글 규칙이 아닌 판정(돈이 오가는 행동) — 걸린 이유 또는 null */ judge?(command: string): string | null; take(command: string): boolean; /** 승인이 필요해 막은 명령을 알린다(그 명령의 승인 요청이 그대로 접수되게) */ denied?(command: string, v: { why: string; outside?: string }): void };
  /** 나누기 정책: 팀원(role · 메인은 null)이 그 파일을 쓰거나 git 을 써도 되는지 — 안 되면 이유 */
  laneGuard?: (role: string | null, path: string | null, command?: string) => string | null;
  resume?: string | null;
  /** 이 턴에 claude 에 더 붙일 환경 변수(계정별 로그인 폴더 CLAUDE_CONFIG_DIR 등) */
  env?: Record<string, string>;
  maxBudgetUsd?: number | null;
  priority?: Priority;
  standing?: boolean;
  /** PreToolUse 마다 불려 사용자 지시처럼 끼워 넣을 문장을 돌려준다. */
  injectContext?: () => string | null;
  /**
   * 답이 끝났는데 뒤에서 도는 작업만 남았을 때 — 참이면 답을 바로 돌려주고 세션은 뒤에서 살려 둔다(다음 턴은 그 세션에 이어 넣음).
   * 거짓이면(기본 · 팀이 결과를 기다려 이어서 일하는 경우) 작업이 끝날 때까지 턴이 이어진다.
   */
  linger?: () => boolean;
  /** 살려 둔 세션이 작업 완료 알림으로 스스로 일을 시작했다. 없으면 그 차례의 도구를 막는다(이미 보고를 마친 팀) */
  onWake?: (handle: TurnHandle, done: Promise<TurnResult>) => void;
  /** 이번 메시지보다 먼저 끝난 알림 차례의 답(잃지 않게 따로 전한다) */
  onAside?: (text: string) => void;
  label?: string;
  /** MCP 서버 뒤의 실제 구현. 가짜 러너(테스트)가 직접 부른다. */
  toolsImpl?: unknown;
  /** 'codex' 면 Codex 로 실행(역할 도구 toolPreset 으로 샌드박스를 정함) */
  provider?: Provider;
  toolPreset?: ToolPreset;
}

export interface TurnResult {
  ok: boolean;
  subtype: string;
  text: string;
  costUsd: number;
  sessionId: string | null;
  interrupted: boolean;
  error: string | null;
  /** 이 턴에 서버가 인증을 거절함(로그인 풀림인지는 AccountManager.judge 가 가린다) */
  authFailed?: boolean;
  contextTokens: number;
  /** 메인 세션이 최종 답(end_turn)을 냈다 — 취소·안전장치로 끝나도 그 답은 살린다 */
  answered?: boolean;
}

/** 최종 답(end_turn) 뒤 Claude Code 의 턴 끝(result)을 이만큼 기다린다. 넘으면 그 답으로 턴을 마무리한다 */
export const FINISH_GRACE_MS = 60_000;

/** 알림 차례의 결과 뒤 이만큼 새 차례가 시작되지 않으면, 넣은 메시지가 그 차례에 합쳐져 답까지 끝난 것이다(실측: 새 차례는 0.1초 안에 init 을 보냄) */
const ABSORB_MS = 1500;
/** 완료 알림이 왔으면 모델이 이어서 답할 때까지 세션을 닫지 않고 기다리는 시간 */
const WAKE_MS = 15_000;

/** 답을 마친 뒤 살려 둔 세션(뒤에서 도는 작업이 남음) */
interface LiveSession {
  key: string;
  sessionId: () => string | null;
  /** 지금 도는 차례(스스로 시작한 알림 차례)가 끝날 때까지 */
  settled: () => Promise<unknown> | null;
  turn: (spec: TurnSpec, handle: TurnHandle) => Promise<TurnResult>;
  /** 닫는 중(할 일이 없어 입력을 닫았거나 끄는 중)이면 이어 넣을 수 없다 */
  closing: () => boolean;
  close: () => Promise<void>;
}
/** 살려 둔 세션에 이어 넣어도 되는지 — 모델·계정·폴더·팀원·도구·연결은 세션을 열 때 정해지므로 바뀌면 새로 열어야 한다 */
const liveKey = (s: TurnSpec) => JSON.stringify([s.agent.model, s.cwd, s.env ?? {}, !!s.envMine, !!s.userMcp, !!s.claudeArtifacts, [...s.allowedTools].sort(), Object.keys(s.mcpServers ?? {}).sort(), Object.entries(s.subagents ?? {}).map(([k, d]) => [k, d.model, [...(d.tools ?? [])].sort()])]);

/** 기다려야 할 백그라운드 작업 수 — ambient(아티팩트 게시 뒤 자동으로 켜지는 실시간 갱신 감시 monitor_ws 등)는 끝나지 않으므로 세지 않는다 */
export function pendingBackground(tasks: unknown): number {
  return (Array.isArray(tasks) ? tasks : []).filter((t) => !(t && typeof t === 'object' && (t as { ambient?: boolean }).ambient)).length;
}

/** 메인 세션의 최종 답인가(도구 호출 없이 end_turn) */
export function isFinalAnswer(m: SDKMessage): boolean {
  if (m.type !== 'assistant' || m.parent_tool_use_id) return false;
  const msg = m.message as { stop_reason?: string | null; content?: { type: string }[] };
  return msg.stop_reason === 'end_turn' && !(msg.content ?? []).some((b) => b.type === 'tool_use');
}

/** 실행 중인 턴 하나. 멈춤·강한 멈춤에 쓴다. */
export class TurnHandle {
  q: Query | null = null;
  pid: number | null = null;
  pauseRequested = false;
  interrupted = false;
  readonly releases = new Map<string, () => void>();
  readonly abort = new AbortController();
  /** 턴이 끝났다(이후 받은 자리는 즉시 반납) */
  done = false;
  /** Codex 턴(멈춤은 abort 로) */
  codex = false;
  /** 열어 둔 입력 닫기(백그라운드 작업을 기다리던 턴도 멈출 때 끝나게) */
  closeInput: (() => void) | null = null;
  /** 최종 답 뒤 마무리 안전장치 끄기(멈춤·취소 때) */
  clearFinish: (() => void) | null = null;
  /** 백그라운드 작업을 기다리는 중이면 쌓인 지시를 바로 넣는다(실행기가 채움) */
  flush: (() => void) | null = null;

  async interrupt(): Promise<void> {
    this.pauseRequested = true;
    this.interrupted = true;
    this.closeInput?.();
    this.clearFinish?.();
    const q = this.q;
    if (!q) { if (this.codex && !this.done) this.abort.abort(); return; }
    // 응답이 없으면(프로세스 정지·멈춤 등) 5초 뒤 강제 종료
    const ok = await Promise.race([q.interrupt().then(() => true, (e) => { log.warn('interrupt 실패', e); return false; }), new Promise<boolean>((r) => setTimeout(() => r(false), 5000))]);
    if (!ok && !this.done) { log.warn('interrupt 응답 없음 → 턴 강제 종료'); this.abort.abort(); return; }
    // 중단은 받았는데 턴이 안 끝나면(이미 최종 답을 내고 result 없이 멈춘 CLI 등 — SDK 는 첫 result 전엔 입력을 닫지 않는다) 5초 뒤 강제 종료
    if (!this.done) setTimeout(() => { if (!this.done) { log.warn('interrupt 뒤에도 턴이 안 끝남 → 강제 종료'); this.abort.abort(); } }, 5000).unref?.();
  }
  releaseAll(): void {
    for (const r of this.releases.values()) r();
    this.releases.clear();
  }
}

export interface RunnerDeps {
  store: Store;
  slots: HeavySlots;
  pathToClaude?: string;
  /** 스트림에 플랜 한도 이벤트가 오면(사용량 갱신 신호) */
  onRateLimit?: () => void;
  /** 시험용: 살려 둔 세션을 닫기까지 기다리는 시간(작업이 모두 끝난 뒤) */
  idleCloseMs?: number;
  /** 시험용: 최종 답 뒤 result 대기 시간 */
  finishGraceMs?: number;
}

const PRESET_TOOLS = {
  pm: ['Read', 'Glob', 'Grep', 'Agent', 'TodoWrite'],
  write: ['Read', 'Glob', 'Grep', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Bash', 'TodoWrite'],
  verify: ['Read', 'Glob', 'Grep', 'Bash', 'TodoWrite'],
  read: ['Read', 'Glob', 'Grep'],
} as const;
export function presetTools(p: keyof typeof PRESET_TOOLS): string[] { return [...PRESET_TOOLS[p]]; }

/** Agent SDK 한 턴(=query 하나)을 실행하고 모든 진행을 DB·버스에 남긴다. */
export class AgentRunner {
  private lives = new Map<string, LiveSession>();
  constructor(private deps: RunnerDeps) {}

  /** 살려 둔 세션을 닫는다(뒤에서 돌던 작업도 끔). 서버 종료·세션 초기화·팀 정리 때 */
  async closeLive(agentId?: string): Promise<void> {
    await Promise.all([...this.lives].filter(([id]) => !agentId || id === agentId).map(([, l]) => l.close()));
  }

  async runTurn(spec: TurnSpec, handle: TurnHandle = new TurnHandle()): Promise<TurnResult> {
    if (spec.provider === 'codex') return runCodexTurn(this.deps.store, { ...spec, toolPreset: spec.toolPreset ?? 'read' }, handle);
    // 뒤에서 도는 작업 때문에 살려 둔 세션이 있으면 거기에 이어 넣는다. 새로 이어 열면(resume) 두 프로세스가 한 대화에 쓰고,
    // 돌고 있는 작업을 「끝나지 않고 멈춤」으로 잘못 알린다(실측)
    for (let l = this.lives.get(spec.agent.id); l; l = this.lives.get(spec.agent.id)) {
      const busy = l.settled();
      if (busy) { await busy; continue; }
      if (!l.closing() && spec.resume && spec.resume === l.sessionId() && l.key === liveKey(spec)) return l.turn(spec, handle);
      const off = bgTasks(spec.agent.id).map((t) => truncate(t.command ?? t.description, 120));
      await l.close();
      if (off.length) spec = { ...spec, prompt: `[플랫폼] 도구·모델 같은 세션 설정이 바뀌어 새로 열면서 뒤에서 돌던 작업을 껐다: ${off.join(' · ')}. 아직 필요하면 다시 켠다.\n\n${spec.prompt}` };
    }
    return this.open(spec, handle);
  }

  private open(spec: TurnSpec, handle: TurnHandle): Promise<TurnResult> {
    const { store } = this.deps;
    const team = spec.team;
    const ac = new AbortController();
    let childPid: number | null = null;
    let cur: { handle: TurnHandle; result: TurnResult; auto: boolean; /** 살려 둔 세션에 이어 넣은 차례 */ pushed: boolean; promise: Promise<TurnResult>; resolve: (r: TurnResult) => void } | null = null;
    const teamId = team?.id ?? null;
    const writable = spec.writableRoots ?? [spec.cwd];
    const toolOwner = new Map<string, string>(); // tool_use_id → agent id (서브에이전트 귀속)
    let turnStarted = new Date().toISOString();
    const subByType = new Map<string, string>(); // subagent_type → role agent id
    const subLabel = new Map<string, string>();
    for (const [k, d] of Object.entries(spec.subagents ?? {})) { subByType.set(k, d.roleAgentId); subLabel.set(k, d.roleName); }
    const agentTaskUse = new Map<string, string>(); // Agent tool_use_id → subagent_type
    // Hivelane 훅(가드·역할 도구·외부 연결 게이트)을 통과한 호출 — Claude Code 가 따로 사람 확인을 요구해도(공유된 아티팩트 쓰기·heredoc 등) 이것만 허락
    const gated = new Set<string>();

    const ownerOf = (input: HookInput): string => {
      const t = (input as { agent_type?: string }).agent_type;
      return (t && subByType.get(t)) || spec.agent.id;
    };
    // 역할별로 쓸 수 있는 도구(세션 권한은 합집합으로 주고, 여기서 역할마다 좁힌다)
    const toolsOf = (input: HookInput): string[] => {
      const t = (input as { agent_type?: string }).agent_type;
      const sub = t ? spec.subagents?.[t] : undefined;
      return sub ? sub.tools ?? [] : spec.allowedTools;
    };

    const preTool = async (input: HookInput, toolUseId: string | undefined, { signal }: { signal: AbortSignal }): Promise<HookJSONOutput> => {
      if (input.hook_event_name !== 'PreToolUse') return {};
      const tool = input.tool_name;
      const id = toolUseId ?? input.tool_use_id;
      const owner = ownerOf(input);
      const deny = (reason: string): HookJSONOutput => {
        store.addAgentEvent({ agent_id: owner, team_id: teamId, kind: 'denied', name: tool, body: reason });
        store.endRun(id, 'denied');
        return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
      };
      if (handle.pauseRequested) return deny('팀이 일시정지되었습니다. 지금 하던 일을 멈추고 기다려라.');
      if (cur?.auto && !spec.onWake) return deny('이미 보고를 마친 일이다(또는 답을 기다리는 중이다). 도구를 쓰지 말고 「-」 라고만 답해라. 결과는 다음 지시 때 참고한다.');
      // 내장 Artifact 도구는 승인 카드를 거치지 않는다 → 늘 거절(아티팩트 읽기·고치기·게시는 mcp__claude-artifacts__* 로 · 쓰기는 승인 카드).
      // 도구 목록·거절 규칙에서 빼면 CLI 가 claude-artifacts 연결까지 붙이지 않아(artifact_tool_denied) 여기서 막는다.
      if (tool === 'Artifact') return deny('내장 Artifact 도구는 쓰지 않는다. 아티팩트는 mcp__claude-artifacts__* 도구로 읽고 고친다(고치기·게시는 사람 승인 카드를 거친다).');
      const main = !(input as { agent_type?: string }).agent_type;
      const ro = spec.subagents?.[(input as { agent_type?: string }).agent_type ?? ''];
      if (ro?.readOnly && tool !== 'ToolSearch' && (!ro.tools?.includes(tool) || !(tool === 'Bash' ? isReviewCommand(String((input.tool_input as { command?: unknown })?.command ?? '')) : isReadCall(tool, input.tool_input)))) return deny(`${ro.roleName} 은(는) 읽기만 한다. ${tool === 'Bash' ? '읽는 명령(git diff·git log·git show·git status·ls·cat 등)만 쓸 수 있다. 시험·빌드는 돌리지 말고 필요하면 지적으로 적어라.' : `쓸 수 있는 도구: ${(ro.tools ?? []).join(', ')}.`}`);
      if (spec.mcpGate && tool.startsWith('mcp__') && !tool.startsWith('mcp__hivelane__')) {
        store.updateAgent(owner, { state: 'busy', current_step: describeTool(tool, input.tool_input) });
        if (main) setPhase(spec.agent.id, 'gate', describeTool(tool, input.tool_input));
        const g = await spec.mcpGate(tool, input.tool_input, AbortSignal.any([signal, handle.abort.signal])).catch((e: unknown) => ({ allow: false as const, reason: e instanceof Error ? e.message : String(e) }));
        if (!g.allow) return deny(g.reason);
        if (handle.pauseRequested) return deny('팀이 일시정지되었습니다.');
      }
      const mine = toolsOf(input);
      if (!spec.envMine && !tool.startsWith('mcp__') && tool !== 'ToolSearch' && !mine.includes(tool)) {
        return deny(`이 역할은 ${tool} 도구를 쓸 수 없습니다(쓸 수 있는 도구: ${mine.join(', ')}). ${tool in WRITE_TOOLS || tool === 'Bash' ? '구현·실행은 그 도구가 있는 팀원에게 맡겨라. ' : ''}맡길 팀원이 없으면 PM 이 mcp__hivelane__request_tools 로 사람에게 임시 권한을 요청한다(실패로 끝내지 말 것).`);
      }
      if (tool === 'Agent' || tool === 'Task') {
        // 서브에이전트는 끝날 때까지 기다리게 한다(백그라운드·격리 실행 금지)
        const inp: Record<string, unknown> = { ...(input.tool_input as Record<string, unknown>), run_in_background: false };
        delete inp.isolation; delete inp.team_name; delete inp.mode;
        const no = main ? spec.agentGate?.(String(inp.subagent_type ?? '')) : null;
        if (no) return deny(no);
        // PM 이 넘길 때: 이번 일에서 이미 읽은 파일·고친 파일·돌린 검사를 인계 메모로 붙인다(같은 탐색·검사 반복 방지)
        if (team && typeof inp.prompt === 'string' && !(input as { agent_type?: string }).agent_type) {
          const since = (store.db.prepare('SELECT started_at FROM team_progress WHERE team_id = ? AND done_at IS NULL').get(team.id) as { started_at: string } | undefined)?.started_at ?? turnStarted;
          const note = handoffNote(store.db, { teamId: team.id, pmId: owner, since, cwd: input.cwd || spec.cwd, review: !!spec.subagents?.[String(inp.subagent_type ?? '')]?.readOnly });
          if (note) inp.prompt = `${inp.prompt}\n${note}`;
        }
        store.updateAgent(owner, { state: 'busy', current_step: describeTool(tool, inp) });
        if (main) setPhase(spec.agent.id, 'tool', describeTool(tool, inp));
        return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: inp } };
      }
      if (tool in WRITE_TOOLS) {
        const r = checkWritePath(tool, input.tool_input, input.cwd || spec.cwd, writable);
        if (r) return deny(r);
        const lane = spec.laneGuard?.((input as { agent_type?: string }).agent_type ?? null, writeTarget(tool, input.tool_input, input.cwd || spec.cwd));
        if (lane) return deny(lane);
      }
      let extra: string | null = null;
      let approved = false;
      if (tool === 'Bash') {
        const cmd = String((input.tool_input as { command?: unknown })?.command ?? '');
        const v = judgeBash(cmd, input.cwd || spec.cwd, { writableRoots: writable, blocked: spec.blockedPatterns ?? [], approval: spec.approval });
        if (v.do === 'block') return deny(v.reason);
        const lane = spec.laneGuard?.((input as { agent_type?: string }).agent_type ?? null, null, cmd);
        if (lane) return deny(lane);
        if (spec.superRelaxed && matchesAny(cmd, spec.superRelaxed.patterns)) spec.superRelaxed.log(cmd);
        if (v.do === 'ask') {
          if (!spec.approval?.take(cmd.trim())) { spec.approval?.denied?.(cmd.trim(), v); return deny(v.reason); }
          approved = true;
          store.addAgentEvent({ agent_id: owner, team_id: teamId, kind: 'note', name: 'Bash', body: st('사람 승인된 명령 실행: {cmd}', { cmd: truncate(cmd, 200) }) });
        }
        if (isHeavy(cmd, spec.heavyPatterns ?? [])) {
          const started = Date.now();
          store.updateAgent(owner, { current_step: st('무거운 명령 대기 ({n}번째)', { n: this.deps.slots.waitingPosition(teamId ?? '') || '…' }), state: 'busy' });
          if (main) setPhase(spec.agent.id, 'heavy', truncate(cmd, 120), this.deps.slots.waitingPosition(teamId ?? '') || null);
          store.addAgentEvent({ agent_id: owner, team_id: teamId, kind: 'wait', name: 'Bash', body: st('무거운 명령 자리 대기: {cmd}', { cmd: truncate(cmd, 120) }) });
          try {
            const release = await this.deps.slots.acquire(teamId ?? 'po', spec.priority ?? 'normal', !!spec.standing, AbortSignal.any([signal, handle.abort.signal]));
            if (handle.done) { release(); return deny('턴이 끝났습니다.'); }
            handle.releases.set(id, release);
          } catch {
            return deny('무거운 명령 대기가 취소되었습니다(팀 멈춤).');
          }
          const waited = Date.now() - started;
          if (waited > 1000) store.addAgentEvent({ agent_id: owner, team_id: teamId, kind: 'wait', name: 'Bash', body: st('자리 받음 · {sec}초 대기', { sec: Math.round(waited / 1000) }) });
          store.addRunWait(id, waited);
          if (handle.pauseRequested) { handle.releases.get(id)?.(); handle.releases.delete(id); return deny('팀이 일시정지되었습니다.'); }
        }
      }
      store.updateAgent(owner, { state: 'busy', current_step: describeTool(tool, input.tool_input) });
      if (main) setPhase(spec.agent.id, 'tool', describeTool(tool, input.tool_input));
      if (team) store.touchTeam(team.id);
      // 사람 지시는 PM(메인 스레드)에게만 끼워 넣는다. 서브에이전트가 가져가면 PM 이 못 본다.
      const inj = (input as { agent_type?: string }).agent_type ? null : spec.injectContext?.();
      if (inj) extra = inj;
      // 내 환경 모드: 가드를 통과한 도구는 권한 목록과 상관없이 허용(사용자 MCP·플러그인 도구 포함)
      // 사람이 승인한 명령도(폴더 밖 쓰기는 Claude Code 자체 확인이 다시 막을 수 있다)
      if (spec.envMine || approved) return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', ...(extra ? { additionalContext: extra } : {}) } };
      // 읽기만 하는 도구·명령(가드 통과)은 명시적으로 허용한다 — 백그라운드 작업 알림으로 시작된 차례에서 Claude Code 가
      // 허용 목록의 읽기까지 거절하던 것(「The user doesn't want to take this action right now」) 대응. 쓰기·운영 명령은 그대로
      if ((spec.allowedTools.includes(tool) || tool.startsWith('mcp__hivelane__') || Object.values(spec.subagents ?? {}).some((d) => d.tools?.includes(tool))) && isReadCall(tool, input.tool_input)) {
        return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', ...(extra ? { additionalContext: extra } : {}) } };
      }
      return extra ? { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: extra } } : {};
    };
    const postTool = async (input: HookInput, toolUseId: string | undefined): Promise<HookJSONOutput> => {
      const id = toolUseId ?? (input as { tool_use_id?: string }).tool_use_id ?? '';
      const rel = handle.releases.get(id);
      if (rel) { rel(); handle.releases.delete(id); }
      store.endRun(id, input.hook_event_name === 'PostToolUseFailure' ? 'error' : 'ok');
      // 도구가 끝나면 다음 단계는 모델 차례(생각·글 쓰기)
      if (!(input as { agent_type?: string }).agent_type) setPhase(spec.agent.id, 'model');
      const tool = (input as { tool_name?: string }).tool_name ?? '';
      if (spec.mcpAfter && tool.startsWith('mcp__') && !tool.startsWith('mcp__hivelane__')) {
        const resp = (input as { tool_response?: unknown; error?: unknown }).tool_response ?? (input as { error?: unknown }).error;
        const note = await spec.mcpAfter(tool, resp).catch(() => null);
        if (note) return { hookSpecificOutput: { hookEventName: input.hook_event_name as 'PostToolUse', additionalContext: note } };
      }
      return {};
    };
    const hookTimeout = 24 * 3600;
    // 훅을 통과한(거절하지 않은) 호출 → 아티팩트 세션의 canUseTool 이 허락할 대상
    const preToolCleared = async (input: HookInput, toolUseId: string | undefined, o: { signal: AbortSignal }): Promise<HookJSONOutput> => {
      const r = await preTool(input, toolUseId, o);
      const dec = (r as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision;
      const id = toolUseId ?? (input as { tool_use_id?: string }).tool_use_id;
      if (dec !== 'deny' && id) gated.add(id);
      return r;
    };
    const hooks: Partial<Record<'PreToolUse' | 'PostToolUse' | 'PostToolUseFailure', HookCallbackMatcher[]>> = {
      PreToolUse: [{ hooks: [preToolCleared], timeout: hookTimeout }],
      PostToolUse: [{ hooks: [postTool], timeout: 30 }],
      PostToolUseFailure: [{ hooks: [postTool], timeout: 30 }],
    };

    const agents: Record<string, AgentDefinition> = {};
    const union = new Set(spec.allowedTools);
    for (const [k, d] of Object.entries(spec.subagents ?? {})) {
      const { roleAgentId: _a, roleName: _b, readOnly: _c, ...def } = d;
      agents[k] = { ...def, background: false };
      for (const t of def.tools ?? []) union.add(t);
    }
    if (Object.keys(agents).length) union.add('Agent');
    union.add('ToolSearch');

    const options: Options = {
      cwd: spec.cwd,
      model: spec.agent.model,
      systemPrompt: { type: 'preset', preset: 'claude_code', append: spec.systemAppend },
      settingSources: spec.settingSources ?? (spec.envMine ? ['user', 'project', 'local'] : ['project', 'local']),
      // 기본은 dontAsk(허용 목록 밖은 거절). claude-artifacts 세션은 default + canUseTool: Claude Code 가 공유된 아티팩트 쓰기에
      // 사람 확인을 요구하면 dontAsk 는 훅이 허락해도 거절한다(실측) → 그 확인을 Hivelane 게이트(카드)를 통과한 호출에만 내주고 나머지는 거절
      ...permissionFor(spec, gated),
      allowedTools: [...union],
      // claude-artifacts 는 내장 Artifact 도구가 목록에 있어야 붙는다(실제 호출은 위 훅이 거절)
      tools: spec.envMine ? undefined : [...union, ...(spec.claudeArtifacts ? ['Artifact'] : [])].filter((t) => !t.startsWith('mcp__')),
      additionalDirectories: spec.additionalDirectories,
      mcpServers: spec.mcpServers,
      // 0단계: Hivelane 이 넘긴 MCP 서버만 쓴다(claude.ai 계정 연결·사용자 MCP 차단). 사용자 MCP 는 조직이 허용한 「내 환경」 팀만
      ...mcpIsolation(spec).options,
      agents: Object.keys(agents).length ? agents : undefined,
      resume: spec.resume ?? undefined,
      maxBudgetUsd: spec.maxBudgetUsd ?? undefined,
      hooks,
      abortController: ac,
      env: { ...process.env, ...spec.env, MCP_TOOL_TIMEOUT: String(24 * 3600 * 1000), CLAUDE_AGENT_SDK_CLIENT_APP: 'hivelane/0.1', ...mcpIsolation(spec).env },
      stderr: (d: string) => { if (d.trim()) log.debug(`claude stderr (${spec.agent.role_key})`, truncate(d.trim(), 400)); },
      spawnClaudeCodeProcess: (o: SpawnOptions): SpawnedProcess => {
        const child = spawn(o.command, o.args, { cwd: o.cwd, env: o.env as NodeJS.ProcessEnv, stdio: ['pipe', 'pipe', 'pipe'] });
        childPid = child.pid ?? null;
        handle.pid = childPid;
        child.stderr?.on('data', (b: Buffer) => { const s = b.toString().trim(); if (s) log.debug(`claude(${spec.agent.role_key})`, truncate(s, 300)); });
        return child as unknown as SpawnedProcess;
      },
    };
    if (this.deps.pathToClaude) options.pathToClaudeCodeExecutable = this.deps.pathToClaude;
    // claude-artifacts: SDK 에 든 CLI 는 이 연결이 404 → 맥에 설치된 claude 로
    if (spec.claudeArtifacts) { const bin = localClaudeBin(); if (bin) options.pathToClaudeCodeExecutable = bin; }

    const agentId = spec.agent.id;
    const key = liveKey(spec);
    const input = openPrompt(spec.prompt);
    let q: Query | null = null;
    let sessionId = spec.resume ?? null;
    let ended = false;
    let endedDone: () => void = () => {};
    const endedP = new Promise<void>((r) => { endedDone = r; });

    /* ----- 뒤에서 도는 작업 ----- */
    const tasks = new Map<string, BgTask>();
    const cmds = new Map<string, string>(); // tool_use_id → 명령
    const taskUse = new Map<string, string>(); // task_id → tool_use_id
    let quietIds = new Set<string>(); // 우리가 끄는 중인 작업
    const bg: BgSession = { agentId, teamId, pid: () => childPid, tasks: () => [...tasks.values()].map((t) => ({ ...t, command: t.command ?? cmds.get(taskUse.get(t.id) ?? '') ?? null })), stop: (id) => stopByUser(id) };
    const killTasks = async (ids: string[]) => {
      if (!ids.length || !q) return;
      const others = [...tasks.keys()].filter((x) => !ids.includes(x));
      quietIds = new Set([...quietIds, ...ids]);
      const limit = (p: Promise<unknown>) => Promise.race([p.catch((e: unknown) => log.warn('작업 끄기 실패', e)), new Promise((r) => setTimeout(r, 3000).unref?.())]);
      await stopWithChildren(childPid, async () => { await Promise.all(ids.map((id) => limit(q!.stopTask(id)))); }, () => ended || ids.every((id) => !tasks.has(id)), () => others.every((id) => tasks.has(id)));
    };
    const stopByUser = async (id: string): Promise<boolean> => {
      const t = bg.tasks().find((x) => x.id === id);
      if (!t) return false;
      await killTasks([id]);
      const ok = ended || !tasks.has(id);
      const what = truncate(redactSecrets(t.command ?? t.description), 200);
      store.addAgentEvent({ agent_id: agentId, team_id: teamId, kind: 'note', body: ok ? st('사용자가 뒤에서 돌던 작업을 끔: {cmd}', { cmd: what }) : st('뒤에서 돌던 작업을 끄지 못함: {cmd}', { cmd: what }) });
      // 작업을 기다리던 턴: 끈 작업은 알림 차례가 오지 않으므로(실측) 알려서 이어 가게 한다
      if (ok && waiting) say(`[플랫폼] 뒤에서 돌던 작업을 사용자가 껐다: ${what}\n다시 켜지 말고 이어서 진행해라. 끝났으면 마무리한다.`);
      return ok;
    };
    let shutting: Promise<void> | null = null;
    let idleClosed = false;
    /** 작업을 끄고 입력을 닫는다. 입력만 닫으면 작업이 끝날 때까지 프로세스가 남고, 그 알림 차례에서 도구가 모두 거절된다(실측) */
    const shut = () => (shutting ??= killTasks([...tasks.keys()]).catch(() => undefined).then(() => input.close()));

    /* ----- 차례 ----- */
    const fresh = (): TurnResult => ({ ok: false, subtype: 'unknown', text: '', costUsd: 0, sessionId, interrupted: false, error: null, contextTokens: 0 });
    let lastText = '';
    let forcedFinish = false;
    let waiting = false; // 결과를 받았지만 작업이 끝나기를 기다리는 중
    let wakeSoon = false; // 완료 알림이 와서 곧 스스로 이어서 답한다
    let absorb: ReturnType<typeof setTimeout> | null = null;
    let late: ReturnType<typeof setTimeout> | null = null;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let nudge: ReturnType<typeof setTimeout> | null = null;
    let finishTimer: ReturnType<typeof setTimeout> | null = null;
    const clearFinish = () => { if (finishTimer) { clearTimeout(finishTimer); finishTimer = null; } };
    let kept = new Set<string>(); // 이 차례가 시작되기 전부터 돌던 작업(지난 일의 개발 서버 등)은 기다리지 않는다
    let notified = false; // 차례 도중 작업이 끝나 알림 차례가 곧 따로 온다
    const lingering = () => tasks.size > 0 && !ended && !shutting && (!!cur?.auto || !!spec.linger?.() || (!!cur?.pushed && [...tasks.keys()].every((id) => kept.has(id))));
    const say = (text: string) => { waiting = false; setPhase(agentId, 'model'); store.updateAgent(agentId, { state: 'busy', current_step: st('생각 중') }); input.push(text); };

    const begin = (s: TurnSpec, h: TurnHandle, o: { auto?: boolean; pushed?: boolean } = {}): Promise<TurnResult> => {
      spec = s; handle = h;
      turnStarted = new Date().toISOString();
      lastText = ''; forcedFinish = false; waiting = false; notified = false; kept = new Set(tasks.keys());
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
      h.q = q; h.pid = childPid;
      // 살려 둘 세션이면 멈춰도 입력을 닫지 않는다(지금 답만 멈추고 뒤에서 도는 작업은 그대로)
      h.closeInput = () => { if (!lingering()) void shut(); };
      h.clearFinish = clearFinish;
      h.flush = () => { if (!waiting) return; const x = spec.injectContext?.(); if (x) say(x); };
      const onAbort = () => { if (cur?.handle === h) ac.abort(); };
      if (h.abort.signal.aborted) ac.abort(); else h.abort.signal.addEventListener('abort', onAbort, { once: true });
      store.updateAgent(agentId, { state: 'busy', current_step: st('생각 중') });
      setPhase(agentId, 'model');
      let resolve!: (r: TurnResult) => void;
      const promise = new Promise<TurnResult>((r) => { resolve = r; });
      cur = { handle: h, result: fresh(), auto: !!o.auto, pushed: !!o.pushed, promise, resolve };
      return promise;
    };
    /** 차례를 끝내고 결과를 돌려준다 */
    const settle = () => {
      const c = cur;
      if (!c) return;
      cur = null; waiting = false;
      if (absorb) { clearTimeout(absorb); absorb = null; }
      clearFinish();
      const { handle: h, result } = c;
      h.clearFinish = null; h.flush = null; h.closeInput = null;
      // 안전장치로 마무리: 받은 최종 답을 결과로(result 가 늦게라도 왔으면 그대로)
      if (forcedFinish && result.subtype !== 'success') { result.ok = true; result.subtype = 'success'; result.error = null; result.text = result.text || lastText; }
      setPhase(agentId, null);
      h.done = true;
      h.releaseAll();
      h.q = null;
      h.pid = null;
      result.interrupted = h.interrupted;
      if (!result.text) result.text = lastText;
      for (const id of new Set([agentId, ...subByType.values()])) store.updateAgent(id, { state: h.pauseRequested ? 'stop' : 'idle', current_step: h.pauseRequested ? st('일시정지') : result.ok ? st('턴 완료') : st('대기') });
      if (result.sessionId) store.updateAgent(agentId, { session_id: result.sessionId });
      c.resolve(result);
      if (!ended) armIdle();
    };
    /** 차례 없이 작업도 모두 끝났으면 세션을 닫는다 */
    const armIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = null;
      if (cur || tasks.size || ended) return;
      idleTimer = setTimeout(() => { idleTimer = null; if (cur || tasks.size || ended) return; idleClosed = true; input.close(); setTimeout(() => { if (!ended && !cur) ac.abort(); }, 5000).unref?.(); }, wakeSoon ? WAKE_MS : this.deps.idleCloseMs ?? 3000);
      idleTimer.unref?.();
    };
    /** 메시지에 대한 결과까지 다 왔다 */
    const turnOver = () => {
      if (!cur) return;
      if (!tasks.size && notified) {
        // 답을 쓰는 사이 작업이 끝났다: 알림 차례가 곧 온다. 입력을 닫으면 그 차례의 도구가 거절되고 답이 덮인다
        notified = false;
        if (cur.auto || spec.linger?.()) { this.lives.set(agentId, live); wakeSoon = true; settle(); return; }
        late = setTimeout(() => { late = null; if (cur && !tasks.size) input.close(); }, ABSORB_MS);
        return;
      }
      if (!tasks.size) { input.close(); return; } // 프로세스가 끝난 뒤 돌려준다(다음 턴이 안전하게 이어 열게)
      if (lingering()) {
        this.lives.set(agentId, live);
        store.addAgentEvent({ agent_id: agentId, team_id: teamId, kind: 'wait', body: st('답변 완료 · 뒤에서 도는 작업 {n}개', { n: tasks.size }) });
        settle();
        return;
      }
      waiting = true;
      store.updateAgent(agentId, { state: 'busy', current_step: st('백그라운드 작업 {n}개 끝나기를 기다림', { n: tasks.size }) });
      setPhase(agentId, 'background', null, tasks.size);
      store.addAgentEvent({ agent_id: agentId, team_id: teamId, kind: 'wait', body: st('백그라운드 작업 {n}개 끝나기를 기다림 — 끝나면 이어서 진행', { n: tasks.size }) });
      handle.flush?.();
    };
    const wake = () => {
      wakeSoon = false;
      const h = new TurnHandle();
      const p = begin(spec, h, { auto: true });
      spec.onWake?.(h, p);
    };
    const live: LiveSession = {
      key, closing: () => ended || !!shutting || idleClosed, sessionId: () => sessionId, settled: () => cur?.promise ?? null,
      turn: (s, h) => {
        // 이미 떠 있는 세션의 지시문은 바꿀 수 없다 → 바뀌었으면 메시지로 전한다
        const changed = s.systemAppend !== append ? `[플랫폼] 지시문이 바뀌었다. 지금부터 아래를 따른다(앞의 것을 대신한다):\n${s.systemAppend}\n\n---\n` : '';
        append = s.systemAppend;
        const p = begin(s, h, { pushed: true });
        input.push(changed + s.prompt);
        return p;
      },
      close: async () => {
        await Promise.race([shut().then(() => endedP), new Promise((r) => setTimeout(r, 8000))]);
        if (!ended) { ac.abort(); await Promise.race([endedP, new Promise((r) => setTimeout(r, 3000))]); }
      },
    };
    let append = spec.systemAppend;

    // 안전장치: 최종 답(end_turn) 뒤 result 가 오지 않으면(CLI 버전 차이·끝나지 않는 작업 등) 그 답으로 턴을 마무리한다.
    // 입력을 닫고, 그래도 프로세스가 끝나지 않으면 2초 뒤 강제 종료(턴이 끝났는데 프로세스가 남지 않게).
    const armFinish = () => {
      clearFinish();
      const h = handle;
      finishTimer = setTimeout(() => {
        finishTimer = null;
        if (h.done || tasks.size > 0) return;
        forcedFinish = true;
        log.warn(`최종 답 뒤 ${FINISH_GRACE_MS / 1000}초 동안 result 없음 → 답으로 턴 마무리 (${spec.agent.role_key}${teamId ? ' · ' + teamId : ''})`);
        store.addAgentEvent({ agent_id: agentId, team_id: teamId, kind: 'wait', body: st('최종 답 뒤 턴 끝 신호가 오지 않아 받은 답으로 마무리함') });
        input.close();
        // SDK 는 첫 result 전엔 CLI 입력을 닫지 않아(훅·MCP 가 있으면) 프로세스가 스스로 끝나지 않는다 → 잠깐 뒤 강제 종료
        setTimeout(() => { if (!h.done) h.abort.abort(); }, 2000).unref?.();
      }, this.deps.finishGraceMs ?? FINISH_GRACE_MS);
      finishTimer.unref?.();
    };

    const onSystem = (m: SDKMessage) => {
      const x = m as unknown as { subtype?: string; tasks?: { task_id: string; description?: string; ambient?: boolean }[]; task_id?: string; tool_use_id?: string; status?: string; ambient?: boolean };
      if (x.subtype === 'init') {
        if (late) { clearTimeout(late); late = null; }
        notified = false;
        // 넣은 메시지의 차례가 따로 시작됐다 → 먼저 끝난 알림 차례의 답은 따로 전한다
        if (absorb && cur) { clearTimeout(absorb); absorb = null; const t = (cur.result.text || lastText).trim(); if (t && t !== '-') spec.onAside?.(t); cur.result.text = ''; lastText = ''; cur.result.subtype = 'unknown'; }
        if (waiting) { waiting = false; setPhase(agentId, 'model'); }
        if (!cur) wake();
      } else if (x.subtype === 'task_started' && x.task_id) {
        if (x.tool_use_id) taskUse.set(x.task_id, x.tool_use_id);
        if (tasks.has(x.task_id)) syncBg(store, agentId, bg);
      } else if (x.subtype === 'task_notification') {
        if (!cur && !x.ambient && x.status !== 'stopped' && x.task_id && !quietIds.has(x.task_id)) { wakeSoon = true; armIdle(); }
        else if (cur && !x.ambient && x.status !== 'stopped' && x.task_id && !quietIds.has(x.task_id)) notified = true;
      } else if (x.subtype === 'background_tasks_changed') {
        const now = (x.tasks ?? []).filter((t) => t && !t.ambient);
        const had = tasks.size;
        for (const id of [...tasks.keys()]) if (!now.some((t) => t.task_id === id)) tasks.delete(id);
        for (const t of now) tasks.set(t.task_id, { id: t.task_id, description: t.description ?? '', command: null, since: tasks.get(t.task_id)?.since ?? new Date().toISOString() });
        if (had || tasks.size) syncBg(store, agentId, bg);
        if (waiting) setPhase(agentId, 'background', null, tasks.size || null);
        if (!tasks.size && had) {
          armIdle();
          // 기다리던 작업이 알림 없이 사라졌으면(밖에서 꺼짐 등) 멈춰 있지 않게 이어 가게 한다
          if (nudge) clearTimeout(nudge);
          nudge = setTimeout(() => { nudge = null; if (waiting && !tasks.size && !ended) say('[플랫폼] 뒤에서 돌던 작업이 모두 끝났거나 멈췄다. 결과를 확인하고 이어서 진행해라.'); }, 10_000);
          nudge.unref?.();
        }
      }
    };

    const turn = () => cur; // 콜백에서 바뀌므로 읽을 때마다 새로 본다
    const first = begin(spec, handle);
    void (async () => {
      try {
        // 맥 앱: SDK 패키지에 실행 파일이 없으니 받아 둔 것을 쓴다(아직이면 받기가 끝날 때까지 이 턴만 기다림 · 화면·기록은 그대로)
        if (!options.pathToClaudeCodeExecutable) {
          const exe = await ensureBin('claude', () => store.updateAgent(agentId, { current_step: st('AI 실행 파일 내려받는 중') }));
          if (exe) options.pathToClaudeCodeExecutable = exe;
        }
        // 입력을 열어 둔 채로 시작한다: 문자열 프롬프트면 SDK 가 첫 결과 뒤 입력을 닫아, 백그라운드 작업(run_in_background) 알림으로
        // 이어진 차례에서 훅(권한 판단)이 답하지 못하고 Claude Code 가 모든 도구를 「The user doesn't want to take this action right now」로
        // 거절했다(실측). 결과가 와도 백그라운드 작업이 남아 있으면 닫지 않고, 다 끝난 뒤의 결과(또는 멈춤·중단)에서 닫는다.
        q = query({ prompt: input.iter, options });
        handle.q = q;
        for await (const m of q) {
          if (m.type === 'system') onSystem(m);
          if (!cur && m.type === 'assistant' && !m.parent_tool_use_id) wake();
          const c = turn();
          if (!c) continue;
          const result = c.result;
          if (m.type === 'assistant' && !m.parent_tool_use_id) {
            for (const b of m.message.content) if (b.type === 'tool_use' && b.name === 'Bash') cmds.set(b.id, String((b.input as { command?: unknown }).command ?? ''));
            if (isFinalAnswer(m)) { result.answered = true; setPhase(agentId, 'finishing'); armFinish(); }
            else { result.answered = false; clearFinish(); }
          } else if (m.type === 'user' && !m.parent_tool_use_id) { result.answered = false; clearFinish(); }
          this.onMessage(m, spec, { toolOwner, agentTaskUse, subByType, subLabel, teamId, result, setLastText: (t) => { lastText = t; } });
          if (result.sessionId) sessionId = result.sessionId;
          if (m.type === 'result') {
            clearFinish();
            if (handle.interrupted || handle.pauseRequested || ac.signal.aborted) {
              if (lingering()) { this.lives.set(agentId, live); settle(); } else void shut();
            } else if (c.pushed && (m as { origin?: { kind?: string } }).origin?.kind === 'task-notification') {
              // 넣은 메시지와 완료 알림이 겹쳤다: 메시지 차례가 따로 오면 기다리고, 안 오면 이 답에 합쳐진 것이다
              absorb = setTimeout(() => { absorb = null; turnOver(); }, ABSORB_MS);
            } else turnOver();
          }
        }
      } catch (e) {
        const c = turn();
        if (c && !forcedFinish) {
          c.result.error = e instanceof Error ? e.message : String(e);
          c.result.subtype = handle.interrupted ? 'interrupted' : 'exception';
          log.warn(`턴 예외 (${spec.agent.role_key}${teamId ? ' · ' + teamId : ''})`, c.result.error);
        } else if (!c && !shutting) log.warn(`살려 둔 세션이 끊김 (${spec.agent.role_key})`, e instanceof Error ? e.message : String(e));
      } finally {
        ended = true;
        input.close();
        for (const t of [idleTimer, nudge, late]) if (t) clearTimeout(t);
        tasks.clear();
        syncBg(store, agentId, null);
        if (this.lives.get(agentId) === live) this.lives.delete(agentId);
        settle();
        endedDone();
      }
    })();
    return first;
  }

  private onMessage(m: SDKMessage, spec: TurnSpec, c: {
    toolOwner: Map<string, string>; agentTaskUse: Map<string, string>; subByType: Map<string, string>; subLabel: Map<string, string>;
    teamId: string | null; result: TurnResult; setLastText: (t: string) => void;
  }): void {
    const { store } = this.deps;
    const pmLabel = spec.label ?? spec.agent.role_name;
    if (m.type === 'rate_limit_event') { this.deps.onRateLimit?.(); return; }
    if (m.type === 'system' && m.subtype === 'init') {
      c.result.sessionId = m.session_id;
      store.updateAgent(spec.agent.id, { session_id: m.session_id });
      return;
    }
    if (m.type === 'assistant') {
      if (m.error === 'authentication_failed') c.result.authFailed = true;
      const parent = m.parent_tool_use_id;
      const subType = parent ? c.agentTaskUse.get(parent) : undefined;
      const owner = (subType && c.subByType.get(subType)) || spec.agent.id;
      if (!parent) {
        // 지금 맥락 크기 = 메인 스레드 마지막 응답의 입력 토큰(캐시 포함). result.usage 는 턴 안 모든 호출의 합이라 쓰지 않는다.
        const u = m.message.usage as { input_tokens?: number; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null } | undefined;
        if (u) c.result.contextTokens = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
      }
      for (const b of m.message.content) {
        if (b.type === 'text' && b.text.trim()) {
          store.addAgentEvent({ agent_id: owner, team_id: c.teamId, kind: 'text', body: b.text });
          if (!parent) c.setLastText(b.text);
        } else if (b.type === 'thinking' && 'thinking' in b && typeof b.thinking === 'string' && b.thinking.trim()) {
          store.addAgentEvent({ agent_id: owner, team_id: c.teamId, kind: 'think', body: truncate(b.thinking, 2000) });
        } else if (b.type === 'tool_use') {
          c.toolOwner.set(b.id, owner);
          const input = b.input as Record<string, unknown>;
          const cmd = b.name === 'Bash' ? String(input.command ?? '') : (input.file_path as string | undefined) ?? (input.pattern as string | undefined) ?? (b.name === 'Agent' || b.name === 'Task' ? (input.subagent_type as string | undefined) : undefined) ?? null;
          store.startRun({ agent_id: owner, team_id: c.teamId, tool_use_id: b.id, tool: b.name, command: cmd ? truncate(cmd, 2000) : null });
          store.addAgentEvent({ agent_id: owner, team_id: c.teamId, kind: 'tool_use', name: b.name, body: describeTool(b.name, input) + ((d) => (d ? `\n$ ${d}` : ''))(stepDetail(b.name, input)) });
          if ((b.name === 'Agent' || b.name === 'Task') && typeof input.subagent_type === 'string') {
            c.agentTaskUse.set(b.id, input.subagent_type);
            const subId = c.subByType.get(input.subagent_type);
            const label = c.subLabel.get(input.subagent_type) ?? input.subagent_type;
            if (subId) store.updateAgent(subId, { state: 'busy', current_step: truncate(String(input.description ?? st('작업 시작')), 80) });
            if (c.teamId) store.addMessage({ team_id: c.teamId, from_label: pmLabel, to_label: label, kind: 'handoff', body: String(input.prompt ?? input.description ?? '') });
          }
        }
      }
      return;
    }
    if (m.type === 'user' && m.parent_tool_use_id) {
      // 서브에이전트 안쪽 도구 결과: 그 서브에이전트 기록으로만 남긴다
      const sub = c.agentTaskUse.get(m.parent_tool_use_id);
      const owner = (sub && c.subByType.get(sub)) || spec.agent.id;
      const content = m.message.content;
      if (Array.isArray(content)) for (const b of content) {
        if (typeof b === 'object' && b && (b as { type?: string }).type === 'tool_result') {
          const tr = b as { content?: unknown; is_error?: boolean };
          store.addAgentEvent({ agent_id: owner, team_id: c.teamId, kind: tr.is_error ? 'tool_error' : 'tool_result', body: truncate(toolResultText(tr.content), 2000) });
        }
      }
      return;
    }
    if (m.type === 'user' && !m.parent_tool_use_id) {
      const content = m.message.content;
      if (!Array.isArray(content)) return;
      for (const b of content) {
        if (typeof b !== 'object' || b === null || (b as { type?: string }).type !== 'tool_result') continue;
        const tr = b as { tool_use_id: string; content?: unknown; is_error?: boolean };
        const sub = c.agentTaskUse.get(tr.tool_use_id);
        const raw = toolResultText(tr.content);
        const text = sub ? cleanSubagentText(raw) : raw;
        const owner = c.toolOwner.get(tr.tool_use_id) ?? spec.agent.id;
        store.addAgentEvent({ agent_id: owner, team_id: c.teamId, kind: tr.is_error ? 'tool_error' : 'tool_result', body: truncate(text, 4000) });
        if (sub) {
          const subId = c.subByType.get(sub);
          const label = c.subLabel.get(sub) ?? sub;
          if (subId) store.updateAgent(subId, { state: 'idle', current_step: tr.is_error ? st('실패로 끝남') : st('보고 완료') });
          if (c.teamId) store.addMessage({ team_id: c.teamId, from_label: label, to_label: pmLabel, kind: 'report', body: truncate(text, 6000) });
        }
      }
      return;
    }
    if (m.type === 'result') {
      c.result.subtype = m.subtype;
      c.result.ok = m.subtype === 'success' && !m.is_error;
      // total_cost_usd 는 세션 누적액 — 이번 턴에 새로 쓴 돈(증분)만 더한다(예전엔 누적액을 통째로 더해 비용이 부풀었다)
      const sessionTotal = m.total_cost_usd ?? 0;
      // 한 턴에 결과가 여러 번 올 수 있다(백그라운드 작업 알림으로 이어진 차례) → 턴 비용은 합
      const delta = store.costDelta(spec.agent.id, m.session_id ?? null, sessionTotal);
      c.result.costUsd += delta;
      c.result.sessionId = m.session_id;
      if (m.subtype === 'success') c.result.text = m.result;
      else c.result.error = m.subtype === 'error_max_budget_usd' ? st('예산 상한에 도달했습니다') : st('실행 오류: {code}', { code: m.subtype });
      const u = m.usage as { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
      const billedIn = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
      store.addAgentUsage(spec.agent.id, { cost: delta, inTok: billedIn, outTok: u.output_tokens ?? 0, context: c.result.contextTokens });
      if (c.teamId) store.addTeamCost(c.teamId, delta);
      store.addAgentEvent({ agent_id: spec.agent.id, team_id: c.teamId, kind: 'result', body: `${c.result.ok ? st('턴 완료') : c.result.error ?? m.subtype} · $${delta.toFixed(3)} (${st('누적')} $${sessionTotal.toFixed(3)}) · ${st('{n}턴', { n: m.num_turns })}` });
    }
  }
}

/** 서브에이전트 결과에 SDK 가 붙이는 틀(머리말·도구 목록·사용량)을 걷어 내고 보고 본문만 남긴다. */
export function cleanSubagentText(t: string): string {
  let s = t.replace(/<tools-used-before-summary>[\s\S]*?<\/tools-used-before-summary>/g, '');
  const head = s.indexOf('[Subagent hand-back]');
  if (head >= 0) {
    const follows = s.indexOf('The report follows:', head);
    s = follows >= 0 ? s.slice(follows + 'The report follows:'.length) : s.slice(head);
  }
  s = s.replace(/\n?agentId:\s*\S+\s*/g, '\n').replace(/<usage>[\s\S]*?<\/usage>/g, '');
  const lines = s.split('\n');
  const indented = lines.filter((l) => l.trim()).every((l) => l.startsWith('  '));
  return (indented ? lines.map((l) => l.slice(2)) : lines).join('\n').trim();
}

function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((x) => (typeof x === 'object' && x && 'text' in x ? String((x as { text: unknown }).text) : '')).join('\n');
  return '';
}
