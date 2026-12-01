import { mkdirSync, mkdtempSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkUpgrade } from '../server/http/termws.ts';
import { normalizeCwd, shellEnv, TerminalManager, type Pty, type SpawnPty, type TermMessage } from '../server/terminals.ts';
import { testEnv } from './helpers.ts';

/** 가짜 셸: 받은 입력을 그대로 돌려준다 */
function fakeSpawn(log: { cwd?: string; env?: Record<string, string>; killed: number; resized: [number, number][] }): SpawnPty {
  return (_shell, _args, opts) => {
    log.cwd = opts.cwd; log.env = opts.env;
    let onData: (d: string) => void = () => {};
    let onExit: (e: { exitCode: number }) => void = () => {};
    const p: Pty = {
      pid: 4242,
      onData(fn) { onData = fn; },
      onExit(fn) { onExit = fn; },
      write(d) { onData(`echo:${d}`); if (d === 'exit\r') onExit({ exitCode: 0 }); },
      resize(c, r) { log.resized.push([c, r]); },
      kill() { log.killed++; onExit({ exitCode: 1 }); },
    };
    return p;
  };
}

describe('터미널', () => {
  it('그룹을 만들고 그 폴더에서 터미널이 시작된다 · 이름은 그룹 이름 + 번호', async () => {
    const { store } = testEnv();
    const dir = mkdtempSync(join(tmpdir(), 'hl-term-'));
    const log = { killed: 0, resized: [] as [number, number][] } as { cwd?: string; env?: Record<string, string>; killed: number; resized: [number, number][] };
    let changed = 0;
    const m = new TerminalManager({ store, onChange: () => changed++, spawn: fakeSpawn(log), shell: '/bin/zsh' });
    const g = m.createGroup({ name: '쇼핑몰', cwd: dir });
    expect(m.groups()).toHaveLength(1);
    const a = await m.create({ groupId: g.id });
    const b = await m.create({ groupId: g.id });
    expect(log.cwd).toBe(dir);
    expect([a.name, b.name]).toEqual(['쇼핑몰 1', '쇼핑몰 2']);
    expect(m.aliveCount()).toBe(2);
    expect(changed).toBeGreaterThan(0);
    // 그룹은 설정에 남는다(새 관리자에서도 보인다)
    expect(new TerminalManager({ store, onChange: () => {} }).groups().map((x) => x.name)).toEqual(['쇼핑몰']);
  });

  it('붙으면 지금까지의 출력을 먼저 받고, 입력·크기·끝남이 전달된다', async () => {
    const { store } = testEnv();
    const log = { killed: 0, resized: [] as [number, number][] } as { cwd?: string; killed: number; resized: [number, number][] };
    const m = new TerminalManager({ store, onChange: () => {}, spawn: fakeSpawn(log) });
    const g = m.createGroup({ name: 'g', cwd: '' });
    const v = await m.create({ groupId: g.id });
    m.write(v.id, 'ls\r');
    const got: TermMessage[] = [];
    const off = m.attach(v.id, (x) => got.push(x));
    expect(got[0]).toEqual({ t: 'o', d: 'echo:ls\r' });
    m.resize(v.id, 120, 40);
    expect(log.resized).toEqual([[120, 40]]);
    m.write(v.id, 'exit\r');
    expect(got.at(-1)).toEqual({ t: 'x', code: 0 });
    expect(m.list()[0]!.alive).toBe(false);
    off();
    m.close(v.id);
    expect(m.list()).toHaveLength(0);
  });

  it('그룹을 지우면 그 안 터미널도 끈다', async () => {
    const { store } = testEnv();
    const log = { killed: 0, resized: [] as [number, number][] };
    const m = new TerminalManager({ store, onChange: () => {}, spawn: fakeSpawn(log) });
    const g = m.createGroup({ name: 'g' });
    await m.create({ groupId: g.id });
    m.deleteGroup(g.id);
    expect(log.killed).toBe(1);
    expect(m.list()).toHaveLength(0);
    expect(m.groups()).toHaveLength(0);
  });

  it('없는 폴더는 거절 · 비우면 홈 · ~ 는 홈', () => {
    expect(() => normalizeCwd('/no/such/dir/hl')).toThrow(/폴더가 없습니다/);
    expect(normalizeCwd('')).toBe(homedir());
    expect(normalizeCwd('~')).toBe(homedir());
  });

  it('셸 환경에서 서버 전용 값은 뺀다', () => {
    const env = shellEnv({ PATH: '/bin', ELECTRON_RUN_AS_NODE: '1', HIVELANE_HOME: '/x', NODE_ENV: 'production', HOME: '/h' });
    expect(env.PATH).toBe('/bin');
    expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(env.HIVELANE_HOME).toBeUndefined();
    expect(env.NODE_ENV).toBeUndefined();
    expect(env.TERM).toBe('xterm-256color');
  });

  it('WebSocket 접속 확인: 같은 출처만 · 원격은 주인 계정만', () => {
    const { store } = testEnv();
    const d = { store, port: 4310, remotePort: 4312 };
    const local = (h: Record<string, string>) => checkUpgrade({ headers: h, socket: { localPort: 4310 } }, d);
    expect(local({ host: '127.0.0.1:4310', origin: 'http://127.0.0.1:4310' })).toBeNull();
    expect(local({ host: '127.0.0.1:4310', origin: 'http://evil.example' })).toMatch(/origin/);
    expect(local({ host: '127.0.0.1:4310' })).toMatch(/origin/);
    expect(local({ host: 'evil.example:4310', origin: 'http://evil.example:4310' })).toMatch(/host/);
    const remote = (h: Record<string, string>) => checkUpgrade({ headers: h, socket: { localPort: 4312 } }, d);
    const rh = { host: 'mac.tail1.ts.net', origin: 'https://mac.tail1.ts.net' };
    expect(remote({ ...rh, 'tailscale-user-login': 'owner@example.com' })).toMatch(/remote/); // 주인 미등록
    store.saveSettings({ ownerLogin: 'owner@example.com' });
    expect(remote({ ...rh, 'tailscale-user-login': 'owner@example.com' })).toBeNull();
    expect(remote({ ...rh, 'tailscale-user-login': 'other@example.com' })).toMatch(/remote/);
    expect(remote(rh)).toMatch(/remote/);
  });
});

/* ---------- 2차: tmux 로 서버가 다시 시작해도 살아남기(이 맥에 tmux 가 있을 때만) ---------- */
import { findTmux, realTmux } from '../server/terminals.ts';

const tmuxBin = findTmux();
describe.skipIf(!tmuxBin)('터미널 tmux 유지', () => {
  it('서버가 내려가도(관리자 stopAll) 세션은 살고, 새 관리자가 되찾아 이어 쓴다 · 닫으면 세션도 끝난다', async () => {
    const { store, cfg } = testEnv();
    const sock = `hl-test-${process.pid}`;
    const tmux = realTmux(tmuxBin!, join(cfg.home, 'tmux'), sock);
    const dir = mkdtempSync(join(tmpdir(), 'hl-tmux-'));
    try {
      const m1 = new TerminalManager({ store, onChange: () => {}, tmux, shell: '/bin/sh' });
      const g = m1.createGroup({ name: 'g', cwd: dir });
      const v = await m1.create({ groupId: g.id, cols: 80, rows: 20 });
      expect(tmux.run(['has-session', '-t', v.id]).ok).toBe(true);
      expect(m1.view().persistent).toBe(true);
      expect(m1.fragileCount()).toBe(0);
      m1.stopAll(); // 서버 내려감
      expect(tmux.run(['has-session', '-t', v.id]).ok).toBe(true);

      const m2 = new TerminalManager({ store, onChange: () => {}, tmux, shell: '/bin/sh' });
      expect(m2.restore()).toBe(1);
      expect(m2.list().map((x) => x.name)).toEqual(['g 1']);
      let out = '';
      const off = m2.attach(v.id, (x) => { if (x.t === 'o') out += x.d; });
      await new Promise((r) => setTimeout(r, 800));
      m2.write(v.id, 'echo HL_$((6*7)); pwd\r');
      await new Promise((r) => setTimeout(r, 1200));
      expect(out).toContain('HL_42');
      expect(out).toContain(dir.replace(/^\/private/, '').split('/').pop());
      off();
      m2.close(v.id);
      expect(tmux.run(['has-session', '-t', v.id]).ok).toBe(false);
    } finally {
      tmux.run(['kill-server']);
    }
  }, 20000);
});

import { stripQueries } from '../server/terminals.ts';
describe('다시 그리기 정리', () => {
  it('터미널에 묻는 제어문(DA·DECRQM·DSR·색 묻기)은 빼고 나머지 출력은 그대로', () => {
    const raw = 'a\x1b[c\x1b[>c\x1b[?2026$p\x1b[6n\x1b]11;?\x07\x1b[31mred\x1b[0m\r\nb';
    expect(stripQueries(raw)).toBe('a\x1b[31mred\x1b[0m\r\nb');
  });
});

describe('터미널 그룹 저장·실행', () => {
  it('저장된 터미널로 그룹을 실행하면 이름·폴더대로 열고, 이미 열린 것은 건너뛴다 · 지금 열린 터미널을 저장할 수 있다', async () => {
    const { store } = testEnv();
    const root = mkdtempSync(join(tmpdir(), 'hl-grp-'));
    for (const d of ['api', 'site']) mkdirSync(join(root, d));
    const log = { killed: 0, resized: [] as [number, number][] };
    const cwds: string[] = [];
    const spawn: SpawnPty = (sh, args, opts) => { cwds.push(opts.cwd); return fakeSpawn(log)(sh, args, opts); };
    const m = new TerminalManager({ store, onChange: () => {}, spawn });
    const g = m.createGroup({ name: '로컬 서버', cwd: root });
    const saved = m.updateGroup(g.id, { items: [{ name: 'api', cwd: 'api', command: 'npm run dev' }, { name: 'site', cwd: 'site' }, { name: 'admin' }] });
    expect(saved.items!.map((x) => x.name)).toEqual(['api', 'site', 'admin']);
    expect(saved.items!.every((x) => x.id.startsWith('tp-'))).toBe(true);
    const r1 = await m.runGroup(g.id);
    expect(r1.opened.map((v) => v.name)).toEqual(['api', 'site', 'admin']);
    expect(cwds).toEqual([join(root, 'api'), join(root, 'site'), root]);
    const r2 = await m.runGroup(g.id);
    expect(r2).toEqual({ opened: [], skipped: 3 });
    // 이름 바꾸고 하나 더 연 뒤 「지금 열린 터미널 저장」 — 기존 항목의 시작 명령은 남는다
    m.rename(r1.opened[0]!.id, 'api-server');
    await m.create({ groupId: g.id, name: 'worker' });
    const g2 = m.saveOpenAsItems(g.id);
    expect(g2.items!.map((x) => [x.name, x.cwd, x.command])).toEqual([['api-server', 'api', 'npm run dev'], ['site', 'site', ''], ['admin', '', ''], ['worker', '', '']]);
    expect(() => m.updateGroup(g.id, { items: [{ name: ' ' }] })).toThrow(/이름/);
  });

  it.skipIf(!tmuxBin)('tmux 에서는 시작 명령을 세션에 바로 입력한다', async () => {
    const { store, cfg } = testEnv();
    const tmux = realTmux(tmuxBin!, join(cfg.home, 'tmux'), `hl-test-cmd-${process.pid}`);
    try {
      const m = new TerminalManager({ store, onChange: () => {}, tmux, shell: '/bin/sh' });
      const g = m.createGroup({ name: 'g', cwd: '' });
      m.updateGroup(g.id, { items: [{ name: 'calc', command: 'echo HL_$((7*6))' }] });
      const { opened } = await m.runGroup(g.id);
      await new Promise((r) => setTimeout(r, 1200));
      expect(tmux.run(['capture-pane', '-p', '-t', opened[0]!.id]).out).toContain('HL_42');
      m.stopAll();
    } finally { tmux.run(['kill-server']); }
  }, 20000);
});
