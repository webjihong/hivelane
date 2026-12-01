/**
 * SSH 도우미 — 터미널의 SSH 서버·터널, 파일 창(SFTP 대신 ssh 로 목록·받기·올리기), AI 점검 실행.
 * - 접속은 맥의 ssh 를 그대로 쓴다(키는 ~/.ssh·ssh-agent, 비밀번호는 저장하지 않음).
 * - 같은 서버는 연결 하나를 나눠 쓴다(ControlMaster): 사용자가 터미널로 한 번 로그인해 두면
 *   파일 창·AI 점검은 비밀번호 없이 그 연결을 다시 쓴다. 연결이 없고 키도 없으면 BatchMode 라 바로 실패(멈추지 않음).
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type SshForward = { type: 'L' | 'R' | 'D'; spec: string };

/** 셸 인용(작은따옴표) */
export const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** 「user@host:port」·「host」(~/.ssh/config 별칭) → ssh 대상과 포트 */
export function parseTarget(raw: string): { dest: string; port: number | null } {
  const s = raw.trim();
  if (!s || /\s/.test(s) || s.startsWith('-')) throw new Error(`접속 대상이 올바르지 않습니다: ${raw}`);
  const m = s.match(/^(.*?)(?::(\d{1,5}))?$/);
  const dest = m?.[1] ?? s;
  const port = m?.[2] ? Number(m[2]) : null;
  if (!/^([\w.+-]+@)?[\w.-]+$/.test(dest)) throw new Error(`접속 대상이 올바르지 않습니다: ${raw}`);
  if (port !== null && (port < 1 || port > 65535)) throw new Error(`포트가 올바르지 않습니다: ${port}`);
  return { dest, port };
}

/** 「L 5432:localhost:5432」·「R 8080:localhost:3000」·「D 1080」 */
export function parseForward(raw: string): SshForward {
  const m = raw.trim().match(/^([LRD])\s+([\w.:\[\]-]+)$/i);
  if (!m) throw new Error(`포워딩 형식이 올바르지 않습니다(예: L 5432:localhost:5432 · D 1080): ${raw}`);
  const type = m[1]!.toUpperCase() as 'L' | 'R' | 'D';
  const spec = m[2]!;
  if (type === 'D' ? !/^(\d{1,5}|[\w.-]+:\d{1,5})$/.test(spec) : !/^([\w.-]+:)?\d{1,5}:[\w.\[\]-]+:\d{1,5}$/.test(spec)) {
    throw new Error(`포워딩 형식이 올바르지 않습니다(예: L 5432:localhost:5432 · D 1080): ${raw}`);
  }
  return { type, spec };
}

/** 같은 서버 연결을 나눠 쓰는 ssh 옵션 */
export function controlOpts(home: string): string[] {
  // 유닉스 소켓 경로는 104바이트를 넘으면 안 된다(cm- + 40자 해시) → 데이터 폴더가 길면 /tmp 아래 나만 쓰는 폴더로
  let dir = join(home, 'ssh');
  if (Buffer.byteLength(dir) + 45 > 100) dir = join('/tmp', `hl-ssh-${process.getuid?.() ?? 'u'}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return ['-o', 'ControlMaster=auto', '-o', `ControlPath=${join(dir, 'cm-%C')}`, '-o', 'ControlPersist=10m', '-o', 'ServerAliveInterval=30'];
}

/** 터미널로 쓸 ssh 실행 인자(대화형). command 가 있으면 접속 뒤 그 명령을 실행하고 셸로 남는다 */
export function sshArgs(o: { target: string; identity?: string; forward?: string; command?: string; home: string }): string[] {
  const { dest, port } = parseTarget(o.target);
  // 터널은 자기 연결을 따로 쓴다(공유 연결에 끼면 「already exists, disabling multiplexing」이 뜨고, 터미널을 닫을 때 같이 끊긴다)
  const args = o.forward?.trim() ? ['-o', 'ControlPath=none', '-o', 'ServerAliveInterval=30'] : [...controlOpts(o.home)];
  if (port) args.push('-p', String(port));
  if (o.identity?.trim()) args.push('-i', o.identity.trim().replace(/^~(?=\/)/, homedir()));
  if (o.forward?.trim()) {
    const f = parseForward(o.forward);
    args.push('-N', `-${f.type}`, f.spec, '-o', 'ExitOnForwardFailure=yes');
    args.push(dest);
    return args;
  }
  if (o.command?.trim()) args.push('-t', dest, `${o.command.trim()}; exec $SHELL -l`);
  else args.push(dest);
  return args;
}

/** 비대화형 ssh 인자(파일 창·AI 점검): 연결을 나눠 쓰고, 비밀번호를 묻지 않는다 */
export function batchArgs(o: { target: string; identity?: string; home: string }): string[] {
  const { dest, port } = parseTarget(o.target);
  const args = [...controlOpts(o.home), '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8'];
  if (port) args.push('-p', String(port));
  if (o.identity?.trim()) args.push('-i', o.identity.trim().replace(/^~(?=\/)/, homedir()));
  args.push(dest);
  return args;
}

/** ~/.ssh/config 의 Host 항목(와일드카드 제외) */
export function parseSshConfig(text: string): { alias: string; hostname?: string; user?: string; port?: number }[] {
  const out: { alias: string; hostname?: string; user?: string; port?: number }[] = [];
  let cur: (typeof out)[number][] = [];
  for (const line of text.split('\n')) {
    const m = line.trim().match(/^(\w+)\s*=?\s*(.+)$/);
    if (!m || line.trim().startsWith('#')) continue;
    const key = m[1]!.toLowerCase(), val = m[2]!.trim();
    if (key === 'host') {
      cur = val.split(/\s+/).filter((a) => !/[*?!]/.test(a)).map((alias) => ({ alias }));
      out.push(...cur);
    } else if (key === 'match') cur = [];
    else for (const h of cur) {
      if (key === 'hostname') h.hostname = val;
      else if (key === 'user') h.user = val;
      else if (key === 'port') h.port = Number(val) || undefined;
    }
  }
  return out;
}
export function readSshConfig(): ReturnType<typeof parseSshConfig> {
  const p = join(homedir(), '.ssh', 'config');
  try { return existsSync(p) ? parseSshConfig(readFileSync(p, 'utf8')) : []; } catch { return []; }
}

/**
 * AI 점검용으로 허용하는 「읽기만 하는」 명령인가.
 * 파이프(|)로 이어도 되지만 모든 조각이 허용 목록이어야 하고, 쓰기(>)·명령 바꿔치기($(), ``)·;·&& 같은 연결은 안 된다.
 */
const READ_ONLY = new Set([
  'uptime', 'hostname', 'whoami', 'id', 'date', 'uname', 'df', 'du', 'free', 'top', 'ps', 'pgrep', 'vmstat', 'iostat', 'mpstat', 'nproc', 'lscpu', 'lsblk', 'w', 'last', 'who',
  'ls', 'pwd', 'cat', 'head', 'tail', 'grep', 'egrep', 'zgrep', 'wc', 'sort', 'uniq', 'awk', 'cut', 'tr', 'stat', 'file', 'find', 'which', 'env', 'printenv', 'echo',
  'journalctl', 'dmesg', 'ss', 'netstat', 'ip', 'ifconfig', 'ping', 'dig', 'nslookup', 'host', 'curl', 'nc', 'lsof',
  'systemctl', 'service', 'docker', 'kubectl', 'pm2', 'git', 'nginx', 'node', 'npm', 'java', 'python3', 'redis-cli', 'mysqladmin',
]);
/** 하위 명령까지 보는 것들: 이 하위 명령만 허용 */
const SUB_OK: Record<string, RegExp> = {
  systemctl: /^(status|is-active|is-enabled|list-units|list-timers|show)\b/,
  service: /^\S+\s+status\b/,
  docker: /^(ps|logs|stats\s+--no-stream|inspect|images|info|version|top|compose\s+(ps|logs))\b/,
  kubectl: /^(get|describe|logs|top|version|cluster-info|events)\b/,
  pm2: /^(ls|list|status|logs\s+.*--nostream|describe|jlist)\b/,
  git: /^(status|log|diff|show|branch|remote\s+-v|rev-parse)\b/,
  nginx: /^-t\b/,
  node: /^(-v|--version)$/,
  npm: /^(-v|--version|ls)\b/,
  java: /^(-version|--version)$/,
  python3: /^(-V|--version)$/,
  'redis-cli': /^(ping|info)\b/,
  mysqladmin: /^(status|ping|version)\b/,
  curl: /^(-[sSIi]+\s+)*(-I|--head|-s|-sS|-i)\b/,
  find: /^(?!.*\s-(delete|exec|execdir|ok|fprint)\b)/,
  top: /^-b\b/,
  journalctl: /^(?!.*--(vacuum|rotate|flush))/,
};
export function isReadOnlyCommand(cmd: string): boolean {
  const c = cmd.trim();
  if (!c || c.length > 1000) return false;
  if (/[;&><`]|\$\(|\|\||\n/.test(c)) return false;
  return c.split('|').every((part) => {
    const p = part.trim().replace(/^sudo\s+-n\s+/, '');
    const [head = '', ...rest] = p.split(/\s+/);
    const name = head.split('/').pop()!;
    if (!READ_ONLY.has(name)) return false;
    const sub = SUB_OK[name];
    return sub ? sub.test(rest.join(' ')) : true;
  });
}

/** 명령 실행(인자 배열, 셸 없이) — 출력 상한·시간 제한 */
export function runCapture(cmd: string, args: string[], o: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; maxBytes?: number; input?: Buffer } = {}): Promise<{ code: number; out: string; err: string; timedOut: boolean }> {
  const max = o.maxBytes ?? 64 * 1024;
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { cwd: o.cwd, env: o.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '', timedOut = false;
    p.stdout.on('data', (d: Buffer) => { if (out.length < max) out += d.toString('utf8'); });
    p.stderr.on('data', (d: Buffer) => { if (err.length < 8192) err += d.toString('utf8'); });
    const t = setTimeout(() => { timedOut = true; p.kill('SIGKILL'); }, o.timeoutMs ?? 20_000);
    p.on('error', (e) => { clearTimeout(t); resolve({ code: -1, out, err: err || e.message, timedOut }); });
    p.on('close', (code) => { clearTimeout(t); resolve({ code: code ?? -1, out: out.slice(0, max), err, timedOut }); });
    if (o.input) p.stdin.end(o.input); else p.stdin.end();
  });
}

/** 원격 폴더 목록: GNU find 로 종류·크기·시각·이름, 안 되면 ls -1Ap */
export type RemoteEntry = { name: string; dir: boolean; size: number | null; mtime: number | null };
export function parseFindList(out: string): RemoteEntry[] {
  return out.split('\n').filter(Boolean).map((l) => {
    const [y, s, t, ...name] = l.split('\t');
    return { name: name.join('\t'), dir: y === 'd', size: Number(s) || 0, mtime: Math.round(Number(t) * 1000) || null };
  }).filter((e) => e.name && e.name !== '.' && e.name !== '..');
}
export function parseLsList(out: string): RemoteEntry[] {
  return out.split('\n').filter(Boolean).map((n) => ({ name: n.replace(/\/$/, ''), dir: n.endsWith('/'), size: null, mtime: null }));
}
export function remoteListCommand(path: string): string {
  const q = shQuote(path || '.');
  return `cd -- ${q} 2>/dev/null || { echo "__HL_NODIR__"; exit 3; }; pwd; (find . -mindepth 1 -maxdepth 1 -printf '%y\\t%s\\t%T@\\t%f\\n' 2>/dev/null || ls -1Ap)`;
}
