/**
 * Codex(OpenAI) 계정·실행.
 * - 계정마다 CODEX_HOME 폴더를 따로 둔다(로그인·대화 기록이 그 안에 있음). 이 맥 기본은 ~/.codex.
 * - 로그인: `codex login --device-auth`(링크 + 일회용 코드) 또는 API 키(`codex login --with-api-key`).
 * - 사용량: `codex app-server` 의 account/rateLimits/read(5시간·주간 %).
 * - 실행: @openai/codex-sdk 로 한 턴. 역할 도구에 따라 샌드박스(read-only / workspace-write)·작업 폴더를 제한하고 네트워크는 끈다.
 */
import { VERSION } from '../version.ts';
import { st } from '../i18n.ts';
import { spawn, type ChildProcess } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AuthLoginView, LoginInfo, ToolPreset, UsageView, UsageWindow } from '../../shared/types.ts';
import { logger } from '../log.ts';
import { binPath, bins, ensureBin } from '../binaries.ts';
import { findCodex } from '../imagegen.ts';
import type { Store } from '../store.ts';
import { truncate } from '../util.ts';
import { stripAnsi } from '../po/auth.ts';
import type { TurnHandle, TurnResult, TurnSpec } from './runner.ts';

const log = logger('codex');

/** 설치된 codex CLI(js 진입점). node 로 띄운다. 없으면 null */
export function codexJs(): string | null {
  try {
    const p = createRequire(import.meta.url).resolve('@openai/codex/bin/codex.js');
    return existsSync(p) ? p : null;
  } catch { return null; }
}

function cliEnv(env?: Record<string, string>): NodeJS.ProcessEnv {
  return { ...process.env, ...env, NO_COLOR: '1' };
}

/** 쓸 codex 실행 파일(받지는 않음): 설치된 패키지·받아 둔 것 → 이 맥에 설치된 codex(ChatGPT 앱·Homebrew 등) */
export function codexExe(): string | null { return binPath('codex') ?? findCodex(); }
/** 없으면 받고 나서(맥 앱 · 사람이 로그인하거나 Codex 팀이 일할 때만) */
async function needCodex(onWait?: () => void): Promise<string | null> { return codexExe() ?? ensureBin('codex', onWait); }

function spawnCodex(args: string[], env?: Record<string, string>, exe: string | null = codexExe()): ChildProcess {
  // 실행 파일을 바로(맥 앱은 ~/.hivelane/bin 에 받아 둔 것) — 없으면 예전처럼 node 로 런처(js)를
  if (exe) return spawn(exe, args, { cwd: tmpdir(), stdio: ['pipe', 'pipe', 'pipe'], env: cliEnv(env) });
  const js = codexJs();
  if (!js) throw new Error(st('Codex 가 설치돼 있지 않습니다(npm install 로 @openai/codex-sdk 설치)'));
  return spawn(process.execPath, [js, ...args], { cwd: tmpdir(), stdio: ['pipe', 'pipe', 'pipe'], env: cliEnv(env) });
}

/** codex app-server 에 JSON-RPC 몇 개를 보내고 답을 모은다. */
async function appServer(env: Record<string, string> | undefined, calls: { method: string; params?: unknown }[], timeoutMs = 20_000): Promise<Record<string, { result?: unknown; error?: { message?: string } }>> {
  // 사용량 읽기만으로는 받지 않는다(첫 실행에 Codex 를 받지 않게) — 없으면 「아직 없음」
  const exe = codexExe();
  if (!exe && bins()) throw new Error(st('Codex 실행 파일이 아직 없습니다(로그인하거나 이미지 생성을 켜면 내려받습니다)'));
  const p = spawnCodex(['app-server'], env, exe);
  const out: Record<string, { result?: unknown; error?: { message?: string } }> = {};
  return new Promise((resolve, reject) => {
    let buf = '';
    const done = () => { clearTimeout(t); p.kill(); resolve(out); };
    const t = setTimeout(() => { p.kill(); Object.keys(out).length ? resolve(out) : reject(new Error(st('Codex 응답이 없습니다'))); }, timeoutMs);
    p.on('error', (e) => { clearTimeout(t); reject(e); });
    p.stdout!.on('data', (d: Buffer) => {
      buf += d.toString();
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let m: { id?: number; result?: unknown; error?: { message?: string } };
        try { m = JSON.parse(line); } catch { continue; }
        if (m.id === 0) {
          p.stdin!.write(JSON.stringify({ method: 'initialized' }) + '\n');
          calls.forEach((c, k) => p.stdin!.write(JSON.stringify({ id: k + 1, method: c.method, params: c.params }) + '\n'));
        } else if (typeof m.id === 'number' && calls[m.id - 1]) {
          out[calls[m.id - 1]!.method] = { result: m.result, error: m.error };
          if (Object.keys(out).length === calls.length) done();
        }
      }
    });
    p.stdin!.write(JSON.stringify({ id: 0, method: 'initialize', params: { clientInfo: { name: 'hivelane', version: VERSION } } }) + '\n');
  });
}

type RlWindow = { usedPercent?: number; windowDurationMins?: number; resetsAt?: number | null } | null | undefined;
type RlRead = { rateLimits?: { primary?: RlWindow; secondary?: RlWindow; planType?: string | null } };
type AcctRead = { account?: { type?: string; email?: string | null; planType?: string | null } | null };

function windowLabel(mins: number | undefined, fallback: string): string {
  if (!mins) return st(fallback);
  if (mins <= 360) return st('{n}시간', { n: Math.round(mins / 60) });
  if (mins >= 10_000) return st('주간');
  return st('{n}일', { n: Math.round(mins / 1440) });
}

/** app-server 답 → 화면 사용량(테스트용으로 따로 둔다) */
export function codexUsageView(rl: RlRead | undefined, acct: AcctRead | undefined, error: string | null): UsageView {
  const a = acct?.account ?? null;
  const login: LoginInfo = { loggedIn: !!a, method: a?.type === 'apiKey' ? st('API 키') : a?.type ?? null, expiresAt: null, email: a?.email ?? null };
  const windows: UsageWindow[] = [];
  const add = (key: string, w: RlWindow, fb: string) => {
    if (w && typeof w.usedPercent === 'number') windows.push({ key, label: windowLabel(w.windowDurationMins, fb), pct: w.usedPercent, resets_at: w.resetsAt ? new Date(w.resetsAt * 1000).toISOString() : null });
  };
  add('primary', rl?.rateLimits?.primary, '5시간');
  add('secondary', rl?.rateLimits?.secondary, '주간');
  return { available: windows.length > 0, plan: rl?.rateLimits?.planType ?? a?.planType ?? null, windows, takenAt: new Date().toISOString(), error, login };
}

/** Codex 계정 사용량(PlanUsage 와 같은 모양: last · refresh) */
export class CodexUsage {
  last: UsageView = { available: false, plan: null, windows: [], takenAt: null, error: null };
  private running: Promise<void> | null = null;
  constructor(private opts: { env?: Record<string, string>; onChange: () => void }) {}

  refresh(): Promise<void> {
    this.running ??= (async () => {
      try {
        const r = await appServer(this.opts.env, [{ method: 'account/read', params: {} }, { method: 'account/rateLimits/read' }]);
        const acct = r['account/read']?.result as AcctRead | undefined;
        const rl = r['account/rateLimits/read']?.result as RlRead | undefined;
        this.last = codexUsageView(rl, acct, null);
        // 계정 정보를 못 읽은 것은 로그아웃이 아니다
        if (!acct && this.last.login) this.last.login.error = r['account/read']?.error?.message ?? st('Codex 응답이 없습니다');
      } catch (e) {
        this.last = { ...this.last, takenAt: new Date().toISOString(), error: e instanceof Error ? e.message : String(e), login: this.last.login ?? { loggedIn: false, method: null, expiresAt: null, email: null } };
      } finally {
        this.running = null;
        this.opts.onChange();
      }
    })();
    return this.running;
  }
}

/** 기기 코드 로그인 출력에서 일회용 코드(예: 1BNE-8VFV2) */
export function findDeviceCode(out: string): string | null {
  const m = stripAnsi(out).match(/\b([A-Z0-9]{4}-[A-Z0-9]{4,6})\b/);
  return m ? m[1]! : null;
}

/**
 * 로그인을 임시 폴더에서 하고, 성공했을 때만 auth.json 을 옮긴다.
 * codex login 은 시작하자마자 있던 auth.json 을 지워서, 취소·시간 초과만 해도 기존 로그인이 풀린다(실측 0.172).
 * 키체인에 저장하게 설정한 경우는 파일을 옮겨도 소용없어 원래 폴더에서 바로 한다(null).
 */
export function stageCodexLogin(env?: Record<string, string>): { env: Record<string, string>; commit: () => boolean; clean: () => void } | null {
  const home = env?.CODEX_HOME ?? process.env.CODEX_HOME ?? join(homedir(), '.codex');
  mkdirSync(home, { recursive: true });
  const conf = join(home, 'config.toml');
  if (existsSync(conf) && /^\s*cli_auth_credentials_store\s*=\s*["'](keyring|auto)["']/m.test(readFileSync(conf, 'utf8'))) return null;
  // 서버가 로그인 중에 꺼져 남은 폴더 정리(같은 계정의 로그인은 한 번에 하나)
  for (const n of readdirSync(home)) if (n.startsWith('.hl-login-')) rmSync(join(home, n), { recursive: true, force: true });
  const dir = mkdtempSync(join(home, '.hl-login-'));
  if (existsSync(conf)) cpSync(conf, join(dir, 'config.toml'));
  return {
    env: { ...env, CODEX_HOME: dir },
    commit: () => {
      const got = join(dir, 'auth.json');
      if (!existsSync(got)) return false;
      const to = join(home, 'auth.json');
      renameSync(got, existsSync(to) ? realpathSync(to) : to);
      return true;
    },
    clean: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** `codex login --device-auth` 을 대신 띄워 링크와 일회용 코드를 보여 준다(AuthLogin 과 같은 모양). */
export class CodexLogin {
  view: AuthLoginView = { phase: 'idle', url: null, output: '', startedAt: null, error: null };
  private child: ChildProcess | null = null;
  private timer: NodeJS.Timeout | null = null;
  constructor(private opts: { env?: Record<string, string>; onDone: () => void; /** 시험용 실행 파일 */ bin?: string }) {}

  private fetching = false;
  start(_o: { quiet?: boolean } = {}): AuthLoginView {
    if (this.child || this.fetching) return this.view;
    // 맥 앱: codex 를 아직 안 받았으면 먼저 받고(진행은 상단 표시) 이어서 로그인
    if (!this.opts.bin && !codexExe() && bins()) {
      this.fetching = true;
      this.view = { phase: 'waiting', url: null, output: st('Codex 실행 파일을 내려받는 중입니다…'), startedAt: new Date().toISOString(), error: null, userCode: null };
      void needCodex().then(
        () => { this.fetching = false; this.start(); this.opts.onDone(); },
        (e: unknown) => { this.fetching = false; this.view = { ...this.view, phase: 'failed', error: e instanceof Error ? e.message : String(e) }; this.opts.onDone(); },
      );
      return this.view;
    }
    const stage = stageCodexLogin(this.opts.env);
    const child = spawnCodex(['login', '--device-auth'], stage?.env ?? this.opts.env, this.opts.bin ?? codexExe());
    this.child = child;
    this.view = { phase: 'waiting', url: null, output: '', startedAt: new Date().toISOString(), error: null, userCode: null };
    const add = (b: Buffer) => {
      if (this.child !== child) return;
      this.view.output = (this.view.output + stripAnsi(b.toString())).slice(-4000);
      this.view.url ??= stripAnsi(this.view.output).match(/https:\/\/\S+/)?.[0] ?? null;
      this.view.userCode ??= findDeviceCode(this.view.output);
    };
    child.stdout?.on('data', add);
    child.stderr?.on('data', add);
    child.on('error', (e) => { stage?.clean(); this.finish(child, 'failed', e.message); });
    child.on('exit', (code) => {
      let err = code === 0 ? null : st('로그인이 끝나지 않았습니다(종료 코드 {code})', { code: code ?? st('신호') });
      // 취소한 뒤 늦게 끝난 것은 옮기지 않는다
      try { if (!err && this.child === child && stage && !stage.commit()) err = st('로그인 정보를 찾지 못했습니다'); } catch (e) { err = e instanceof Error ? e.message : String(e); }
      stage?.clean();
      this.finish(child, err ? 'failed' : 'done', err);
    });
    this.timer = setTimeout(() => this.cancel(st('15분 안에 끝나지 않아 멈췄습니다')), 900_000);
    return this.view;
  }

  /** Codex 는 코드를 붙여 넣지 않는다(브라우저에 일회용 코드를 넣음). API 키 로그인은 apiKey() */
  code(_code?: string): AuthLoginView { throw new Error(st('Codex 로그인은 브라우저에 일회용 코드를 넣습니다. API 키는 「API 키로 로그인」을 쓰세요')); }

  async apiKey(key: string): Promise<AuthLoginView> {
    this.cancel(st('API 키로 로그인합니다'));
    const exe = this.opts.bin ?? await needCodex();
    const stage = stageCodexLogin(this.opts.env);
    const p = spawnCodex(['login', '--with-api-key'], stage?.env ?? this.opts.env, exe);
    const out: string[] = [];
    p.stdout?.on('data', (b: Buffer) => out.push(b.toString()));
    p.stderr?.on('data', (b: Buffer) => out.push(b.toString()));
    p.stdin!.end(`${key.trim()}\n`);
    let code = await new Promise<number | null>((r) => { p.on('exit', r); p.on('error', () => r(-1)); });
    try { if (code === 0 && stage && !stage.commit()) code = -1; } finally { stage?.clean(); }
    this.view = { phase: code === 0 ? 'done' : 'failed', url: null, output: truncate(stripAnsi(out.join('')).split(key.trim()).join('••••'), 2000), startedAt: new Date().toISOString(), error: code === 0 ? null : st('API 키 로그인에 실패했습니다') };
    this.opts.onDone();
    return this.view;
  }

  cancel(reason = st('취소했습니다')): AuthLoginView {
    if (this.child) { const c = this.child; c.kill('SIGTERM'); this.finish(c, 'failed', reason); }
    return this.view;
  }

  private finish(child: ChildProcess, phase: 'done' | 'failed', error: string | null): void {
    if (this.child !== child) return;
    this.child = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.view = { ...this.view, phase, error };
    this.opts.onDone();
  }
}

/** 역할 도구 → Codex 샌드박스. 읽기는 read-only, 검증·쓰기는 작업 폴더만 쓰기 가능(네트워크 끔) */
export function codexSandbox(tools: ToolPreset): 'read-only' | 'workspace-write' {
  return tools === 'read' || tools === 'pm' ? 'read-only' : 'workspace-write';
}

const SANDBOX_NOTE: Record<'read-only' | 'workspace-write', string> = {
  'read-only': '이 실행은 읽기 전용 샌드박스다. 파일을 고치지 말고 읽고 조사해 결과만 답한다.',
  'workspace-write': '이 실행은 작업 폴더 안에서만 쓸 수 있는 샌드박스다(네트워크 없음). 작업 폴더 밖은 고치지 않는다.',
};

export interface CodexTurnSpec extends TurnSpec { toolPreset: ToolPreset }

/** Codex 한 턴. 진행(명령·파일 변경·답)은 Claude 턴과 같은 기록(agent events·runs)으로 남긴다. */
export async function runCodexTurn(store: Store, spec: CodexTurnSpec, handle: TurnHandle): Promise<TurnResult> {
  const teamId = spec.team?.id ?? null;
  const agentId = spec.agent.id;
  const result: TurnResult = { ok: false, subtype: 'unknown', text: '', costUsd: 0, sessionId: spec.resume ?? null, interrupted: false, error: null, contextTokens: 0 };
  const sandbox = codexSandbox(spec.toolPreset);
  const verifyNote = spec.toolPreset === 'verify' ? '\n검증 역할이다. 테스트·검사를 돌리고 결과를 보고하되 소스 파일은 고치지 않는다.' : '';
  const prompt = spec.resume ? spec.prompt : `${spec.systemAppend}\n\n${SANDBOX_NOTE[sandbox]}${verifyNote}\n\n---\n\n${spec.prompt}`;
  store.updateAgent(agentId, { state: 'busy', current_step: st('Codex 생각 중') });
  handle.codex = true;
  try {
    const { Codex } = await import('@openai/codex-sdk');
    const exe = await needCodex(() => store.updateAgent(agentId, { current_step: st('AI 실행 파일 내려받는 중') }));
    const codex = new Codex({ ...(exe ? { codexPathOverride: exe } : {}), env: { ...(process.env as Record<string, string>), ...spec.env } });
    const extra = (spec.writableRoots ?? []).filter((d) => d !== spec.cwd);
    const opts = {
      workingDirectory: spec.cwd, sandboxMode: sandbox, approvalPolicy: 'never' as const, skipGitRepoCheck: true,
      networkAccessEnabled: false, webSearchMode: 'disabled' as const,
      additionalDirectories: sandbox === 'workspace-write' && extra.length ? extra : undefined,
    };
    const thread = spec.resume ? codex.resumeThread(spec.resume, opts) : codex.startThread(opts);
    const { events } = await thread.runStreamed(prompt, { signal: handle.abort.signal });
    for await (const ev of events) {
      if (ev.type === 'thread.started') { result.sessionId = ev.thread_id; store.updateAgent(agentId, { session_id: ev.thread_id }); continue; }
      if (ev.type === 'turn.completed') {
        result.ok = true; result.subtype = 'success';
        const u = ev.usage;
        result.contextTokens = u.input_tokens;
        store.addAgentUsage(agentId, { cost: 0, inTok: u.input_tokens, outTok: u.output_tokens, context: u.input_tokens });
        continue;
      }
      if (ev.type === 'turn.failed') { result.subtype = 'error'; result.error = ev.error.message; continue; }
      if (ev.type === 'error') { result.subtype = 'error'; result.error = ev.message; continue; }
      if (ev.type !== 'item.started' && ev.type !== 'item.completed') continue;
      const it = ev.item;
      if (it.type === 'command_execution') {
        if (ev.type === 'item.started') {
          store.startRun({ agent_id: agentId, team_id: teamId, tool_use_id: it.id, tool: 'Bash', command: truncate(it.command, 2000) });
          store.addAgentEvent({ agent_id: agentId, team_id: teamId, kind: 'tool_use', name: 'Bash', body: `${st('명령 실행')}\n$ ${truncate(it.command, 1500)}` });
          store.updateAgent(agentId, { current_step: st('명령: {cmd}', { cmd: truncate(it.command, 60) }) });
        } else {
          const bad = it.status === 'failed' || (it.exit_code ?? 0) !== 0;
          store.endRun(it.id, bad ? 'error' : 'ok');
          store.addAgentEvent({ agent_id: agentId, team_id: teamId, kind: bad ? 'tool_error' : 'tool_result', body: truncate(it.aggregated_output || st('(종료 코드 {code})', { code: String(it.exit_code ?? '-') }), 2000) });
        }
      } else if (it.type === 'file_change' && ev.type === 'item.completed') {
        store.addAgentEvent({ agent_id: agentId, team_id: teamId, kind: it.status === 'failed' ? 'tool_error' : 'tool_use', name: 'Edit', body: ((v) => (it.status === 'failed' ? st('파일 변경 실패: {files}', v) : st('파일 변경: {files}', v)))({ files: it.changes.map((c) => `${c.kind} ${c.path}`).join(', ') }) });
      } else if (it.type === 'agent_message' && ev.type === 'item.completed' && it.text.trim()) {
        store.addAgentEvent({ agent_id: agentId, team_id: teamId, kind: 'text', body: it.text });
        result.text = it.text;
      } else if (it.type === 'reasoning' && ev.type === 'item.completed' && it.text.trim()) {
        store.addAgentEvent({ agent_id: agentId, team_id: teamId, kind: 'think', body: truncate(it.text, 2000) });
      } else if (it.type === 'error' && ev.type === 'item.completed') {
        store.addAgentEvent({ agent_id: agentId, team_id: teamId, kind: 'tool_error', body: truncate(it.message, 1000) });
      }
    }
  } catch (e) {
    result.error = e instanceof Error ? e.message : String(e);
    result.subtype = handle.interrupted ? 'interrupted' : 'exception';
    log.warn(`Codex 턴 예외 (${spec.agent.role_key}${teamId ? ' · ' + teamId : ''})`, result.error);
  } finally {
    handle.done = true;
    handle.releaseAll();
  }
  result.interrupted = handle.interrupted;
  store.addAgentEvent({ agent_id: agentId, team_id: teamId, kind: 'result', body: `${result.ok ? st('턴 완료') : result.error ?? result.subtype} · Codex` });
  store.updateAgent(agentId, { state: handle.pauseRequested ? 'stop' : 'idle', current_step: handle.pauseRequested ? st('일시정지') : result.ok ? st('턴 완료') : st('대기') });
  if (result.sessionId) store.updateAgent(agentId, { session_id: result.sessionId });
  return result;
}
