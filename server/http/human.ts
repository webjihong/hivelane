/**
 * 「사람이 화면에서 누른 요청」인가 — 상태를 바꾸는 모든 API·터미널 WebSocket 의 공통 관문(guard.ts)이 쓴다.
 * 헤더(X-Hivelane·Origin·Tailscale 신원)는 이 맥의 아무 프로세스나 흉내 낼 수 있다: 팀·총괄의 Bash 도 같은 맥·같은 계정에서 돈다.
 * 그래서 **연결의 반대쪽 프로세스**를 커널 정보로 찾아 본다(netstat 의 pid → 실제 실행 파일).
 *   로컬: Hivelane 앱·평소 쓰는 브라우저만. 서버가 띄운 것(세션·전용 브라우저)과 원격 조종용으로 띄운 브라우저는 거절
 *   원격: Tailscale 이 넘긴 것만 + 출발지가 이 맥이 아니어야 한다(이 맥에서 원격 주소로 접속해도 주인 계정으로 보인다)
 *   개발(npm run dev): 화면 서버(Vite)가 넘긴 것은 그 앞의 브라우저까지 거슬러 본다
 * 확인하지 못하면 거절한다. 통과한 연결(소켓)은 기억해 다음 요청부터 바로 지나간다.
 * 맥이 바쁘면 확인 명령이 늦을 수 있어: 연결이 몰리면 연결 표(netstat)를 함께 쓰고, 이미 통과한 브라우저 프로세스는 다시 다 보지 않으며,
 * 그래도 못 끝내면 BUSY 로 돌려준다 — **통과가 아니라** 「처리하지 않았으니 다시 보내라」는 뜻이다.
 */
import { networkInterfaces } from 'node:os';
import type { IncomingMessage } from 'node:http';
import { st } from '../i18n.ts';
import { execFile } from 'node:child_process';

export interface Proc { pid: number; ppid: number; uid: number; /** 실제 실행 파일(ps 의 이름은 속일 수 있어 lsof 로 읽는다) */ exe: string; args: string; /** 사파리의 네트워크 프로세스인가(다른 앱의 웹 화면도 같은 실행 파일을 쓴다) */ safari?: boolean; /** 앱을 화면 없이 Node 로 돌린 것인가 */ asNode?: boolean }

/** netstat -anv -p tcp 에서 127.0.0.1:<peer> → :<port> 연결을 가진 프로세스 */
export function peerPid(netstat: string, peer: number, port: number): number | null {
  for (const l of netstat.split('\n')) {
    const m = l.match(/^tcp\S*\s+\d+\s+\d+\s+(\S+)\.(\d+)\s+(\S+)\.(\d+)\s+ESTABLISHED\s+\d+\s+\d+\s+\d+\s+\d+\s+.*?:(\d+)\s+[0-9a-f]{5}\s/);
    if (m && Number(m[2]) === peer && Number(m[4]) === port) return Number(m[5]);
  }
  return null;
}

const CHROMIUM = /^\/(?:Users\/[^/]+\/)?Applications\/(Hivelane|Google Chrome(?: (?:Beta|Dev|Canary))?|Arc|Brave Browser|Microsoft Edge|Whale|Vivaldi|Opera|Chromium|Dia|Comet)\.app\//;
const FIREFOX = /^\/(?:Users\/[^/]+\/)?Applications\/(Firefox(?: Developer Edition)?|Zen(?: Browser)?)\.app\//;
const SAFARI = /^\/System\/.*\/com\.apple\.WebKit\.Networking$/;
const TAILSCALE = /^(\/Applications\/Tailscale\.app\/|\/Library\/SystemExtensions\/[^/]+\/io\.tailscale\.)/;
/** 프로그램이 조종하는 브라우저의 표시 */
const DRIVEN = /--(remote-debugging|headless|enable-automation|load-extension|remote-allow-origins|marionette|eval|require|import|inspect|user-data-dir)|\s-(e|r|marionette|headless)\b/;

/** chain: 연결한 프로세스부터 조상 순서. 사람 화면이 아니면 이유 */
export function whyNotHuman(chain: Proc[], serverPid: number, remote: boolean): string | null {
  const p = chain[0];
  if (!p) return '연결한 프로그램을 확인하지 못함';
  if (chain.some((x) => x.pid === serverPid)) return 'Hivelane 이 띄운 세션·전용 브라우저에서 온 요청';
  if (remote) return TAILSCALE.test(p.exe) || (p.uid === 0 && /\/tailscaled$/.test(p.exe)) ? null : `Tailscale 을 거치지 않은 원격 요청(${p.exe.split('/').pop()})`;
  if (SAFARI.test(p.exe)) return p.safari ? null : '사파리가 아닌 앱의 웹 화면에서 온 요청';
  const app = (p.exe.match(CHROMIUM) ?? p.exe.match(FIREFOX))?.[0];
  if (!app) return `화면이 아닌 프로그램에서 온 요청(${p.exe.split('/').pop()})`;
  // 앱 본체를 Node 로 돌리는 것(ELECTRON_RUN_AS_NODE)과 구분: 화면의 요청은 네트워크 도우미 프로세스에서 온다
  if (CHROMIUM.test(p.exe) && !(/ Helper(?: \([^)]+\))?$/.test(p.exe) && /--type=utility\b/.test(p.args))) return '화면이 아닌 프로그램에서 온 요청';
  const inApp = chain.filter((x) => x.exe.startsWith(app));
  const top = inApp.at(-1)!;
  if (top.ppid !== 1) return '다른 프로그램이 띄운 브라우저';
  if (CHROMIUM.test(p.exe) && top.pid === p.pid) return '본체를 찾을 수 없는 브라우저';
  if (inApp.some((x) => x.asNode)) return '화면이 아닌 프로그램에서 온 요청';
  if (DRIVEN.test(` ${top.args}`)) return '프로그램이 조종하는 브라우저';
  return null;
}

const bare = (ip: string): string => ip.trim().replace(/^\[|\]$/g, '').replace(/^::ffff:/i, '').toLowerCase();
const isTailnet = (ip: string): boolean => /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+$/.test(ip) || ip.startsWith('fd7a:115c:a1e0:');
/** 원격 요청의 출발지: Tailscale 이 적은 X-Forwarded-For 로 본다. 이 맥이거나 모르면 이유 */
export function whyNotAway(forwarded: string | undefined, own: string[]): string | null {
  const from = (forwarded ?? '').split(',').map(bare).filter(Boolean);
  const mine = own.map(bare).filter(isTailnet);
  if (!from.length || !from.every(isTailnet)) return '어느 기기에서 온 요청인지 확인하지 못함';
  if (!mine.length) return '이 맥의 Tailscale 주소를 확인하지 못함';
  return from.some((x) => mine.includes(x)) ? '이 맥에서 원격 주소로 보낸 요청' : null;
}

/** 확인 명령이 제때 끝나지 않음(맥이 바쁨). 반쪽 결과로 판단하지 않는다 */
class Late extends Error {}
const SEE_MS = 8000;
/** 읽기 명령의 출력. 못 찾아서 나는 실패(종료 코드 1)는 빈 글과 같게 보고, 시간 초과·실행 실패는 Late */
function see(cmd: string, args: string[]): Promise<string> {
  return new Promise((ok, no) => {
    execFile(cmd, args, { timeout: SEE_MS, maxBuffer: 32 * 1024 * 1024 }, (err, out) => {
      if (err && (err.killed || typeof err.code !== 'number')) no(new Late(cmd)); else ok(String(out));
    });
  });
}

export async function chainOf(pid: number): Promise<Proc[]> {
  const r = await see('/bin/ps', ['-axww', '-o', 'pid=,ppid=,uid=,args=']);
  const all = new Map(r.split('\n').flatMap((l) => { const m = l.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/); return m ? [[Number(m[1]), { pid: Number(m[1]), ppid: Number(m[2]), uid: Number(m[3]), args: m[4]! }] as const] : []; }));
  const out: Proc[] = [];
  for (let p = all.get(pid); p && p.pid > 1 && out.length < 40; p = all.get(p.ppid)) out.push({ ...p, exe: '' });
  // 실제 실행 파일: 첫 txt 항목. 다른 사용자(root) 것은 lsof 로 못 읽어 ps 이름을 쓴다(세션은 root 가 될 수 없다)
  const l = await see('/usr/sbin/lsof', ['-w', '-b', '-a', '-p', out.map((x) => x.pid).join(','), '-d', 'txt', '-Fn']);
  let cur = 0;
  for (const s of l.split('\n')) { if (s[0] === 'p') cur = Number(s.slice(1)); else if (s[0] === 'n') { const x = out.find((y) => y.pid === cur); if (x && !x.exe) x.exe = s.slice(1); } }
  const head = out[0];
  if (head && SAFARI.test(head.exe)) head.safari = /\/Library\/Containers\/com\.apple\.Safari(\/|\.)/.test((await see('/usr/sbin/lsof', ['-w', '-b', '-p', String(head.pid), '-Fn'])));
  for (const x of out) if (/^\/(?:Users\/[^/]+\/)?Applications\/Hivelane\.app\//.test(x.exe)) x.asNode = /\sELECTRON_RUN_AS_NODE=/.test((await see('/bin/ps', ['-wwE', '-o', 'command=', '-p', String(x.pid)])));
  for (const x of out) if (!x.exe && x.uid !== process.getuid?.()) x.exe = (await see('/bin/ps', ['-o', 'comm=', '-p', String(x.pid)])).trim();
  return out;
}

const UNKNOWN = '연결한 프로그램을 확인하지 못함';
const passed = new WeakSet<object>();
const sessions = new WeakSet<object>();
const checking = new WeakMap<object, Promise<string | null>>();

/** 맥이 바빠 확인을 끝내지 못함(처리하지 않고, 화면이 다시 보낸다) */
export const BUSY = '맥이 바빠 확인하지 못함';
const TRY_MS = 15_000;
const nap = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 지금부터의 연결 표. 이미 시작한 것은 이 연결보다 먼저일 수 있어 쓰지 않고, 아직 시작하지 않은 것은 여럿이 함께 쓴다 */
let running: Promise<string> | null = null;
let queued: Promise<string> | null = null;
function table(): Promise<string> {
  const start = () => { const p = see('/usr/sbin/netstat', ['-anv', '-p', 'tcp']); running = p; void p.catch(() => {}).finally(() => { if (running === p) running = null; }); return p; };
  if (!running) return start();
  return queued ??= running.catch(() => {}).then(() => { queued = null; return start(); });
}

/** 연결의 반대쪽 프로세스 번호. 표에 늦게 나타날 수 있어 몇 번 다시 본다 · 끝내 없으면 null */
async function peerOf(peer: number, port: number): Promise<number | null> {
  for (let i = 0; i < 3; i++) {
    if (i) await nap(150 * i);
    const pid = peerPid(await table(), peer, port);
    if (pid) return pid;
  }
  return null;
}
/** 늦어서 못 본 것만 제한 시간 안에서 다시 해 본다 */
async function patient<T>(fn: () => Promise<T>): Promise<T> {
  const end = Date.now() + TRY_MS;
  for (;;) try { return await fn(); } catch (e) { if (!(e instanceof Late) || Date.now() >= end) throw e; await nap(200); }
}
async function peerChain(peer: number, port: number): Promise<Proc[]> {
  const pid = await peerOf(peer, port);
  if (!pid) return [];
  const chain = await chainOf(pid);
  return chain[0]?.exe ? chain : chainOf(pid);
}

/** 이미 통과한 브라우저 프로세스(번호 → 태어난 시각). 번호가 돌려 쓰였으면 시각이 달라 다시 본다 */
const known = new Map<number, string>();
const born = async (pid: number): Promise<string> => (await see('/bin/ps', ['-o', 'lstart=,ppid=,uid=', '-p', String(pid)])).trim();

/** 개발용 화면 서버(Vite, 4311)가 넘긴 요청: 이 서버와 같은 `npm run dev` 에서 뜬 것이고 그 앞이 사람의 브라우저여야 한다 */
async function whyNotDev(chain: Proc[], from: string): Promise<string | null> {
  const mine = new Set((await chainOf(process.pid)).map((x) => x.pid));
  if (chain.some((x) => x.pid === process.pid)) return 'Hivelane 이 띄운 세션·전용 브라우저에서 온 요청';
  if (!/^\d+$/.test(from) || !chain.some((x) => mine.has(x.pid))) return '화면이 아닌 프로그램에서 온 요청';
  return whyNotHuman(await peerChain(Number(from), 4311), process.pid, false);
}

/** 이 요청이 사람 화면에서 온 것이 아니면 이유(확인 실패도 이유), 맞으면 null. dev: npm run dev 로 뜬 서버 */
export async function notHuman(req: IncomingMessage | undefined, remote: boolean, dev = false): Promise<string | null> {
  const s = req?.socket;
  if (!s?.remotePort || !s.localPort) return UNKNOWN;
  if (remote) {
    // 출발지는 요청마다 다를 수 있다(Tailscale 이 연결을 돌려쓴다)
    const why = whyNotAway(req!.headers['x-forwarded-for'] as string | undefined, Object.values(networkInterfaces()).flatMap((x) => x ?? []).map((x) => x.address));
    if (why) return why;
  }
  if (passed.has(s)) return null;
  const relay = dev && !remote ? String(req!.headers['x-hivelane-dev-peer'] ?? '') : '';
  const look = async (): Promise<string | null> => {
    try {
      if (relay) return await patient(async () => whyNotDev(await peerChain(s.remotePort!, s.localPort!), relay));
      return await patient(async () => {
        const pid = await peerOf(s.remotePort!, s.localPort!);
        if (!pid) return UNKNOWN;
        const at = await born(pid);
        // 로컬 브라우저만 기억한다. 태어난 시각을 먼저 읽고 조상을 보므로, 그 사이 바뀐 것은 다음에 어긋난다
        if (!remote && at && known.get(pid) === at) return null;
        let chain = await chainOf(pid);
        if (!chain[0]?.exe) chain = await chainOf(pid);
        const why = whyNotHuman(chain, process.pid, remote);
        if (!why && !remote && at) { if (known.size > 200) known.clear(); known.set(pid, at); } else known.delete(pid);
        return why;
      });
    } catch (e) { return e instanceof Late ? BUSY : UNKNOWN; }
  };
  if (relay) return look(); // 한 연결에 여러 브라우저의 요청이 섞일 수 있어 기억하지 않는다
  const p = checking.get(s) ?? look().then((why) => { if (!why) passed.add(s); checking.delete(s); return why; });
  if (!passed.has(s)) checking.set(s, p);
  return p;
}

/** 외부 연결 통로(/mcp-proxy): 이 서버가 직접 띄운 세션(또는 서버 자신)이 연 연결만. 세션 안에서 실행한 명령은 한 단계 아래라 걸러진다 */
export async function notSession(req: IncomingMessage | undefined): Promise<string | null> {
  const s = req?.socket;
  if (!s?.remotePort || !s.localPort) return UNKNOWN;
  if (sessions.has(s)) return null;
  try {
    const c = await patient(() => peerChain(s.remotePort!, s.localPort!));
    if (!c[0]) return UNKNOWN;
    if (c[0].pid !== process.pid && c[0].ppid !== process.pid) return `세션이 아닌 프로그램에서 온 요청(${c[0].exe.split('/').pop()})`;
    sessions.add(s);
    return null;
  } catch { return UNKNOWN; }
}

/** 화면에 보일 이유(괄호 속 프로그램 이름은 그대로) */
export const whyText = (why: string): string => `${st(why.replace(/\(.*\)$/, ''))}${why.match(/\(.*\)$/)?.[0] ?? ''}`;
export const notHumanText = (why: string): string => st('막았습니다: 사람이 보는 Hivelane 화면에서 온 요청이 아닙니다({why}). Hivelane 앱이나 평소 쓰는 브라우저에서 여세요.', { why: whyText(why) });
