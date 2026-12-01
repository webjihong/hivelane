/**
 * 터미널 — 맥의 실제 셸(node-pty)을 화면(xterm.js)에 WebSocket 으로 잇는다.
 * - 그룹 = 이름 + 시작 폴더. 설정 저장소(settings 의 'terminal_groups')에 남는다. 그룹의 「+ 터미널」은 그 폴더에서 시작한다.
 * - 터미널은 서버가 들고 있어 화면을 닫았다 열어도 이어진다(최근 출력 보관 → 다시 붙으면 먼저 보낸다).
 * - 서버가 다시 시작하면 터미널은 꺼진다(그룹은 남는다).
 * - 원격(휴대폰)도 주인 계정이면 쓸 수 있다 — 접속 확인은 HTTP 와 같은 규칙(server/http/termws.ts).
 */
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { TerminalGroup, TerminalsView, TerminalView } from '../shared/types.ts';
import { logger } from './log.ts';
import type { Store } from './store.ts';

const log = logger('terminal');
/** 다시 붙을 때 보내 줄 최근 출력(터미널마다) */
const KEEP = 256 * 1024;
const KV = 'terminal_groups';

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

interface Live {
  view: TerminalView;
  pty: Pty | null;
  buf: string;
  subs: Set<(m: TermMessage) => void>;
}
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
    if (k === 'ELECTRON_RUN_AS_NODE' || k === 'NODE_ENV' || k.startsWith('HIVELANE_') || k === 'VITEST' || k.startsWith('npm_')) continue;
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

export class TerminalManager {
  private readonly live = new Map<string, Live>();
  private spawnFn: SpawnPty | null;
  private loadError: string | null = null;

  constructor(private readonly d: { store: Store; onChange: () => void; spawn?: SpawnPty; shell?: string }) {
    this.spawnFn = d.spawn ?? null;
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

  updateGroup(id: string, patch: { name?: string; cwd?: string | null }): TerminalGroup {
    const all = this.groups();
    const i = all.findIndex((x) => x.id === id);
    if (i < 0) throw new TermError('그룹이 없습니다', 404);
    const g = { ...all[i]! };
    if (patch.name !== undefined) { const n = patch.name.trim(); if (!n) throw new TermError('그룹 이름을 적으세요'); g.name = n; }
    if (patch.cwd !== undefined) g.cwd = normalizeCwd(patch.cwd);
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
  list(): TerminalView[] { return [...this.live.values()].map((l) => ({ ...l.view })); }
  /** 살아 있는 터미널 수(업데이트 재시작을 미룰 때 본다) */
  aliveCount(): number { return [...this.live.values()].filter((l) => l.view.alive).length; }

  view(): TerminalsView { return { groups: this.groups(), terminals: this.list(), unavailable: this.loadError }; }

  async create(input: { groupId: string; name?: string; cols?: number; rows?: number }): Promise<TerminalView> {
    const g = this.group(input.groupId);
    const spawn = await this.spawner();
    let cwd: string;
    try { cwd = normalizeCwd(g.cwd); } catch { cwd = homedir(); }
    const inGroup = this.list().filter((v) => v.groupId === g.id);
    const n = inGroup.length ? Math.max(...inGroup.map((v) => v.seq)) + 1 : 1;
    const shell = this.d.shell ?? (process.env.SHELL || '/bin/zsh');
    const cols = clamp(input.cols ?? 100, 20, 500);
    const rows = clamp(input.rows ?? 30, 5, 200);
    const pty = spawn(shell, ['-l'], { cwd, env: shellEnv(), cols, rows, name: 'xterm-256color' });
    const view: TerminalView = {
      id: `term-${randomUUID().slice(0, 8)}`, groupId: g.id, seq: n, name: input.name?.trim() || `${g.name} ${n}`,
      cwd, pid: pty.pid, alive: true, exitCode: null, createdAt: new Date().toISOString(), cols, rows,
    };
    const l: Live = { view, pty, buf: '', subs: new Set() };
    this.live.set(view.id, l);
    pty.onData((d) => {
      l.buf = (l.buf + d).slice(-KEEP);
      for (const f of l.subs) f({ t: 'o', d });
    });
    pty.onExit((e) => {
      l.view.alive = false;
      l.view.exitCode = e.exitCode;
      l.pty = null;
      for (const f of l.subs) f({ t: 'x', code: e.exitCode });
      this.d.onChange();
    });
    log.info(`터미널 열림 ${view.id} · ${g.name} · ${cwd}`);
    this.d.onChange();
    return { ...view };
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

  /** 끄고 목록에서 뺀다 */
  close(id: string): void {
    const l = this.get(id);
    try { l.pty?.kill(); } catch { /* 이미 끝남 */ }
    l.subs.clear();
    this.live.delete(id);
    this.d.onChange();
  }

  /** 붙기: 지금까지의 출력을 먼저 주고, 이후 출력을 흘려 준다 */
  attach(id: string, fn: (m: TermMessage) => void): () => void {
    const l = this.get(id);
    if (l.buf) fn({ t: 'o', d: l.buf });
    if (!l.view.alive) fn({ t: 'x', code: l.view.exitCode ?? 0 });
    l.subs.add(fn);
    return () => { l.subs.delete(fn); };
  }

  stopAll(): void {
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

function clamp(n: number, lo: number, hi: number): number { return Math.max(lo, Math.min(hi, Math.round(Number.isFinite(n) ? n : lo))); }
