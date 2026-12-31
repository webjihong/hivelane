/** 바쁜 맥의 접속 확인: 늦으면 통과가 아니라 BUSY · 통과한 브라우저는 다시 다 보지 않되 번호가 돌려 쓰이면 다시 본다(ps·netstat·lsof 는 가짜) */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const HELPER = '/Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Helper.app/Contents/MacOS/Google Chrome Helper';
const w = vi.hoisted(() => ({ late: new Set<string>(), pid: 501, born: 'A', exe: '', runs: [] as string[] }));
vi.mock('node:child_process', async (orig) => ({
  ...(await orig<typeof import('node:child_process')>()),
  execFile: (cmd: string, args: string[], _o: unknown, cb: (e: unknown, out: string) => void) => {
    const name = cmd.split('/').pop()! + (args[0] === '-axww' ? ':all' : args[1]?.startsWith('lstart') ? ':born' : '');
    w.runs.push(name);
    if (w.late.has(name)) { setTimeout(() => cb(Object.assign(new Error('늦음'), { killed: true, code: null }), 'tcp4 0 0 잘린 출력'), 1); return; }
    const out = name === 'netstat' ? [6001, 6002, 6003].map((p) => `tcp4 0 0 127.0.0.1.${p} 127.0.0.1.4310 ESTABLISHED 1 2 3 4 app:${w.pid} 00102 0 0`).join('\n')
      : name === 'ps:all' ? `  1 0 0 /sbin/launchd\n  500 1 501 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome\n  ${w.pid} 500 501 ${w.exe} --type=utility`
      : name === 'ps:born' ? `${w.born} 500 501`
      : name === 'lsof' ? `p${w.pid}\nn${w.exe}\np500\nn/Applications/Google Chrome.app/Contents/MacOS/Google Chrome\n` : '';
    setTimeout(() => cb(null, out), 1);
  },
}));
const load = async () => { vi.resetModules(); return import('../server/http/human.ts'); };
const from = (port: number) => ({ socket: { remotePort: port, localPort: 4310 }, headers: {} }) as never;
const full = () => w.runs.filter((x) => x === 'ps:all').length;
beforeEach(() => { w.late.clear(); w.pid = 501; w.born = 'A'; w.exe = HELPER; w.runs = []; vi.restoreAllMocks(); });

describe('바쁜 맥의 접속 확인', () => {
  it('통과한 브라우저의 새 연결은 짧게 확인하고, 같은 번호라도 태어난 시각이 다르면 처음부터 다시 봐서 거절한다', async () => {
    const h = await load();
    expect(await h.notHuman(from(6001), false)).toBeNull();
    expect(full()).toBe(1);
    expect(await h.notHuman(from(6002), false)).toBeNull();
    expect(full()).toBe(1);
    w.born = 'B'; w.exe = '/usr/bin/curl';
    expect(await h.notHuman(from(6003), false)).toContain('curl');
    expect(full()).toBe(2);
  });
  it('거절한 프로그램은 기억하지 않는다', async () => {
    const h = await load();
    w.exe = '/usr/bin/curl';
    for (const p of [6001, 6002]) expect(await h.notHuman(from(p), false)).toContain('curl');
    expect(full()).toBe(2);
  });
  it('확인 명령이 한 번 늦으면 다시 해 보고, 끝내 늦으면 통과가 아니라 BUSY · 표에 없으면 거절', async () => {
    const h = await load();
    w.late.add('lsof');
    setTimeout(() => w.late.clear(), 60);
    expect(await h.notHuman(from(6001), false)).toBeNull();
    for (const cmd of ['netstat', 'ps:born', 'ps:all']) {
      const g = await load();
      w.late.clear(); w.late.add(cmd);
      let t = 0; const now = vi.spyOn(Date, 'now').mockImplementation(() => (t += 8000));
      expect(await g.notHuman(from(6002), false), cmd).toBe(g.BUSY);
      now.mockRestore();
    }
    w.late.clear();
    expect(await h.notHuman(from(7777), false)).toBeTruthy();
    expect(await h.notHuman(from(7777), false)).not.toBe(h.BUSY);
  });
});
