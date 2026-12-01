import { mkdtempSync } from 'node:fs';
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
