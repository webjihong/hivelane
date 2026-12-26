/**
 * 터미널 — 맥의 실제 셸(node-pty)을 화면(xterm.js)에 WebSocket 으로 잇는다.
 * - 그룹 = 이름 + 시작 폴더. 설정 저장소(settings 의 'terminal_groups')에 남는다. 그룹의 「+ 터미널」은 그 폴더에서 시작한다.
 * - 터미널은 서버가 들고 있어 화면을 닫았다 열어도 이어진다(최근 출력 보관 → 다시 붙으면 먼저 보낸다).
 * - tmux 가 있으면(2차) 셸을 Hivelane 전용 tmux 서버(-L hivelane)의 세션 안에서 돌린다.
 *   서버(Hivelane)가 다시 시작해도 tmux 세션은 살아 있고, 다시 뜨면 목록('terminal_sessions')으로 되찾아 다시 붙는다.
 *   tmux 가 없으면 1차처럼 서버가 셸을 직접 들고 있고, 서버가 다시 시작하면 꺼진다.
 * - 원격(휴대폰)도 주인 계정이면 쓸 수 있다 — 접속 확인은 HTTP 와 같은 규칙(server/http/termws.ts).
 */
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { TerminalGroup, TerminalKind, TerminalPreset, TerminalSnippet, TerminalsView, TerminalView } from '../shared/types.ts';
import { batchArgs, isReadOnlyCommand, parseForward, parseTarget, remoteListCommand, parseFindList, parseLsList, runCapture, shQuote, sshArgs, type RemoteEntry } from './ssh.ts';
import { logger } from './log.ts';
import type { Store } from './store.ts';

const log = logger('terminal');
/** 다시 붙을 때 보내 줄 최근 출력(터미널마다) */
const KEEP = 256 * 1024;
const KV = 'terminal_groups';
/** tmux 로 살아 있는 터미널의 이름·그룹 등(서버가 다시 뜨면 이걸로 되찾는다) */
const KV_SESSIONS = 'terminal_sessions';
const KV_SNIPPETS = 'terminal_snippets';
/** 빠른 연결로 연 터미널이 들어가는 그룹 */
export const QUICK_GROUP = 'tg-quick';

/** node-pty 의 필요한 모양만(테스트에서 가짜를 넣을 수 있게) */
export interface Pty {
  pid: number;
  onData(fn: (d: string) => void): unknown;
  onExit(fn: (e: { exitCode: number; signal?: number }) => void): unknown;
  write(d: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
}
export type SpawnPty = (shell: string, args: string[], opts: { cwd: string; env: Record<string, string>; cols: number; rows: number; name: string }) => Pty;

/** tmux 명령 실행기(테스트에서 가짜를 넣을 수 있게) */
export interface Tmux {
  bin: string;
  /** -L <소켓> -f <설정> 이 붙은 인자 */
  base: string[];
  run(args: string[], env?: Record<string, string>): { ok: boolean; out: string };
}

interface Live {
  view: TerminalView;
  pty: Pty | null;
  buf: string;
  subs: Set<(m: TermMessage) => void>;
  /** tmux 세션으로 도는가(서버가 다시 떠도 산다) */
  tmux: boolean;
  /** tmux 없이 띄울 실행 인자(로컬 셸이면 null) */
  argv: string[] | null;
  /** SSH 키 파일(파일 창·AI 점검이 같은 키로 붙는다) */
  identity?: string;
}
type SavedSession = Pick<TerminalView, 'id' | 'groupId' | 'seq' | 'name' | 'cwd' | 'createdAt' | 'cols' | 'rows' | 'presetId' | 'kind' | 'target' | 'forward'> & { identity?: string };
export type TermMessage = { t: 'o'; d: string } | { t: 'x'; code: number };

/** 화면에 보낼 오류 — key 는 한국어 원문(서버 번역 st 의 키), vars 는 {이름} 자리 값 */
export class TermError extends Error {
  constructor(readonly key: string, readonly status: 400 | 404 | 503 = 400, readonly vars?: Record<string, string>) {
    super(vars ? key.replace(/\{(\w+)\}/g, (m, k: string) => vars[k] ?? m) : key);
  }
}

/** 셸에 넘길 환경: 서버 전용 값(앱 안 Node 표시·우리 설정)은 뺀다 — 터미널에서 띄운 Electron 앱·node 가 엉뚱하게 돌지 않게 */
export function shellEnv(src: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(src)) {
    if (v == null) continue;
    if (k === 'ELECTRON_RUN_AS_NODE' || k === 'NODE_ENV' || k.startsWith('HIVELANE_') || k === 'VITEST' || k.startsWith('npm_') || k === 'TMUX' || k === 'TMUX_PANE') continue;
    out[k] = v;
  }
  out.TERM = 'xterm-256color';
  out.COLORTERM = 'truecolor';
  out.TERM_PROGRAM = 'Hivelane';
  if (!out.LANG) out.LANG = 'en_US.UTF-8';
  if (!out.HOME) out.HOME = homedir();
  return out;
}

/** 시작 폴더 확인: 비면 홈, ~ 는 홈으로, 없는 폴더는 거절 */
export function normalizeCwd(cwd: string | null | undefined): string {
  const raw = (cwd ?? '').trim();
  if (!raw) return homedir();
  const p = resolve(raw.replace(/^~(?=$|\/)/, homedir()));
  if (!existsSync(p) || !statSync(p).isDirectory()) throw new TermError('폴더가 없습니다: {path}', 400, { path: p });
  return p;
}

/** Hivelane 전용 tmux 설정: 상태 줄 숨김(화면은 우리 것), 마우스로 스크롤, 넉넉한 기록, 키 지연 없음 */
export const TMUX_CONF = [
  'set -g status off',
  'set -g mouse on',
  // 마우스로 끌거나 두 번 눌러 고른 글을 화면(xterm)으로 OSC 52 로 보낸다 → 화면이 클립보드에 넣고 「복사되었습니다」
  'set -g set-clipboard on',
  "set -as terminal-features 'xterm*:clipboard'",
  // 오른쪽 클릭은 화면이 처리(복사·붙여넣기) — tmux 메뉴를 띄우지 않음
  'unbind -n MouseDown3Pane',
  'set -g history-limit 20000',
  'set -g default-terminal "xterm-256color"',
  'set -ga terminal-overrides ",xterm-256color:Tc"',
  'set -sg escape-time 0',
  'set -g destroy-unattached off',
  'set -g exit-empty on',
  'setw -g aggressive-resize on',
  'set -g window-size latest',
  '',
].join('\n');

/** 맥에서 tmux 찾기(launchd 로 뜬 서버는 PATH 가 짧아 흔한 위치도 본다). 없으면 null */
export function findTmux(): string | null {
  for (const p of ['/opt/homebrew/bin/tmux', '/usr/local/bin/tmux', '/usr/bin/tmux']) if (existsSync(p)) return p;
  try { const p = execFileSync('/bin/sh', ['-c', 'command -v tmux'], { encoding: 'utf8', timeout: 3000 }).trim(); return p || null; } catch { return null; }
}

/** 실제 tmux 실행기. socket 은 Hivelane 전용(-L) — 사용자가 쓰는 tmux 와 섞이지 않는다 */
export function realTmux(bin: string, home: string, socket = 'hivelane'): Tmux {
  mkdirSync(home, { recursive: true });
  const conf = join(home, 'tmux.conf');
  writeFileSync(conf, TMUX_CONF);
  const base = ['-L', socket, '-f', conf];
  // 이미 떠 있는 tmux(서버 재시작에도 살아남은 세션)에도 새 설정을 적용(-f 는 tmux 가 처음 뜰 때만 읽음)
  try { execFileSync(bin, [...base, 'source-file', conf], { timeout: 5000, stdio: 'ignore' }); } catch { /* tmux 가 아직 없음 */ }
  return {
    bin,
    base,
    run(args, env) {
      try { return { ok: true, out: execFileSync(bin, [...base, ...args], { encoding: 'utf8', timeout: 5000, env: env ?? shellEnv(), stdio: ['ignore', 'pipe', 'pipe'] }) }; } catch (e) {
        const err = e as { stdout?: string; stderr?: string; message?: string };
        return { ok: false, out: `${err.stdout ?? ''}${err.stderr ?? err.message ?? ''}`.trim() };
      }
    },
  };
}

export class TerminalManager {
  private readonly live = new Map<string, Live>();
  private spawnFn: SpawnPty | null;
  private loadError: string | null = null;
  private stopping = false;
  private readonly tmux: Tmux | null;

  constructor(private readonly d: { store: Store; onChange: () => void; spawn?: SpawnPty; shell?: string; tmux?: Tmux | null; home?: string }) {
    this.spawnFn = d.spawn ?? null;
    this.tmux = d.tmux ?? null;
  }

  /** node-pty 를 처음 쓸 때 불러온다(없거나 빌드가 안 맞아도 서버는 뜬다) */
  private async spawner(): Promise<SpawnPty> {
    if (this.spawnFn) return this.spawnFn;
    try {
      fixSpawnHelper();
      const mod = (await import('node-pty')) as unknown as { spawn: SpawnPty; default?: { spawn: SpawnPty } };
      const spawn = mod.spawn ?? mod.default?.spawn;
      if (!spawn) throw new Error('node-pty spawn 없음');
      this.spawnFn = spawn;
      return spawn;
    } catch (e) {
      this.loadError = e instanceof Error ? e.message : String(e);
      log.warn(`node-pty 를 불러오지 못했습니다: ${this.loadError}`);
      throw new TermError('터미널 모듈(node-pty)을 불러오지 못했습니다. 설치를 확인하세요.', 503);
    }
  }

  /* ---------- 그룹 ---------- */
  groups(): TerminalGroup[] {
    return this.d.store.getKv<TerminalGroup[]>(KV, []).slice().sort((a, b) => a.order - b.order);
  }
  private saveGroups(g: TerminalGroup[]): void { this.d.store.setKv(KV, g); this.d.onChange(); }
  private group(id: string): TerminalGroup {
    const g = this.groups().find((x) => x.id === id);
    if (!g) throw new TermError('그룹이 없습니다', 404);
    return g;
  }

  createGroup(input: { name: string; cwd?: string | null }): TerminalGroup {
    const name = input.name.trim();
    if (!name) throw new TermError('그룹 이름을 적으세요');
    const all = this.groups();
    const g: TerminalGroup = { id: `tg-${randomUUID().slice(0, 8)}`, name, cwd: normalizeCwd(input.cwd), order: all.length ? Math.max(...all.map((x) => x.order)) + 1 : 0 };
    this.saveGroups([...all, g]);
    return g;
  }

  updateGroup(id: string, patch: { name?: string; cwd?: string | null; items?: Partial<TerminalPreset>[] }): TerminalGroup {
    const all = this.groups();
    const i = all.findIndex((x) => x.id === id);
    if (i < 0) throw new TermError('그룹이 없습니다', 404);
    const g = { ...all[i]! };
    if (patch.name !== undefined) { const n = patch.name.trim(); if (!n) throw new TermError('그룹 이름을 적으세요'); g.name = n; }
    if (patch.cwd !== undefined) g.cwd = normalizeCwd(patch.cwd);
    if (patch.items !== undefined) g.items = normalizeItems(patch.items);
    all[i] = g;
    this.saveGroups(all);
    return g;
  }

  /** 그룹을 지우면 그 안의 터미널도 끈다 */
  deleteGroup(id: string): void {
    this.group(id);
    for (const l of [...this.live.values()]) if (l.view.groupId === id) this.close(l.view.id);
    this.saveGroups(this.groups().filter((x) => x.id !== id));
  }

  reorderGroups(ids: string[]): void {
    const all = this.groups();
    const pos = new Map(ids.map((id, i) => [id, i]));
    this.saveGroups(all.map((g) => ({ ...g, order: pos.get(g.id) ?? ids.length + g.order })).sort((a, b) => a.order - b.order).map((g, i) => ({ ...g, order: i })));
  }

  /* ---------- 터미널 ---------- */
  list(): TerminalView[] { return [...this.live.values()].map((l) => ({ ...l.view })).sort((a, b) => a.createdAt.localeCompare(b.createdAt)); }
  /** 살아 있는 터미널 수 */
  aliveCount(): number { return [...this.live.values()].filter((l) => l.view.alive).length; }
  /** 서버가 다시 시작하면 꺼지는 터미널 수(tmux 가 없을 때) — 업데이트 재시작을 미룰 때 본다 */
  isFragile(id: string): boolean { const l = this.live.get(id); return !!l?.view.alive && !l.tmux; }
  fragileCount(): number { return [...this.live.values()].filter((l) => l.view.alive && !l.tmux).length; }

  view(): TerminalsView { return { groups: this.groups(), terminals: this.list(), unavailable: this.loadError, persistent: !!this.tmux, snippets: this.snippets() }; }

  /* ---------- 명령 조각 ---------- */
  snippets(): TerminalSnippet[] { return this.d.store.getKv<TerminalSnippet[]>(KV_SNIPPETS, []); }
  saveSnippets(items: Partial<TerminalSnippet>[]): TerminalSnippet[] {
    if (items.length > 200) throw new TermError('명령 조각은 200개까지입니다');
    const groups = new Set(this.groups().map((g) => g.id));
    const list = items.map((x) => {
      const command = (x.command ?? '').replace(/\r?\n$/, '').slice(0, 4000);
      if (!command.trim()) throw new TermError('명령을 적으세요');
      return { id: x.id && /^sn-[\w-]{1,40}$/.test(x.id) ? x.id : `sn-${randomUUID().slice(0, 8)}`, name: (x.name ?? '').trim().slice(0, 60) || command.trim().split(/\s+/).slice(0, 3).join(' '), command, groupId: x.groupId && groups.has(x.groupId) ? x.groupId : null, run: x.run !== false, ...(x.runIn === 'terminal' ? { runIn: 'terminal' as const } : {}) };
    });
    this.d.store.setKv(KV_SNIPPETS, list);
    this.d.onChange();
    return list;
  }

  private saveSessions(): void {
    if (!this.tmux) return;
    const s: SavedSession[] = [...this.live.values()].filter((l) => l.tmux && l.view.alive).map(({ view: v, identity }) => ({ identity, id: v.id, groupId: v.groupId, seq: v.seq, name: v.name, cwd: v.cwd, createdAt: v.createdAt, cols: v.cols, rows: v.rows, presetId: v.presetId ?? null, kind: v.kind ?? 'local', target: v.target ?? null, forward: v.forward ?? null }));
    this.d.store.setKv(KV_SESSIONS, s);
  }

  /** 서버가 뜰 때: tmux 에 살아 있는 세션을 되찾는다(없어진 것은 목록에서 뺀다) */
  restore(): number {
    if (!this.tmux) return 0;
    const saved = this.d.store.getKv<SavedSession[]>(KV_SESSIONS, []);
    const ls = this.tmux.run(['list-sessions', '-F', '#{session_name}']);
    const alive = new Set(ls.ok ? ls.out.split('\n').map((x) => x.trim()).filter(Boolean) : []);
    let n = 0;
    for (const s of saved) {
      if (!alive.has(s.id) || this.live.has(s.id)) continue;
      const pid = Number(this.tmux.run(['display-message', '-p', '-t', s.id, '#{pane_pid}']).out.trim()) || 0;
      this.live.set(s.id, { view: { ...s, pid, alive: true, exitCode: null }, pty: null, buf: '', subs: new Set(), tmux: true, argv: null, identity: s.identity });
      n++;
    }
    this.saveSessions();
    if (n) { log.info(`tmux 터미널 ${n}개를 되찾았습니다`); this.d.onChange(); }
    return n;
  }

  /** 빠른 연결: 저장하지 않은 SSH 대상으로 바로 연다(「빠른 연결」 그룹 — 없으면 만든다) */
  async quickConnect(input: { target: string; identity?: string; cols?: number; rows?: number }): Promise<TerminalView> {
    try { parseTarget(input.target); } catch { throw new TermError('「{name}」 접속 대상이 올바르지 않습니다(예: deploy@10.0.0.5:22 · ~/.ssh/config 별칭)', 400, { name: input.target }); }
    let g = this.groups().find((x) => x.id === QUICK_GROUP);
    if (!g) {
      g = { id: QUICK_GROUP, name: '빠른 연결', cwd: homedir(), order: -1 };
      this.saveGroups([g, ...this.groups()]);
    }
    return this.create({ groupId: g.id, cols: input.cols, rows: input.rows, adhoc: { id: 'adhoc', name: input.target.trim(), kind: 'ssh', target: input.target.trim(), identity: input.identity?.trim() || undefined } });
  }

  async create(input: { groupId: string; name?: string; cols?: number; rows?: number; presetId?: string; adhoc?: TerminalPreset }): Promise<TerminalView> {
    const g = this.group(input.groupId);
    const preset = input.adhoc ?? (input.presetId ? (g.items ?? []).find((x) => x.id === input.presetId) : undefined);
    if (input.presetId && !preset) throw new TermError('저장된 터미널이 없습니다', 404);
    await this.spawner();
    let cwd: string;
    try { cwd = normalizeCwd(g.cwd); } catch { cwd = homedir(); }
    if (preset?.cwd?.trim()) {
      const c = preset.cwd.trim();
      cwd = normalizeCwd(isAbsolute(c) || c.startsWith('~') ? c : join(cwd, c));
    }
    const inGroup = this.list().filter((v) => v.groupId === g.id);
    const n = inGroup.length ? Math.max(...inGroup.map((v) => v.seq)) + 1 : 1;
    const shell = this.d.shell ?? (process.env.SHELL || '/bin/zsh');
    const cols = clamp(input.cols ?? 100, 20, 500);
    const rows = clamp(input.rows ?? 30, 5, 200);
    const id = `term-${randomUUID().slice(0, 8)}`;
    const kind: TerminalKind = preset?.kind ?? 'local';
    let argv: string[] | null = null;
    if (kind !== 'local') {
      if (!preset?.target?.trim()) throw new TermError('접속 대상을 적으세요');
      try {
        argv = ['ssh', ...sshArgs({ target: preset.target, identity: preset.identity, forward: kind === 'tunnel' ? (preset.forward ?? '') : undefined, command: kind === 'ssh' ? preset.command : undefined, home: this.home })];
        // 터널은 화면에 아무것도 안 찍혀 멈춘 것처럼 보인다 → 무엇을 열었는지 한 줄 알리고 ssh 로 넘어간다
        if (kind === 'tunnel') argv = ['/bin/sh', '-c', `printf '\\033[33m⇄ %s  (%s)\\033[0m\\n%s\\n' ${shQuote(preset.forward ?? '')} ${shQuote(preset.target)} ${shQuote('터널 열림 · 닫으면 끊깁니다 / Tunnel open · close this terminal to stop')}; exec ${argv.map(shQuote).join(' ')}`];
      } catch (e) { throw new TermError('{error}', 400, { error: e instanceof Error ? e.message : String(e) }); }
      if (kind === 'tunnel' && !preset.forward?.trim()) throw new TermError('포워딩을 적으세요(예: L 5432:localhost:5432)');
    }
    let pid = 0;
    let useTmux = false;
    if (this.tmux) {
      const r = this.tmux.run(['new-session', '-d', '-s', id, '-c', cwd, '-x', String(cols), '-y', String(rows), '--', ...(argv ?? [shell, '-l'])]);
      if (r.ok) {
        useTmux = true;
        pid = Number(this.tmux.run(['display-message', '-p', '-t', id, '#{pane_pid}']).out.trim()) || 0;
      } else log.warn(`tmux 세션을 만들지 못해 직접 셸로 엽니다: ${r.out}`);
    }
    const view: TerminalView = { id, groupId: g.id, seq: n, name: input.name?.trim() || preset?.name || `${g.name} ${n}`, cwd, pid, alive: true, exitCode: null, createdAt: new Date().toISOString(), cols, rows, presetId: input.adhoc ? null : preset?.id ?? null, kind, target: kind === 'local' ? null : preset!.target!.trim(), forward: kind === 'tunnel' ? preset!.forward!.trim() : null };
    const l: Live = { view, pty: null, buf: '', subs: new Set(), tmux: useTmux, argv, identity: preset?.identity?.trim() || undefined };
    this.live.set(id, l);
    await this.connect(l, shell);
    const command = preset?.command?.trim();
    if (command && kind === 'local') this.startCommand(l, command);
    this.saveSessions();
    log.info(`터미널 열림 ${id} · ${g.name} · ${cwd}${useTmux ? ' · tmux' : ''}`);
    this.d.onChange();
    return { ...l.view };
  }

  /** 셸(또는 tmux 세션에 붙는 tmux 클라이언트)을 pty 로 띄워 출력을 받는다 */
  private async connect(l: Live, shell?: string): Promise<void> {
    const spawn = await this.spawner();
    const { cols, rows, cwd, id } = l.view;
    const pty = l.tmux && this.tmux
      ? spawn(this.tmux.bin, [...this.tmux.base, 'attach-session', '-t', id], { cwd, env: shellEnv(), cols, rows, name: 'xterm-256color' })
      : l.argv ? spawn(l.argv[0]!, l.argv.slice(1), { cwd, env: shellEnv(), cols, rows, name: 'xterm-256color' })
      : spawn(shell ?? this.d.shell ?? (process.env.SHELL || '/bin/zsh'), ['-l'], { cwd, env: shellEnv(), cols, rows, name: 'xterm-256color' });
    if (!l.tmux) l.view.pid = pty.pid;
    l.pty = pty;
    l.buf = '';
    pty.onData((d) => {
      if (l.pty !== pty) return;
      l.buf = (l.buf + d).slice(-KEEP);
      for (const f of l.subs) f({ t: 'o', d });
    });
    pty.onExit((e) => {
      if (l.pty !== pty) return;
      l.pty = null;
      if (this.stopping || !this.live.has(id)) return;
      // tmux 클라이언트만 떨어진 것이면(세션은 살아 있음) 붙어 있는 화면이 있을 때 다시 붙는다
      if (l.tmux && this.tmux?.run(['has-session', '-t', id]).ok) {
        if (l.subs.size) void this.connect(l).catch((err) => log.warn(`tmux 다시 붙기 실패 ${id}: ${String(err)}`));
        return;
      }
      l.view.alive = false;
      l.view.exitCode = e.exitCode;
      for (const f of l.subs) f({ t: 'x', code: e.exitCode });
      this.saveSessions();
      this.d.onChange();
    });
  }

  /** 시작 명령: tmux 면 세션에 바로 입력(send-keys), 아니면 셸이 처음 출력(프롬프트)한 뒤 입력 */
  private startCommand(l: Live, command: string): void {
    if (l.tmux && this.tmux) {
      // 셸이 프롬프트를 그리기 전에 넣으면 명령이 화면에 두 번 찍힌다 → 창에 글자가 생길 때까지(최대 3초) 기다렸다 넣는다
      const tmux = this.tmux, id = l.view.id;
      const started = Date.now();
      const tick = () => {
        if (!this.live.has(id)) return;
        const ready = tmux.run(['capture-pane', '-p', '-t', id]).out.trim().length > 0;
        if (ready || Date.now() - started > 3000) { setTimeout(() => tmux.run(['send-keys', '-t', id, command, 'Enter']), ready ? 150 : 0); return; }
        setTimeout(tick, 100);
      };
      tick();
      return;
    }
    let sent = false;
    const send = () => { if (sent) return; sent = true; try { l.pty?.write(`${command}\r`); } catch { /* 끝남 */ } };
    const off = (m: TermMessage) => { if (m.t === 'o') { l.subs.delete(off); setTimeout(send, 250); } };
    l.subs.add(off);
    setTimeout(() => { l.subs.delete(off); send(); }, 2500).unref?.();
  }

  /** 그룹 실행: 저장된 터미널을 모두 연다(같은 항목으로 이미 열려 돌고 있는 것은 건너뜀) */
  async runGroup(groupId: string, size?: { cols?: number; rows?: number }): Promise<{ opened: TerminalView[]; skipped: number }> {
    const g = this.group(groupId);
    const items = g.items ?? [];
    if (!items.length) throw new TermError('이 그룹에 저장된 터미널이 없습니다');
    const running = new Set(this.list().filter((v) => v.groupId === g.id && v.alive && v.presetId).map((v) => v.presetId!));
    const opened: TerminalView[] = [];
    for (const it of items) {
      if (running.has(it.id)) continue;
      opened.push(await this.create({ groupId: g.id, presetId: it.id, cols: size?.cols, rows: size?.rows }));
    }
    return { opened, skipped: items.length - opened.length };
  }

  /** 지금 열린 터미널을 그룹의 저장된 터미널로(이름·폴더). 이미 저장된 항목에서 연 터미널은 그 항목의 시작 명령을 그대로 둔다 */
  saveOpenAsItems(groupId: string): TerminalGroup {
    const g = this.group(groupId);
    const prev = new Map((g.items ?? []).map((x) => [x.id, x]));
    const open = [...this.live.values()].filter((l) => l.view.groupId === g.id && l.view.alive).sort((a, b) => a.view.createdAt.localeCompare(b.view.createdAt));
    if (!open.length) throw new TermError('이 그룹에 열린 터미널이 없습니다');
    const items: TerminalPreset[] = open.map((l) => {
      const before = l.view.presetId ? prev.get(l.view.presetId) : undefined;
      const rel = relative(g.cwd, l.view.cwd);
      const item: TerminalPreset = { id: before?.id ?? `tp-${randomUUID().slice(0, 8)}`, name: l.view.name, cwd: rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : rel ? l.view.cwd : '', command: before?.command ?? '' };
      l.view.presetId = item.id;
      return item;
    });
    const saved = this.updateGroup(g.id, { items });
    this.saveSessions();
    return saved;
  }

  private get home(): string { return this.d.home ?? join(homedir(), '.hivelane'); }

  /** 최근 출력(글자만 — 색·커서 제어문을 뺀다), 마지막 lines 줄 */
  readText(id: string, lines = 200): string {
    const l = this.get(id);
    const n = Math.max(1, Math.min(lines, 2000));
    // tmux 는 화면을 커서 이동으로 다시 그려서 기록으로는 글자를 못 맞춘다 → tmux 가 들고 있는 화면·기록을 그대로 받는다
    if (l.tmux && this.tmux && l.view.alive) {
      const r = this.tmux.run(['capture-pane', '-p', '-J', '-t', id, '-S', `-${n}`]);
      if (r.ok) return r.out.split('\n').map((x) => x.replace(/\s+$/, '')).join('\n').replace(/\n+$/, '').split('\n').slice(-n).join('\n');
    }
    const text = stripAnsi(l.buf).split('\n').map((x) => x.replace(/\s+$/, ''));
    return text.slice(-Math.max(1, Math.min(lines, 2000))).join('\n');
  }

  /** 입력만 넣는다(Enter 는 누르지 않음 — 사람이 확인하고 실행) */
  typeInto(id: string, text: string, enter = false): void {
    const l = this.get(id);
    if (!l.view.alive) throw new TermError('끝난 터미널입니다');
    if (l.pty) l.pty.write(text + (enter ? '\r' : ''));
    else if (l.tmux && this.tmux) {
      this.tmux.run(['send-keys', '-t', id, '-l', text]);
      if (enter) this.tmux.run(['send-keys', '-t', id, 'Enter']);
    }    // 입력만 해 두면(총괄 terminal_type) 그 줄은 「치는 중」 — terminal_run 이 덮어쓰지 않게
    this.typing.set(id, !enter && !!text ? Date.now() : 0);
  }

  /**
   * 점검 실행(대화형 터미널과 따로): SSH 터미널이면 그 서버에서(연결을 나눠 쓰고 비밀번호는 묻지 않음), 로컬이면 그 폴더에서.
   * readOnly 면 읽기 전용 명령만 받는다(AI 가 쓰는 길).
   */
  async exec(id: string, command: string, o: { readOnly?: boolean } = {}): Promise<{ code: number; out: string; err: string; timedOut: boolean; where: string }> {
    const l = this.get(id);
    if (o.readOnly && !isReadOnlyCommand(command)) throw new TermError('읽기만 하는 명령만 실행할 수 있습니다: {command}', 400, { command });
    if (l.view.kind === 'ssh' || l.view.kind === 'tunnel') {
      const r = await runCapture('ssh', [...batchArgs({ target: l.view.target!, identity: l.identity, home: this.home }), command], { env: shellEnv(), timeoutMs: 25_000 });
      return { ...r, where: l.view.target! };
    }
    const r = await runCapture(this.d.shell ?? (process.env.SHELL || '/bin/zsh'), ['-lc', command], { cwd: l.view.cwd, env: shellEnv(), timeoutMs: 25_000 });
    return { ...r, where: `${l.view.cwd} (local)` };
  }

  /* ---------- AI(총괄)가 보는 길 ---------- */
  /** 그룹·저장된 서버·열린 터미널을 글로(총괄 도구 terminal_list) */
  describeForAi(): string {
    const groups = this.groups();
    if (!groups.length) return '터미널 그룹이 없습니다.';
    const lines: string[] = [];
    for (const g of groups) {
      lines.push(`■ 그룹 「${g.name}」 (${g.id}) · 폴더 ${g.cwd}`);
      for (const it of g.items ?? []) lines.push(`  - 저장 ${it.id} 「${it.name}」 ${it.kind ?? 'local'}${it.target ? ` ${it.target}` : ''}${it.forward ? ` [${it.forward}]` : ''}${it.cwd ? ` · ${it.cwd}` : ''}${it.command ? ` · 시작: ${it.command}` : ''}`);
      for (const v of this.list().filter((x) => x.groupId === g.id)) lines.push(`  · 열림 ${v.id} 「${v.name}」 ${v.kind ?? 'local'}${v.target ? ` ${v.target}` : ''} · ${v.alive ? '실행 중' : `끝남(${v.exitCode})`} · ${v.cwd}`);
    }
    return lines.join('\n');
  }

  /** 점검 대상: 열린 터미널 id 또는 저장된 SSH 항목 id(열려 있지 않아도 그 서버에서 실행) */
  async check(idOrPreset: string, command: string): Promise<string> {
    if (!isReadOnlyCommand(command)) throw new TermError('읽기만 하는 명령만 실행할 수 있습니다: {command}', 400, { command });
    let r: { code: number; out: string; err: string; timedOut: boolean; where: string };
    if (this.live.has(idOrPreset)) r = await this.exec(idOrPreset, command, { readOnly: true });
    else {
      const it = this.groups().flatMap((g) => g.items ?? []).find((x) => x.id === idOrPreset);
      if (!it) throw new TermError('터미널이 없습니다', 404);
      if (it.kind !== 'ssh' && it.kind !== 'tunnel') throw new TermError('열려 있지 않은 로컬 항목은 점검할 수 없습니다. 먼저 터미널을 여세요');
      const res = await runCapture('ssh', [...batchArgs({ target: it.target!, identity: it.identity, home: this.home }), command], { env: shellEnv(), timeoutMs: 25_000 });
      r = { ...res, where: it.target! };
    }
    const head = `[${r.where}] $ ${command} → exit ${r.code}${r.timedOut ? ' (시간 초과)' : ''}`;
    return [head, r.out.trim() || '(출력 없음)', r.err.trim() ? `stderr: ${r.err.trim().slice(0, 2000)}` : ''].filter(Boolean).join('\n');
  }

  /* ---------- 파일 창(SSH 터미널) ---------- */
  private sshOf(id: string): { l: Live; base: string[] } {
    const l = this.get(id);
    if (l.view.kind !== 'ssh' && l.view.kind !== 'tunnel') throw new TermError('SSH 터미널에서만 파일 창을 쓸 수 있습니다');
    return { l, base: batchArgs({ target: l.view.target!, identity: l.identity, home: this.home }) };
  }
  async listRemote(id: string, path: string): Promise<{ path: string; entries: RemoteEntry[] }> {
    const { base } = this.sshOf(id);
    const r = await runCapture('ssh', [...base, remoteListCommand(path)], { env: shellEnv(), timeoutMs: 20_000, maxBytes: 2 * 1024 * 1024 });
    if (r.out.includes('__HL_NODIR__')) throw new TermError('폴더가 없습니다: {path}', 404, { path });
    if (r.code !== 0 && !r.out) throw new TermError('서버에 붙지 못했습니다(터미널에서 먼저 로그인하거나 키를 쓰세요): {error}', 400, { error: (r.err || `exit ${r.code}`).trim().slice(0, 300) });
    const [cwd = path, ...rest] = r.out.split('\n');
    const body = rest.join('\n');
    const entries = (body.includes('\t') ? parseFindList(body) : parseLsList(body)).sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
    return { path: cwd.trim(), entries };
  }
  /** 원격 파일 받기(최대 200MB) */
  async readRemote(id: string, path: string): Promise<Buffer> {
    const { base } = this.sshOf(id);
    return await new Promise((resolve, reject) => {
      const p = spawn('ssh', [...base, `cat -- ${shQuote(path)}`], { env: shellEnv() });
      const chunks: Buffer[] = []; let size = 0, err = '';
      p.stdout.on('data', (d: Buffer) => { size += d.length; if (size > 200 * 1024 * 1024) { p.kill(); reject(new TermError('200MB 넘는 파일은 받을 수 없습니다')); } else chunks.push(d); });
      p.stderr.on('data', (d: Buffer) => { err += d.toString(); });
      p.on('error', reject);
      p.on('close', (code) => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(new TermError('받지 못했습니다: {error}', 400, { error: err.trim().slice(0, 300) || `exit ${code}` }))));
    });
  }
  /** 원격 폴더에 파일 올리기(같은 이름이 있으면 거절) */
  async writeRemote(id: string, dir: string, name: string, data: Buffer): Promise<void> {
    const { base } = this.sshOf(id);
    if (!name || name.includes('/') || name === '.' || name === '..') throw new TermError('파일 이름이 올바르지 않습니다');
    const target = `${dir.replace(/\/$/, '')}/${name}`;
    const r = await runCapture('ssh', [...base, `set -C; cat > ${shQuote(target)}`], { env: shellEnv(), timeoutMs: 120_000, input: data });
    if (r.code !== 0) throw new TermError('올리지 못했습니다: {error}', 400, { error: (r.err.trim() || `exit ${r.code}`).slice(0, 300) });
  }

  private get(id: string): Live {
    const l = this.live.get(id);
    if (!l) throw new TermError('터미널이 없습니다', 404);
    return l;
  }

  rename(id: string, name: string): TerminalView {
    const l = this.get(id);
    const n = name.trim();
    if (!n) throw new TermError('이름을 적으세요');
    l.view.name = n;
    this.saveSessions();
    this.d.onChange();
    return { ...l.view };
  }

  /** 사람이 입력 줄에 글자를 친 채 Enter 를 안 눌렀는가(총괄 terminal_run 이 끼어들지 않게) */
  /** 마지막으로 글자를 친 시각(0 = 비었음) — 2분 지나면 「치는 중」으로 보지 않는다(페이저를 q 로 닫는 키 등) */
  private typing = new Map<string, number>();
  write(id: string, data: string): void {
    this.get(id).pty?.write(data);
    // Enter·Ctrl+C·Ctrl+U(줄 지우기)·Ctrl+D 면 비었음 · 그 밖의 글자(화살표·마우스 같은 제어 순서 제외)면 치는 중
    if (/[\r\x03\x15\x04]/.test(data)) this.typing.set(id, 0);
    else if (!data.startsWith('\x1b') && /[^\x00-\x1f\x7f]/.test(data)) this.typing.set(id, Date.now());
    else if (data === '\x7f' || data === '\b') { /* 지우기 — 끝까지 지웠는지는 몰라 그대로 */ }
  }
  isTyping(id: string): boolean { const t = this.typing.get(id) ?? 0; return t > 0 && Date.now() - t < 120_000; }

  /** 총괄 terminal_run 이 쓰는 터미널 쪽 길 */
  termHost(): import('./termRun.ts').TermHost {
    const gname = (gid: string) => this.groups().find((g) => g.id === gid)?.name ?? '';
    return {
      info: (id) => { const l = this.live.get(id); return l ? { id, name: l.view.name, kind: l.view.kind ?? 'local', target: l.view.target ?? null, cwd: l.view.cwd, alive: l.view.alive, groupName: gname(l.view.groupId) } : null; },
      preset: (id) => { for (const g of this.groups()) { const it = (g.items ?? []).find((x) => x.id === id); if (it) return { id, groupId: g.id, name: it.name, kind: it.kind ?? 'local', target: it.target ?? null, cwd: it.cwd ? (isAbsolute(it.cwd) ? it.cwd : join(g.cwd, it.cwd)) : g.cwd, groupName: g.name }; } return null; },
      open: async (presetId) => { const p = this.groups().find((g) => (g.items ?? []).some((x) => x.id === presetId)); if (!p) throw new TermError('저장된 항목이 없습니다', 404); return (await this.create({ groupId: p.id, presetId })).id; },
      isTyping: (id) => this.isTyping(id),
      typeInto: (id, text, enter) => { this.typeInto(id, text, enter); this.typing.set(id, 0); },
      readText: (id, n) => this.readText(id, n),
    };
  }

  resize(id: string, cols: number, rows: number): void {
    const l = this.get(id);
    const c = clamp(cols, 20, 500), r = clamp(rows, 5, 200);
    if (c === l.view.cols && r === l.view.rows) return;
    l.view.cols = c; l.view.rows = r;
    try { l.pty?.resize(c, r); } catch { /* 이미 끝남 */ }
  }

  /** 끄고 목록에서 뺀다(tmux 세션도 끝낸다) */
  close(id: string): void {
    const l = this.get(id);
    this.live.delete(id);
    try { l.pty?.kill(); } catch { /* 이미 끝남 */ }
    if (l.tmux) this.tmux?.run(['kill-session', '-t', id]);
    l.subs.clear();
    this.saveSessions();
    this.d.onChange();
  }

  /** 붙기: 지금까지의 출력을 먼저 주고, 이후 출력을 흘려 준다. 되찾은 tmux 세션이면 이때 클라이언트를 띄운다 */
  attach(id: string, fn: (m: TermMessage) => void): () => void {
    const l = this.get(id);
    if (l.buf) fn({ t: 'o', d: stripQueries(l.buf) });
    if (!l.view.alive) fn({ t: 'x', code: l.view.exitCode ?? 0 });
    l.subs.add(fn);
    if (l.view.alive && !l.pty && l.tmux) void this.connect(l).catch((e) => { log.warn(`tmux 붙기 실패 ${id}: ${String(e)}`); fn({ t: 'x', code: -1 }); });
    return () => { l.subs.delete(fn); };
  }

  /** 서버를 내릴 때: tmux 세션은 두고(클라이언트만 떨어진다) 직접 셸만 끈다 */
  stopAll(): void {
    this.stopping = true;
    this.saveSessions();
    for (const l of this.live.values()) { try { l.pty?.kill(); } catch { /* 무시 */ } }
    this.live.clear();
  }
}

/**
 * node-pty 의 미리 빌드된 실행 도우미(spawn-helper)는 npm 으로 받으면 실행 권한이 빠져 있어
 * 「posix_spawnp failed」로 셸이 안 뜬다 → 처음 쓸 때 실행 권한을 붙인다(이미 있으면 그대로).
 */
export function fixSpawnHelper(): void {
  let root: string;
  try { root = dirname(createRequire(import.meta.url).resolve('node-pty/package.json')); } catch { return; }
  for (const p of [join(root, 'build', 'Release', 'spawn-helper'), join(root, 'prebuilds', `${process.platform}-${process.arch}`, 'spawn-helper')]) {
    try { if (existsSync(p) && (statSync(p).mode & 0o111) === 0) chmodSync(p, 0o755); } catch { /* 권한 없음 — 그대로 두고 오류로 알린다 */ }
  }
}

/**
 * 다시 그릴 출력에서 「터미널에 묻는」 제어문을 뺀다.
 * tmux·셸은 처음 붙을 때 장치 속성(DA)·모드(DECRQM)·커서 위치 등을 묻는다. 이 기록을 새 화면에 그대로 다시 보내면
 * 새 xterm 이 또 대답하고, 그 대답이 셸 입력으로 들어가 프롬프트에 「1;2c0;276;0c…」 같은 글자가 찍힌다.
 */
export function stripQueries(s: string): string {
  return s
    .replace(/\x1b\[[>=?]?[\d;]*c/g, '') // 장치 속성 DA1·DA2·DA3
    .replace(/\x1b\[\??[\d;]*\$p/g, '') // 모드 묻기 DECRQM
    .replace(/\x1b\[\??[56]n/g, '') // 상태·커서 위치 DSR
    .replace(/\x1b\[>[\d;]*q/g, '') // 터미널 이름 XTVERSION
    .replace(/\x1b\[\?u/g, '') // 키보드 모드 묻기
    .replace(/\x1b\][\d;]*\?(?:\x07|\x1b\\)/g, '') // 색 묻기 OSC 10/11/4 …;?
    .replace(/\x1bP\+q[^\x1b]*\x1b\\/g, ''); // XTGETTCAP
}

/** 터미널 출력에서 색·커서 제어문을 빼고 글자만 */
export function stripAnsi(s: string): string {
  return s
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[()][\w]|\x1b[=>78]|\x1bP[^\x1b]*\x1b\\/g, '')
    .replace(/\r\n/g, '\n').replace(/[^\n]*\r(?!\n)/g, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
}

/** 저장된 터미널 목록 정리: 이름 필수, 폴더·명령은 다듬기, id 없으면 새로(최대 20개) */
export function normalizeItems(items: Partial<TerminalPreset>[]): TerminalPreset[] {
  if (items.length > 20) throw new TermError('저장된 터미널은 20개까지입니다');
  return items.map((x) => {
    const name = (x.name ?? '').trim();
    if (!name) throw new TermError('저장된 터미널 이름을 적으세요');
    const kind: TerminalKind = x.kind === 'ssh' || x.kind === 'tunnel' ? x.kind : 'local';
    const item: TerminalPreset = { id: x.id && /^tp-[\w-]{1,40}$/.test(x.id) ? x.id : `tp-${randomUUID().slice(0, 8)}`, name: name.slice(0, 60), kind, cwd: (x.cwd ?? '').trim().slice(0, 1000), command: (x.command ?? '').trim().slice(0, 2000) };
    if (kind !== 'local') {
      const target = (x.target ?? '').trim();
      try { parseTarget(target); } catch { throw new TermError('「{name}」 접속 대상이 올바르지 않습니다(예: deploy@10.0.0.5:22 · ~/.ssh/config 별칭)', 400, { name }); }
      item.target = target;
      if (x.identity?.trim()) item.identity = x.identity.trim().slice(0, 500);
      if (kind === 'tunnel') {
        try { parseForward(x.forward ?? ''); } catch { throw new TermError('「{name}」 포워딩이 올바르지 않습니다(예: L 5432:localhost:5432 · D 1080)', 400, { name }); }
        item.forward = x.forward!.trim();
      }
    }
    return item;
  });
}

function clamp(n: number, lo: number, hi: number): number { return Math.max(lo, Math.min(hi, Math.round(Number.isFinite(n) ? n : lo))); }
