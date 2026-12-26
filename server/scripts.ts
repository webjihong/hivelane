import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { bus } from './bus.ts';
import { logger } from './log.ts';
import { st } from './i18n.ts';
import type { Store } from './store.ts';
import { DEFAULT_HEAVY } from './store.ts';
import { matchesAny, newId, nowIso } from './util.ts';
import { redact } from './mcp/index.ts';
import type { HeavySlots } from './po/slots.ts';
import type { ScriptRunView, ScriptView, TerminalSnippet } from '../shared/types.ts';

const log = logger('scripts');
/** 저장하는 출력 상한(뒷부분을 남긴다) */
const MAX_OUT = 400_000;
const TIMEOUT_MS = 60 * 60_000;
/** 보관하는 실행 기록 수(넘으면 오래된 것부터 지움 · 서버를 다시 켜도 남음) */
export const KEEP_RUNS = 300;
/** 스크립트로도 막는 것: 비밀번호를 기다리며 멈추거나 되돌릴 수 없는 것 */
const HARD_BLOCK = [/\bsudo\b/, /\brm\s+-rf?\s+(\/|~|\$HOME)(\s|$)/];
/**
 * 실행 중 입력을 기다리는 명령(실행 패널은 입력을 못 받는다) → 터미널에서 연다.
 * 대화형 편집기·셸·REPL·원격 접속·비밀번호·확인 질문 등.
 */
const INTERACTIVE = [/^\s*(vim?|nvim|nano|emacs|less|more|top|htop|btop|man|tmux|screen)\b/, /^\s*ssh\s+(?:-\S+\s+)*[^\s-]\S*\s*$/, /^\s*(python3?|node|irb|psql|mysql|sqlite3|redis-cli|mongosh)\s*$/, /\b(read\s+-[a-z]*p|select\s+\w+\s+in)\b/, /\bnpm\s+init\b(?!.*-y)/, /\bgit\s+(commit(?!.*\s-[a-zA-Z]*m)|rebase\s+-i|add\s+-p)\b/, /\bclaude\s*$/, /\b(docker|kubectl)\s+exec\s+-[a-z]*i[a-z]*t/];
export function isInteractive(command: string): boolean { return INTERACTIVE.some((re) => re.test(command)); }

interface Row { id: string; project_id: string | null; name: string; command: string; cwd: string; confirm: number; sort: number; created_at: string; run_in?: string | null }
interface RunRow { id: number; script_id: string; command: string; cwd: string; started_at: string; finished_at: string | null; exit_code: number | null; by: 'local' | 'remote'; output: string; name: string | null; kind: string | null; waited_ms: number | null }
type Live = { child: ChildProcess | null; out: string; scriptId: string; pending: string; timer: NodeJS.Timeout | null; waiting: boolean; stopped: boolean; abort: AbortController };

/** 터미널에서 열라는 답(대화형·「터미널에서 실행」 설정) */
export interface OpenInTerminal { terminal: { cwd: string; command: string; name: string; groupId: string | null } }

/** 등록한 명령(스크립트)·명령 조각을 맥에서 돌리고 출력을 화면(실행 패널)으로 흘려보낸다. 한 항목은 한 번에 하나만. */
export class ScriptRunner {
  private live = new Map<number, Live>();

  constructor(private store: Store, private opts: {
    /** 무거운 명령은 자원 엔진의 무거운 명령 자리를 기다린다 */
    slots?: HeavySlots;
    /** 실패 알림(실행한 사람에게) */
    notify?: (title: string, body: string, url: string) => void;
    /** 명령 조각: 목록 · 그룹 폴더 */
    snippets?: () => TerminalSnippet[];
    groupCwd?: (groupId: string | null) => string | null;
  } = {}) {
    // 서버가 꺼질 때 돌던 실행은 중단으로 마감
    store.db.prepare("UPDATE script_runs SET finished_at = ?, exit_code = -1, output = output || ? WHERE finished_at IS NULL").run(nowIso(), `\n${st('[서버 재시작으로 중단됨]')}`);
  }

  private get db() { return this.store.db; }

  /** 지금 도는 명령 이름(재시작하면 꺼진다) */
  runningNames(): string[] { return [...this.live.values()].map((v) => this.get(v.scriptId)?.name ?? v.scriptId); }

  list(): ScriptView[] {
    const rows = this.db.prepare('SELECT * FROM scripts ORDER BY project_id, sort, created_at').all() as Row[];
    return rows.map((r) => this.view(r));
  }
  private view(r: Row): ScriptView {
    const last = this.db.prepare('SELECT id, script_id, command, cwd, started_at, finished_at, exit_code, by FROM script_runs WHERE script_id = ? ORDER BY id DESC LIMIT 1').get(r.id) as ScriptRunView | undefined;
    const running = [...this.live.entries()].find(([, v]) => v.scriptId === r.id)?.[0] ?? null;
    return { id: r.id, project_id: r.project_id, project_name: this.store.getProject(r.project_id)?.name ?? null, name: r.name, command: r.command, cwd: r.cwd, confirm: !!r.confirm, run_in: r.run_in === 'terminal' ? 'terminal' : 'panel', running_run_id: running, last_run: last ?? null };
  }
  get(id: string): Row | null { return (this.db.prepare('SELECT * FROM scripts WHERE id = ?').get(id) as Row | undefined) ?? null; }

  save(s: { id?: string; project_id: string | null; name: string; command: string; cwd?: string; confirm?: boolean; run_in?: 'panel' | 'terminal' }): ScriptView {
    const runIn = s.run_in === 'terminal' ? 'terminal' : 'panel';
    if (s.id && this.get(s.id)) {
      this.db.prepare('UPDATE scripts SET project_id = ?, name = ?, command = ?, cwd = ?, confirm = ?, run_in = ? WHERE id = ?').run(s.project_id, s.name, s.command, s.cwd ?? '', s.confirm ? 1 : 0, runIn, s.id);
    } else {
      const sort = (this.db.prepare('SELECT coalesce(max(sort), 0) + 1 n FROM scripts').get() as { n: number }).n;
      s.id = newId('sc');
      this.db.prepare('INSERT INTO scripts (id, project_id, name, command, cwd, confirm, sort, created_at, run_in) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(s.id, s.project_id, s.name, s.command, s.cwd ?? '', s.confirm ? 1 : 0, sort, nowIso(), runIn);
    }
    bus.changed('scripts');
    return this.view(this.get(s.id)!);
  }
  remove(id: string): boolean {
    if ([...this.live.values()].some((v) => v.scriptId === id)) throw new Error(st('돌고 있는 스크립트는 지울 수 없습니다'));
    const r = this.db.prepare('DELETE FROM scripts WHERE id = ?').run(id);
    this.db.prepare('DELETE FROM script_runs WHERE script_id = ?').run(id);
    bus.changed('scripts');
    return r.changes > 0;
  }

  /** 실행 폴더: 비우면 프로젝트 폴더, 상대 경로면 프로젝트 기준. 프로젝트 밖은 프로젝트 없는 스크립트만 */
  cwdOf(r: Row): string {
    const base = this.store.getProject(r.project_id)?.path ?? homedir();
    if (!r.cwd) return base;
    const expanded = r.cwd.replace(/^~(?=\/|$)/, homedir());
    const abs = isAbsolute(expanded) ? expanded : join(base, expanded);
    if (r.project_id && relative(base, abs).startsWith('..')) throw new Error(st('실행 폴더가 프로젝트 밖입니다'));
    return abs;
  }

  /** 스크립트 실행 → 실행 id, 또는 터미널에서 열라는 답 */
  run(id: string, by: 'local' | 'remote', opts: { forcePanel?: boolean } = {}): number | OpenInTerminal {
    const r = this.get(id);
    if (!r) throw new Error(st('없는 스크립트입니다'));
    const cwd = this.cwdOf(r);
    if (!opts.forcePanel && (r.run_in === 'terminal' || isInteractive(r.command))) return { terminal: { cwd, command: r.command, name: r.name, groupId: null } };
    const heavy = matchesAny(r.command, this.store.getProject(r.project_id)?.heavy_patterns ?? DEFAULT_HEAVY) !== null;
    return this.start({ scriptId: id, kind: 'script', name: r.name, command: r.command, cwd, by, heavy });
  }

  /** 명령 조각 실행(실행 패널) — 그룹 폴더(없으면 홈)에서. 채울 값({이름})은 values 로 */
  runSnippet(id: string, by: 'local' | 'remote', values: Record<string, string> = {}, opts: { forcePanel?: boolean } = {}): number | OpenInTerminal {
    const s = this.opts.snippets?.().find((x) => x.id === id);
    if (!s) throw new Error(st('없는 명령 조각입니다'));
    const command = s.command.replace(/\{([\w가-힣.-]+)\}/g, (_m, k: string) => values[k] ?? '');
    if (/\{[\w가-힣.-]+\}/.test(s.command) && Object.keys(values).length === 0) throw new Error(st('채울 값이 있는 명령 조각입니다 · 명령 조각 창에서 값을 넣어 실행하세요'));
    const cwd = this.opts.groupCwd?.(s.groupId) ?? homedir();
    if (!opts.forcePanel && (s.runIn === 'terminal' || isInteractive(command))) return { terminal: { cwd, command, name: s.name, groupId: s.groupId } };
    return this.start({ scriptId: `snippet:${id}`, kind: 'snippet', name: s.name, command, cwd, by, heavy: matchesAny(command, DEFAULT_HEAVY) !== null });
  }

  private start(o: { scriptId: string; kind: 'script' | 'snippet'; name: string; command: string; cwd: string; by: 'local' | 'remote'; heavy: boolean }): number {
    if ([...this.live.values()].some((v) => v.scriptId === o.scriptId)) throw new Error(st('이미 돌고 있습니다'));
    const bad = HARD_BLOCK.find((re) => re.test(o.command));
    if (bad) throw new Error(st('막힌 명령입니다({rule}) · 터미널에서 직접 실행하세요', { rule: bad.source }));
    if (!existsSync(o.cwd)) throw new Error(st('실행 폴더가 없습니다: {cwd}', { cwd: o.cwd }));
    const runId = Number(this.db.prepare('INSERT INTO script_runs (script_id, command, cwd, started_at, by, name, kind) VALUES (?, ?, ?, ?, ?, ?, ?)').run(o.scriptId, o.command, o.cwd, nowIso(), o.by, o.name, o.kind).lastInsertRowid);
    this.prune();
    const lv: Live = { child: null, out: '', scriptId: o.scriptId, pending: '', timer: null, waiting: false, stopped: false, abort: new AbortController() };
    this.live.set(runId, lv);
    bus.changed('scripts');
    const go = (release: (() => void) | null, waitedMs: number) => {
      if (waitedMs > 0) this.db.prepare('UPDATE script_runs SET waited_ms = ? WHERE id = ?').run(waitedMs, runId);
      lv.waiting = false;
      this.spawn(runId, lv, o, release);
    };
    if (o.heavy && this.opts.slots) {
      lv.waiting = true;
      const t0 = Date.now();
      this.opts.slots.acquire(`script:${runId}`, 'normal', false, lv.abort.signal).then((rel) => go(rel, Date.now() - t0), () => {
        this.finish(runId, lv, o, 130, st('[차례를 기다리다 멈춤]'));
      });
      bus.changed('scripts');
    } else go(null, 0);
    return runId;
  }

  private spawn(runId: number, lv: Live, o: { scriptId: string; name: string; command: string; cwd: string; by: string }, release: (() => void) | null): void {
    // 색은 화면(실행 패널)이 그린다 · 출력 속 토큰·비밀값은 가린다
    const child = spawn('/bin/zsh', ['-lc', o.command], { cwd: o.cwd, detached: true, env: { ...process.env, FORCE_COLOR: '1', CLICOLOR_FORCE: '1', CI: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
    lv.child = child;
    const flush = () => { lv.timer = null; if (lv.pending) { bus.emitEvent({ type: 'script_out', runId, chunk: lv.pending }); lv.pending = ''; } };
    const onData = (b: Buffer) => {
      const t = redact(b.toString('utf8'));
      lv.out += t; if (lv.out.length > MAX_OUT) lv.out = lv.out.slice(-MAX_OUT);
      lv.pending += t;
      if (!lv.timer) lv.timer = setTimeout(flush, 150);
    };
    child.stdout!.on('data', onData);
    child.stderr!.on('data', onData);
    const kill = setTimeout(() => { onData(Buffer.from(`\n${st('[1시간이 지나 멈춤]')}\n`)); this.stop(runId); }, TIMEOUT_MS);
    child.on('close', (code, signal) => {
      clearTimeout(kill);
      release?.();
      if (lv.timer) { clearTimeout(lv.timer); flush(); }
      this.finish(runId, lv, o, code ?? (signal ? 130 : -1));
    });
    child.on('error', (e) => onData(Buffer.from(`\n${st('[실행 오류] {msg}', { msg: e.message })}\n`)));
    log.info(`실행 ${o.name} (${o.by}) · ${o.cwd} · ${o.command.slice(0, 120)}`);
    bus.changed('scripts');
  }

  private finish(runId: number, lv: Live, o: { scriptId: string; name: string }, exit: number, note?: string): void {
    if (note) lv.out += `\n${note}\n`;
    this.db.prepare('UPDATE script_runs SET finished_at = ?, exit_code = ?, output = ? WHERE id = ?').run(nowIso(), exit, redact(lv.out), runId);
    this.live.delete(runId);
    log.info(`실행 끝 ${o.name} → ${exit}`);
    // 실패 알림: 사람이 멈춘 것은 빼고, 실행한 사람(사용자)에게
    if (exit !== 0 && !lv.stopped) {
      const lastErr = lv.out.trim().split('\n').reverse().find((l) => /error|fail|실패|오류|denied|not found|cannot/i.test(l)) ?? lv.out.trim().split('\n').pop() ?? '';
      this.opts.notify?.(st('실행 실패 · {name}', { name: o.name }), st('종료 코드 {code}{err}', { code: exit, err: lastErr ? ` · ${lastErr.slice(0, 160)}` : '' }), `/#run-${runId}`);
    }
    bus.changed('scripts');
  }

  stop(runId: number): boolean {
    const cur = this.live.get(runId);
    if (!cur) return false;
    cur.stopped = true;
    if (cur.waiting) { cur.abort.abort(); return true; }
    if (!cur.child?.pid) return false;
    try { process.kill(-cur.child.pid, 'SIGTERM'); } catch { /* 이미 끝남 */ }
    setTimeout(() => { if (this.live.has(runId) && cur.child?.pid) { try { process.kill(-cur.child.pid, 'SIGKILL'); } catch { /* 끝남 */ } } }, 5000);
    return true;
  }

  private runView(r: Omit<RunRow, 'output'> & { output?: string }, withOutput: boolean): ScriptRunView {
    const live = this.live.get(r.id);
    const name = r.name ?? (r.script_id.startsWith('snippet:') ? null : this.get(r.script_id)?.name ?? null);
    return {
      id: r.id, script_id: r.script_id, command: r.command, cwd: r.cwd, started_at: r.started_at, finished_at: r.finished_at, exit_code: r.exit_code, by: r.by,
      name: name ?? r.command.slice(0, 40), kind: r.kind === 'snippet' || r.script_id.startsWith('snippet:') ? 'snippet' : 'script', waiting: !!live?.waiting, waited_ms: r.waited_ms ?? null,
      ...(withOutput ? { output: live ? live.out : r.output ?? '' } : {}),
    };
  }
  getRun(runId: number): ScriptRunView | null {
    const r = this.db.prepare('SELECT * FROM script_runs WHERE id = ?').get(runId) as RunRow | undefined;
    return r ? this.runView(r, true) : null;
  }
  runs(scriptId: string, limit = 10): ScriptRunView[] {
    return (this.db.prepare('SELECT id, script_id, command, cwd, started_at, finished_at, exit_code, by, name, kind, waited_ms FROM script_runs WHERE script_id = ? ORDER BY id DESC LIMIT ?').all(scriptId, limit) as RunRow[]).map((r) => this.runView(r, false));
  }
  /** 최근 실행(스크립트·명령 조각 모두) — 실행 패널의 「최근 실행」 */
  recent(limit = 30): ScriptRunView[] {
    return (this.db.prepare('SELECT id, script_id, command, cwd, started_at, finished_at, exit_code, by, name, kind, waited_ms FROM script_runs ORDER BY id DESC LIMIT ?').all(Math.min(100, limit)) as RunRow[]).map((r) => this.runView(r, false));
  }
  private prune(): void {
    this.db.prepare('DELETE FROM script_runs WHERE id <= (SELECT id FROM script_runs ORDER BY id DESC LIMIT 1 OFFSET ?)').run(KEEP_RUNS);
  }

  /** 프로젝트의 package.json 스크립트(루트 + 한 단계 아래 폴더) — 버튼으로 바로 등록하려고 */
  npmScripts(projectPath: string): { dir: string; name: string; command: string }[] {
    const out: { dir: string; name: string; command: string }[] = [];
    const read = (dir: string) => {
      try {
        const pj = JSON.parse(readFileSync(join(projectPath, dir, 'package.json'), 'utf8')) as { scripts?: Record<string, string> };
        for (const [name, cmd] of Object.entries(pj.scripts ?? {})) out.push({ dir, name, command: cmd });
      } catch { /* package.json 없음 */ }
    };
    read('');
    try { for (const d of readdirSync(projectPath, { withFileTypes: true })) if (d.isDirectory() && !d.name.startsWith('.') && d.name !== 'node_modules' && existsSync(join(projectPath, d.name, 'package.json'))) read(d.name); } catch { /* 읽기 실패 */ }
    return out.slice(0, 300);
  }
}
