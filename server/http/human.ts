/**
 * 「사람이 화면에서 누른 요청」인가 — 슈퍼 권한 켜기·기간 바꾸기·안전 옵션 풀기에만 쓴다.
 * 헤더(X-Hivelane·Origin·Tailscale 신원)는 이 맥의 아무 프로세스나 흉내 낼 수 있다: 팀·총괄의 Bash 도 같은 맥·같은 계정에서 돈다.
 * 그래서 **연결의 반대쪽 프로세스**를 커널 정보로 찾아 본다(netstat 의 pid → 실제 실행 파일).
 *   로컬: Hivelane 앱·평소 쓰는 브라우저만. 서버가 띄운 것(세션·전용 브라우저)과 원격 조종용으로 띄운 브라우저는 거절
 *   원격: Tailscale 이 넘긴 것만 + 출발지가 이 맥이 아니어야 한다(이 맥에서 원격 주소로 접속해도 주인 계정으로 보인다)
 * 확인하지 못하면 거절한다(끄기는 이 확인을 거치지 않는다).
 */
import { networkInterfaces } from 'node:os';
import type { IncomingMessage } from 'node:http';
import { run } from '../util.ts';

export interface Proc { pid: number; ppid: number; uid: number; /** 실제 실행 파일(ps 의 이름은 속일 수 있어 lsof 로 읽는다) */ exe: string; args: string }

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
const DRIVEN = /--(remote-debugging|headless|enable-automation|load-extension|remote-allow-origins|marionette|eval|require|import|inspect)|\s-(e|r|marionette|headless)\b/;

/** chain: 연결한 프로세스부터 조상 순서. 사람 화면이 아니면 이유 */
export function whyNotHuman(chain: Proc[], serverPid: number, remote: boolean): string | null {
  const p = chain[0];
  if (!p) return '연결한 프로그램을 확인하지 못함';
  if (chain.some((x) => x.pid === serverPid)) return 'Hivelane 이 띄운 세션·전용 브라우저에서 온 요청';
  if (remote) return TAILSCALE.test(p.exe) || (p.uid === 0 && /\/tailscaled$/.test(p.exe)) ? null : `Tailscale 을 거치지 않은 원격 요청(${p.exe.split('/').pop()})`;
  if (SAFARI.test(p.exe)) return null;
  const app = (p.exe.match(CHROMIUM) ?? p.exe.match(FIREFOX))?.[0];
  if (!app) return `화면이 아닌 프로그램에서 온 요청(${p.exe.split('/').pop()})`;
  // 앱 본체를 Node 로 돌리는 것(ELECTRON_RUN_AS_NODE)과 구분: 화면의 요청은 네트워크 도우미 프로세스에서 온다
  if (CHROMIUM.test(p.exe) && !(/ Helper(?: \([^)]+\))?$/.test(p.exe) && /--type=utility\b/.test(p.args))) return '화면이 아닌 프로그램에서 온 요청';
  const inApp = chain.filter((x) => x.exe.startsWith(app));
  const top = inApp.at(-1)!;
  if (top.ppid !== 1) return '다른 프로그램이 띄운 브라우저';
  if (CHROMIUM.test(p.exe) && top.pid === p.pid) return '본체를 찾을 수 없는 브라우저';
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

export async function chainOf(pid: number): Promise<Proc[]> {
  const r = await run('/bin/ps', ['-axww', '-o', 'pid=,ppid=,uid=,args='], { timeoutMs: 5000 });
  const all = new Map(r.stdout.split('\n').flatMap((l) => { const m = l.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/); return m ? [[Number(m[1]), { pid: Number(m[1]), ppid: Number(m[2]), uid: Number(m[3]), args: m[4]! }] as const] : []; }));
  const out: Proc[] = [];
  for (let p = all.get(pid); p && p.pid > 1 && out.length < 40; p = all.get(p.ppid)) out.push({ ...p, exe: '' });
  // 실제 실행 파일: 첫 txt 항목. 다른 사용자(root) 것은 lsof 로 못 읽어 ps 이름을 쓴다(세션은 root 가 될 수 없다)
  const l = await run('/usr/sbin/lsof', ['-w', '-b', '-a', '-p', out.map((x) => x.pid).join(','), '-d', 'txt', '-Fn'], { timeoutMs: 5000 });
  let cur = 0;
  for (const s of l.stdout.split('\n')) { if (s[0] === 'p') cur = Number(s.slice(1)); else if (s[0] === 'n') { const x = out.find((y) => y.pid === cur); if (x && !x.exe) x.exe = s.slice(1); } }
  for (const x of out) if (!x.exe && x.uid !== process.getuid?.()) x.exe = (await run('/bin/ps', ['-o', 'comm=', '-p', String(x.pid)], { timeoutMs: 5000 })).stdout.trim();
  return out;
}

/** 이 요청이 사람 화면에서 온 것이 아니면 이유(확인 실패도 이유), 맞으면 null */
export async function notHuman(req: IncomingMessage | undefined, remote: boolean): Promise<string | null> {
  const s = req?.socket;
  if (!s?.remotePort || !s.localPort) return '연결한 프로그램을 확인하지 못함';
  try {
    if (remote) {
      const why = whyNotAway(req!.headers['x-forwarded-for'] as string | undefined, Object.values(networkInterfaces()).flatMap((x) => x ?? []).map((x) => x.address));
      if (why) return why;
    }
    const n = await run('/usr/sbin/netstat', ['-anv', '-p', 'tcp'], { timeoutMs: 5000 });
    const pid = peerPid(n.stdout, s.remotePort, s.localPort);
    return whyNotHuman(pid ? await chainOf(pid) : [], process.pid, remote);
  } catch { return '연결한 프로그램을 확인하지 못함'; }
}
