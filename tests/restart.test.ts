/**
 * 서버 재시작(원격) — launchd 없이 볼 수 있는 것: 되돌릴 글 바꾸기 · DB 백업 · 횟수 제한 · 예약과 취소 · 새 턴 멈춤 · 권한.
 * 진짜 launchd 로 뜨고 되돌아오는 시험은 scripts/qa-restart.ts.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../server/config.ts';
import { openDb } from '../server/db/index.ts';
import { needsHuman } from '../server/http/guard.ts';
import { sandboxProfile } from '../server/restart/check.ts';
import { backupBeforeMigrate, cloneDb, launcherText, originOf, readJson, readOp, retarget, runtimeRoot, writeOp, type DbChanged, type Op } from '../server/restart/files.ts';
import { restartGate } from '../server/restart/gate.ts';
import { limitWhy, resultText, RestartManager } from '../server/restart/index.ts';
import type { Service } from '../server/restart/keep.ts';
import type { TurnResult, TurnSpec } from '../server/agents/runner.ts';
import { NullNotifier } from '../server/notify/index.ts';
import { Engine } from '../server/po/engine.ts';
import { PoHub } from '../server/po/hub.ts';
import { HeavySlots } from '../server/po/slots.ts';
import { Search } from '../server/search/index.ts';
import { Store } from '../server/store.ts';
import { Orchestrator, type TurnRunner } from '../server/teams/orchestrator.ts';
import type { TeamTools } from '../server/teams/tools.ts';
import type { RestartBusy } from '../shared/restart.ts';
import { testEnv } from './helpers.ts';

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'hl-rst-')); });
afterEach(() => { restartGate.hold = false; restartGate.booting = false; rmSync(home, { recursive: true, force: true }); vi.useRealTimers(); });

const op = (o: Partial<Op> = {}): Op => ({
  id: 'rs-1', phase: 'switching', mode: 'now', by: { from: 'remote', device: 'iPhone', login: 'me@example.com' }, at: new Date().toISOString(),
  from: { sha: 'a'.repeat(40), version: '1.0.0', boot: 'b', pid: 1 }, to: { sha: 'c'.repeat(40), version: '1.0.0' }, kept: 'k', label: 'l', domain: 'd', plist: 'p', port: 1, remotePort: 3, home, dbPath: join(home, 'hivelane.db'), errLog: null,
  launch: { file: 'f', reload: false, target: '', back: '' }, texts: { failTitle: '', failBody: '' }, ...o,
});

describe('띄우는 글 바꾸기', () => {
  it('껍데기 스크립트의 저장소 폴더만 바꾼다 — 이름이 비슷한 폴더·node 경로·따옴표 든 폴더', () => {
    const t = launcherText("/Users/x/it's/hivelane", '/opt/node/bin/node');
    const r = retarget({ file: 'f', reload: false, text: `${t}# /Users/x/it'\\''s/hivelane-old/a\n` }, "/Users/x/it's/hivelane", '/h/fallback/k/root');
    expect(r).toContain("cd '/h/fallback/k/root' && exec '/opt/node/bin/node' --import '/h/fallback/k/root/node_modules/tsx/");
    expect(r).toContain("'/h/fallback/k/root/server/index.ts'");
    expect(r).toContain('hivelane-old/a');
  });
  it('plist 는 XML 규칙으로(앱 폴더 이름에 &)', () => {
    const r = retarget({ file: 'f', reload: true, text: '<string>/A&amp;B/Hivelane.app/Contents/MacOS/Hivelane</string><string>/A&amp;B/Hivelane.app</string>' }, '/A&B/Hivelane.app', '/k/Hivelane.app');
    expect(r).toBe('<string>/k/Hivelane.app/Contents/MacOS/Hivelane</string><string>/k/Hivelane.app</string>');
  });
  it('보관한 판에서 도는지 알아본다 · 앱은 .app 안의 실행 파일로 돌 때만', () => {
    const root = join(home, 'fallback', 'k1', 'root');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(home, 'fallback', 'k1', 'origin.json'), JSON.stringify({ id: 'k1', root: '/repo' }));
    expect(originOf(home, root)).toMatchObject({ id: 'k1', root: '/repo' });
    expect(originOf(home, '/repo')).toBeNull();
    expect(runtimeRoot('/Applications/Hivelane.app/Contents/MacOS/Hivelane', '/Applications/Hivelane.app/Contents/Resources/app', true)).toBe('/Applications/Hivelane.app');
    expect(runtimeRoot('/x/Electron.app/Contents/MacOS/Electron', '/repo', true)).toBeNull();
  });
});

describe('DB 구조가 바뀔 때', () => {
  it('새 구조가 있을 때만 바꾸기 전에 통째로 백업하고, 쓰던 기록(WAL)도 들어 있다', () => {
    const cfg = { home, dbPath: join(home, 'hivelane.db') };
    expect(backupBeforeMigrate(cfg, null)).toBeNull(); // DB 가 아직 없음
    const db = openDb(cfg.dbPath);
    db.pragma('wal_autocheckpoint = 0');
    db.exec("CREATE TABLE t (x); INSERT INTO t VALUES ('마지막 기록')");
    expect(backupBeforeMigrate(cfg, null)).toBeNull(); // 바뀔 것 없음
    const r = backupBeforeMigrate(cfg, op(), [{ id: 1, name: '있음' }, { id: 9001, name: '새 구조' }])!;
    expect(r).toMatchObject({ op: 'rs-1', added: ['새 구조'] });
    const b = new Database(r.backup, { readonly: true });
    expect(b.prepare('SELECT x FROM t').get()).toEqual({ x: '마지막 기록' });
    b.close(); db.close();
    expect(readJson<DbChanged>(join(home, 'restart', 'db-changed.json'))?.backup).toBe(r.backup);
  });
  it('백업은 3개까지만 · 다른 백업은 지우지 않는다', () => {
    const cfg = { home, dbPath: join(home, 'hivelane.db') };
    openDb(cfg.dbPath).close();
    mkdirSync(join(home, 'backups'));
    for (const n of ['pre-restart-2020-1.db', 'pre-restart-2020-2.db', 'pre-restart-2020-3.db', 'pre-cost-recalc-1.db']) writeFileSync(join(home, 'backups', n), '');
    backupBeforeMigrate(cfg, null, [{ id: 9001, name: 'x' }]);
    const left = readdirSync(join(home, 'backups'));
    expect(left.filter((n) => n.startsWith('pre-restart-'))).toHaveLength(3);
    expect(left).toContain('pre-cost-recalc-1.db');
  });
  it('복제하는 동안 쓰기 잠금을 풀어 준다', () => {
    const db = openDb(join(home, 'a.db'));
    cloneDb(db, join(home, 'a.db'), join(home, 'b.db'));
    expect(() => db.exec('CREATE TABLE y (x)')).not.toThrow();
    db.close();
  });
});

describe('되풀이 방지', () => {
  const to = { sha: 'c'.repeat(40), version: '1.0.0' };
  const old = new Date(Date.now() - 5 * 3600_000).toISOString();
  it('같은 코드로 되돌아온 적이 있으면 자동은 1번, 사람은 2번 뒤 막는다 · 새 커밋이면 풀린다', () => {
    const one = [op({ phase: 'rolled-back', at: old })];
    expect(limitWhy(one, to, true)).toBeTruthy();
    expect(limitWhy(one, to, false)).toBeNull();
    expect(limitWhy([...one, op({ phase: 'failed', at: old })], to, false)).toContain('ccccccc');
    expect(limitWhy([...one, ...one], { ...to, sha: 'd'.repeat(40) }, false)).toBeNull();
  });
  it('한 시간에 5번까지 · 시작도 못 한 것은 세지 않는다', () => {
    const now = Array.from({ length: 5 }, () => op({ phase: 'done' }));
    expect(limitWhy(now, to, false)).toBeTruthy();
    expect(limitWhy(now.map((o) => ({ ...o, phase: 'aborted' as const })), to, false)).toBeNull();
    expect(limitWhy(now.map((o) => ({ ...o, at: old })), to, false)).toBeNull();
  });
});

function manager(busy: () => RestartBusy[] = () => []) {
  const cfg = loadConfig({ HIVELANE_HOME: home, HIVELANE_PORT: '4999' });
  const store = new Store(openDb(cfg.dbPath));
  const calls = { shutdown: 0, release: 0, notes: [] as string[] };
  const service: Service = { label: 'com.webjihong.hivelane.qa', domain: 'gui/0', plist: '/none', errLog: null, launch: { file: '/none', reload: false, text: launcherText('/repo', process.execPath) } };
  const m = new RestartManager({ cfg, store, busy, shutdown: () => { calls.shutdown++; }, notify: (t, b) => { calls.notes.push(`${t}: ${b}`); }, onChange: () => {}, release: () => { calls.release++; }, service: async () => service });
  Object.assign(m, { service }); // start() 없이(진짜로 보관하지 않게)
  return { m, calls, cfg };
}
const ME = { from: 'remote' as const, device: 'iPhone', login: 'me@example.com' };

describe('예약', () => {
  it('되돌릴 판이 없으면 재시작하지 않고 이유를 알린다 — 예약은 풀린다', async () => {
    const { m, calls } = manager();
    m.reserve(ME);
    await vi.waitFor(() => expect(calls.notes.length).toBe(1), { timeout: 15_000 });
    expect(calls.notes[0]).toMatch(/되돌릴 판|Build to go back/);
    expect(m.brief().plan).toBeNull();
    expect(calls.shutdown).toBe(0);
    expect(m.view().check?.items.find((i) => i.key === 'kept')?.level).toBe('bad');
    expect(m.view().check?.items.some((i) => i.key === 'trial')).toBe(false); // 기본 점검에 걸리면 띄워 보지도 않는다
  }, 20_000);
  it('기다리는 것을 보여 주고, 새 턴 멈춤을 켜고 끄고, 취소하면 풀어 준다', () => {
    const { m, calls } = manager(() => [{ kind: 'team', name: '결제팀', note: '', wait: true }, { kind: 'browser', name: '본사', note: '', wait: false }]);
    expect(() => m.cancel(ME)).toThrow();
    m.reserve(ME, { hold: true });
    expect(() => m.reserve(ME)).toThrow();
    expect(restartGate.hold).toBe(true);
    expect(m.brief().plan).toMatchObject({ hold: true, by: { device: 'iPhone' }, busy: [{ name: '결제팀' }] });
    m.cancel(ME);
    expect(restartGate.hold).toBe(false);
    expect(calls.release).toBe(1);
    expect(m.brief().plan).toBeNull();
  });
});

describe('새 턴 멈춤', () => {
  /** 턴마다 풀어 줄 때까지 멈춰 있는 가짜 실행기 */
  function world() {
    const { cfg, store } = testEnv();
    const turns: { who: string; prompt: string }[] = [];
    let free: (() => void)[] = [];
    const runner: TurnRunner = {
      async runTurn(spec: TurnSpec): Promise<TurnResult> {
        turns.push({ who: spec.team?.name ?? '총괄', prompt: spec.prompt });
        await new Promise<void>((r) => { free.push(r); });
        if (spec.team?.lifetime === 'task') (spec.toolsImpl as TeamTools).report('done', '끝냄');
        return { ok: true, subtype: 'success', text: '답', error: null, costUsd: 0, sessionId: `s-${spec.agent.id}`, interrupted: false, contextTokens: 1 };
      },
    };
    const slots = new HeavySlots(2), notifier = new NullNotifier();
    const orch = new Orchestrator({ cfg, store, runner, slots, notifier });
    const engine = new Engine({ store, orch, slots, sampler: { cpu: () => 10, mem: async () => 30, procs: async () => [] }, notifier });
    return { cfg, store, orch, engine, turns, make: () => new Orchestrator({ cfg, store, runner, slots, notifier }), po: () => new PoHub({ cfg, store, runner, orch, search: new Search(store), notifier }), go: () => { const f = free; free = []; f.forEach((x) => x()); } };
  }
  const st1 = (w: ReturnType<typeof world>, name: string) => w.orch.createStanding({ project_id: null, name, template_id: 'tpl-dev', brief: '상시' } as never).id;
  const task = (w: ReturnType<typeof world>) => { const p = w.store.insertProposal({ project_id: null, title: '일', instruction: 'x', brief: 'x', template_id: 'tpl-dev', roles: w.store.getTemplate('tpl-dev')!.roles, priority: 'normal', budget_usd: null, note: '' }); return w.orch.createFromProposal(p.id).id; };
  const until = (f: () => boolean) => vi.waitFor(() => { if (!f()) throw new Error('아직'); }, { timeout: 5000, interval: 10 });

  it('지금 턴은 끝까지 · 새 지시는 받아 두고 · 대기열 팀은 시작하지 않음 → 다시 뜬 서버가 이어서 처리', async () => {
    const w = world();
    const a = st1(w, '가');
    w.orch.message(a, '첫 지시');
    await until(() => w.turns.length === 1);
    restartGate.hold = true;
    w.orch.message(a, '도중 지시'); // 돌고 있는 팀
    const t = task(w);
    await w.engine.tick();
    expect(w.store.getTeam(t)!.state).toBe('queued');
    w.go();
    await until(() => !w.orch.isRunning(a));
    expect(w.store.getTeam(a)).toMatchObject({ state: 'paused', pause_kind: 'restart' });
    w.orch.message(a, '멈춘 뒤 지시');
    await new Promise((r) => setTimeout(r, 50));
    expect(w.turns).toHaveLength(1);
    // 새 서버
    restartGate.hold = false;
    const next = w.make();
    next.recover();
    for (let i = 0; i < 4; i++) { await until(() => w.turns.length > 1); w.go(); await new Promise((r) => setTimeout(r, 40)); }
    const after = w.turns.slice(1).map((x) => x.prompt).join('\n');
    expect(after).toContain('도중 지시');
    expect(after).toContain('멈춘 뒤 지시');
    expect(w.store.getTeam(a)!.pause_kind).toBeNull();
  });

  it('취소하면 멈춘 팀·총괄이 남겨 둔 것부터 이어서 한다', async () => {
    const w = world();
    const a = st1(w, '가');
    const po = w.po();
    restartGate.hold = true;
    po.say('총괄에게 한 말');
    w.orch.message(a, '팀에 한 말');
    await until(() => w.store.getTeam(a)!.pause_kind === 'restart');
    expect(w.turns).toHaveLength(0);
    restartGate.hold = false;
    w.orch.releaseRestart(); po.poke();
    await until(() => w.turns.length === 2);
    expect(w.turns.map((x) => x.prompt).join('\n')).toMatch(/팀에 한 말[\s\S]*총괄에게 한 말|총괄에게 한 말[\s\S]*팀에 한 말/);
    w.go();
    await po.stop();
  });
});

describe('다시 뜬 서버', () => {
  it('감시자가 확인할 때까지 기다린다', async () => {
    const { m, cfg } = manager();
    writeOp(cfg.home, op({ guardian: { pid: process.pid, at: '' } }));
    expect(RestartManager.pending(cfg.home)).toBe(true);
    let ok = false;
    const p = m.waitConfirmed().then(() => { ok = true; });
    await new Promise((r) => setTimeout(r, 900));
    expect(ok).toBe(false);
    writeOp(cfg.home, op({ phase: 'confirmed' }));
    await p;
    expect(RestartManager.pending(cfg.home)).toBe(false);
  });
  it('감시자가 사라졌으면(맥이 꺼졌다 켜짐) 멈춰 있지 않고 진행한다', async () => {
    const { m, cfg } = manager();
    writeOp(cfg.home, op({ guardian: { pid: 999_999, at: '' } }));
    await m.waitConfirmed(60_000, 500);
    expect(readOp(cfg.home)).toMatchObject({ phase: 'aborted', result: { why: 'guardian' } });
  });
  it('결과 글: 성공·되돌림(DB 손실)·실패', () => {
    expect(resultText(op({ phase: 'done', result: { sha: 'c'.repeat(40) } }))).toMatchObject({ level: 'good', body: expect.stringContaining('ccccccc') });
    const back = resultText(op({ phase: 'rolled-back', result: { why: 'crash', sha: 'a'.repeat(40), error: 'Error: x', dbFrom: '2026-12-26T00:00:00Z' } }));
    expect(back.level).toBe('crit');
    expect(back.body).toContain('aaaaaaa');
    expect(back.body).toContain('Error: x');
    expect(back.body.split('\n')).toHaveLength(3);
    expect(resultText(op({ phase: 'failed' })).level).toBe('crit');
  });
});

it('재시작 API 는 모두 사람 화면에서만 — 예외 목록에 없다', () => {
  for (const [m, p] of [['POST', '/api/restart'], ['POST', '/api/restart/check'], ['POST', '/api/restart/hold'], ['DELETE', '/api/restart']] as const) expect(needsHuman(m, p)).toBe(true);
});

it('시험 기동 샌드박스: 나가는 연결·폴더 밖 쓰기·남의 프로세스에 신호를 막는다', () => {
  const p = sandboxProfile('/x "y"/trial');
  expect(p).toContain('(deny network-outbound)');
  expect(p).toContain('(allow file-write* (subpath "/x \\"y\\"/trial") (subpath "/dev"))');
  expect(p.indexOf('(deny file-write*)')).toBeLessThan(p.indexOf('(allow file-write*'));
  expect(p).toContain('(deny signal)');
});

it('감시자는 저장소·패키지를 하나도 불러오지 않는다(새 코드가 망가져도 돌아야 한다)', () => {
  const src = readFileSync(join(import.meta.dirname, '..', 'server', 'restart', 'guardian.mjs'), 'utf8');
  const from = [...src.matchAll(/from '([^']+)'/g)].map((m) => m[1]!);
  expect(from.length).toBeGreaterThan(2);
  expect(from.every((x) => x.startsWith('node:'))).toBe(true);
  expect(src).not.toMatch(/import\(/);
});

describe('화면', () => {
  const g = globalThis as Record<string, unknown>;
  g.localStorage ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  g.window ??= { addEventListener: () => {}, removeEventListener: () => {}, scrollTo: () => {}, matchMedia: () => ({ matches: false, addEventListener: () => {} }) };
  g.location ??= { hash: '', search: '', pathname: '/', href: 'http://localhost/' };
  g.history ??= { replaceState: () => {} };
  const v = { version: '1.9.0', sha: 'a'.repeat(40) };
  const base = { supported: true, why: null, running: v, target: v, stale: false, onFallback: false, plan: null, op: null, last: null };
  it('띠: 옛 서버(restart 없음)·엉뚱한 값이면 단추 없이 · 새 코드·예약·진행·되돌림', async () => {
    const { RestartBar } = await import('../web/src/Restart.tsx');
    const { API_VERSION } = await import('../shared/apiVersion.ts');
    const draw = (restart: unknown, api = API_VERSION) => renderToString(createElement(RestartBar, { snap: { api, restart } as never }));
    for (const x of [undefined, null, 'x', {}, { supported: true }]) { expect(draw(x)).toBe(''); expect(draw(x, 20)).toContain('restart-bar'); expect(draw(x, 20)).not.toContain('#restart'); }
    expect(draw(base)).toBe('');
    expect(draw({ ...base, stale: true, target: { ...v, sha: 'b'.repeat(40) } })).toContain('#restart');
    expect(draw({ ...base, plan: { at: '', by: ME, hold: false, holdUntil: null, checking: false, busy: [{ kind: 'team', name: '결제팀', note: '', wait: true }] } })).toContain('결제팀');
    const o = { id: 'x', phase: 'rolled-back', mode: 'now', by: ME, at: new Date().toISOString(), finishedAt: new Date().toISOString(), from: v, to: v, result: { sha: v.sha } };
    expect(draw({ ...base, op: { ...o, phase: 'switching' } })).toContain('rs-run');
    expect(draw({ ...base, last: o })).toContain('rs-crit');
  });
});
