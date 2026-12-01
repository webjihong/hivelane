/**
 * 터미널 — 맥의 실제 셸(node-pty)을 화면(xterm.js)에 WebSocket 으로 잇는다.
 * - 그룹 = 이름 + 시작 폴더. 설정 저장소(settings 의 'terminal_groups')에 남는다. 그룹의 「+ 터미널」은 그 폴더에서 시작한다.
 * - 터미널은 서버가 들고 있어 화면을 닫았다 열어도 이어진다(최근 출력 보관 → 다시 붙으면 먼저 보낸다).
 * - tmux 가 있으면(2차) 셸을 Hivelane 전용 tmux 서버(-L hivelane)의 세션 안에서 돌린다.
 *   서버(Hivelane)가 다시 시작해도 tmux 세션은 살아 있고, 다시 뜨면 목록('terminal_sessions')으로 되찾아 다시 붙는다.
 *   tmux 가 없으면 1차처럼 서버가 셸을 직접 들고 있고, 서버가 다시 시작하면 꺼진다.
 * - 원격(휴대폰)도 주인 계정이면 쓸 수 있다 — 접속 확인은 HTTP 와 같은 규칙(server/http/termws.ts).
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { TerminalGroup, TerminalPreset, TerminalsView, TerminalView } from '../shared/types.ts';
import { logger } from './log.ts';
import type { Store } from './store.ts';

const log = logger('terminal');
/** 다시 붙을 때 보내 줄 최근 출력(터미널마다) */
const KEEP = 256 * 1024;
const KV = 'terminal_groups';
/** tmux 로 살아 있는 터미널의 이름·그룹 등(서버가 다시 뜨면 이걸로 되찾는다) */
const KV_SESSIONS = 'terminal_sessions';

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
}
type SavedSession = Pick<TerminalView, 'id' | 'groupId' | 'seq' | 'name' | 'cwd' | 'createdAt' | 'cols' | 'rows' | 'presetId'>;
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

  constructor(private readonly d: { store: Store; onChange: () => void; spawn?: SpawnPty; shell?: string; tmux?: Tmux | null }) {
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
  fragileCount(): number { return [...this.live.values()].filter((l) => l.view.alive && !l.tmux).length; }

  view(): TerminalsView { return { groups: this.groups(), terminals: this.list(), unavailable: this.loadError, persistent: !!this.tmux }; }

  private saveSessions(): void {
    if (!this.tmux) return;
    const s: SavedSession[] = [...this.live.values()].filter((l) => l.tmux && l.view.alive).map(({ view: v }) => ({ id: v.id, groupId: v.groupId, seq: v.seq, name: v.name, cwd: v.cwd, createdAt: v.createdAt, cols: v.cols, rows: v.rows, presetId: v.presetId ?? null }));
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
      this.live.set(s.id, { view: { ...s, pid, alive: true, exitCode: null }, pty: null, buf: '', subs: new Set(), tmux: true });
      n++;
    }
    this.saveSessions();
    if (n) { log.info(`tmux 터미널 ${n}개를 되찾았습니다`); this.d.onChange(); }
    return n;
  }

  async create(input: { groupId: string; name?: string; cols?: number; rows?: number; presetId?: string }): Promise<TerminalView> {
    const g = this.group(input.groupId);
    const preset = input.presetId ? (g.items ?? []).find((x) => x.id === input.presetId) : undefined;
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
    let pid = 0;
    let useTmux = false;
    if (this.tmux) {
      const r = this.tmux.run(['new-session', '-d', '-s', id, '-c', cwd, '-x', String(cols), '-y', String(rows), '--', shell, '-l']);
      if (r.ok) {
        useTmux = true;
        pid = Number(this.tmux.run(['display-message', '-p', '-t', id, '#{pane_pid}']).out.trim()) || 0;
      } else log.warn(`tmux 세션을 만들지 못해 직접 셸로 엽니다: ${r.out}`);
    }
    const view: TerminalView = { id, groupId: g.id, seq: n, name: input.name?.trim() || preset?.name || `${g.name} ${n}`, cwd, pid, alive: true, exitCode: null, createdAt: new Date().toISOString(), cols, rows, presetId: preset?.id ?? null };
    const l: Live = { view, pty: null, buf: '', subs: new Set(), tmux: useTmux };
    this.live.set(id, l);
    await this.connect(l, shell);
    const command = preset?.command?.trim();
    if (command) this.startCommand(l, command);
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

  write(id: string, data: string): void { this.get(id).pty?.write(data); }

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

/** 저장된 터미널 목록 정리: 이름 필수, 폴더·명령은 다듬기, id 없으면 새로(최대 20개) */
export function normalizeItems(items: Partial<TerminalPreset>[]): TerminalPreset[] {
  if (items.length > 20) throw new TermError('저장된 터미널은 20개까지입니다');
  return items.map((x) => {
    const name = (x.name ?? '').trim();
    if (!name) throw new TermError('저장된 터미널 이름을 적으세요');
    return { id: x.id && /^tp-[\w-]{1,40}$/.test(x.id) ? x.id : `tp-${randomUUID().slice(0, 8)}`, name: name.slice(0, 60), cwd: (x.cwd ?? '').trim().slice(0, 1000), command: (x.command ?? '').trim().slice(0, 2000) };
  });
}

function clamp(n: number, lo: number, hi: number): number { return Math.max(lo, Math.min(hi, Math.round(Number.isFinite(n) ? n : lo))); }
