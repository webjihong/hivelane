/**
 * SSH 키(PEM) 관리 — 키는 ~/.ssh 에 그대로 두고(Hivelane DB 에 넣지 않음), 화면에서 보고·가져오고·권한을 고치고·에이전트에 넣는다.
 * - 목록: ~/.ssh 의 개인 키 파일(「PRIVATE KEY」 머리말) · 종류·지문(ssh-keygen -l) · 권한(남이 읽을 수 있으면 경고) · 에이전트에 있는지 · 쓰는 저장된 터미널
 * - 가져오기: 파일 내용을 받아 ~/.ssh/<이름> 으로 저장(0600, 같은 이름이 있으면 거절)
 * - 지우기는 하지 않는다(실수로 서버 접속을 잃지 않게 — Finder 에서 직접)
 */
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { runCapture } from './ssh.ts';

export interface SshKeyView {
  name: string;
  path: string;
  /** RSA·ED25519·ECDSA… (모르면 null) */
  type: string | null;
  bits: number | null;
  fingerprint: string | null;
  /** 지문을 못 읽음(암호가 걸린 키 등) */
  encrypted: boolean;
  /** 0600·0400 처럼 나만 읽을 수 있는가(아니면 ssh 가 거절한다) */
  permOk: boolean;
  mode: string;
  inAgent: boolean;
  /** 이 키를 쓰는 저장된 터미널 「그룹 › 이름」 */
  usedBy: string[];
  modifiedAt: string;
}

export const sshDir = (home = homedir()) => join(home, '.ssh');
const SKIP = /^(known_hosts.*|config|authorized_keys.*|.*\.pub|environment|rc)$/;

/** 파일 첫 부분이 개인 키인가 */
export function isPrivateKeyText(head: string): boolean {
  return /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(head) || head.startsWith('PuTTY-User-Key-File');
}

/** 「256 SHA256:abc... comment (ED25519)」 → 종류·비트·지문 */
export function parseFingerprint(line: string): { bits: number | null; fingerprint: string | null; type: string | null } {
  const m = line.trim().match(/^(\d+)\s+(\S+)\s+.*\(([^)]+)\)\s*$/);
  return m ? { bits: Number(m[1]), fingerprint: m[2]!, type: m[3]! } : { bits: null, fingerprint: null, type: null };
}

export async function listKeys(usedBy: (path: string) => string[], dir = sshDir()): Promise<SshKeyView[]> {
  if (!existsSync(dir)) return [];
  const agent = await runCapture('ssh-add', ['-l'], { timeoutMs: 3000 });
  const inAgent = new Set(agent.out.split('\n').map((l) => parseFingerprint(l).fingerprint).filter(Boolean) as string[]);
  const out: SshKeyView[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (SKIP.test(name) || name.startsWith('.')) continue;
    const path = join(dir, name);
    let st;
    try { st = statSync(path); } catch { continue; }
    if (!st.isFile() || st.size > 64 * 1024) continue;
    let head = '';
    try { head = readFileSync(path, 'utf8').slice(0, 200); } catch { continue; }
    if (!isPrivateKeyText(head)) continue;
    // 지문: .pub 이 있으면 그것으로(암호 걸린 키도), 없으면 개인 키로(암호가 걸렸으면 실패)
    const pub = existsSync(`${path}.pub`) ? `${path}.pub` : path;
    const fp = await runCapture('ssh-keygen', ['-l', '-f', pub], { timeoutMs: 4000, input: Buffer.from('') });
    const parsed = parseFingerprint(fp.out.split('\n')[0] ?? '');
    const mode = (st.mode & 0o777).toString(8).padStart(3, '0');
    out.push({
      name, path, ...parsed, encrypted: fp.code !== 0 && !parsed.fingerprint && /ENCRYPTED|Proc-Type: 4,ENCRYPTED|aes|bcrypt/i.test(readFileSync(path, 'utf8').slice(0, 400)),
      permOk: (st.mode & 0o077) === 0, mode, inAgent: !!parsed.fingerprint && inAgent.has(parsed.fingerprint),
      usedBy: usedBy(path), modifiedAt: st.mtime.toISOString(),
    });
  }
  return out;
}

/** 키 파일 이름: 글자·숫자·.-_ 만, 숨김·경로 불가 */
export function validKeyName(name: string): boolean {
  return /^[\w][\w.-]{0,79}$/.test(name) && !SKIP.test(name);
}

/** 가져오기: ~/.ssh/<이름> 에 0600 으로(같은 이름 있으면 거절) */
export function importKey(name: string, text: string, dir = sshDir()): string {
  if (!validKeyName(name)) throw new Error(`키 이름이 올바르지 않습니다: ${name}`);
  if (!isPrivateKeyText(text.slice(0, 200))) throw new Error('개인 키 파일이 아닙니다(-----BEGIN … PRIVATE KEY----- 로 시작해야 합니다)');
  if (text.length > 64 * 1024) throw new Error('키 파일이 너무 큽니다');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, name);
  // wx: 이미 있으면 실패(덮어쓰지 않음) · 처음부터 0600
  const fd = openSync(path, 'wx', 0o600);
  try { writeSync(fd, text.endsWith('\n') ? text : `${text}\n`); } finally { closeSync(fd); }
  return path;
}

/** 권한을 나만 읽기·쓰기(0600)로 */
export function fixKeyPerm(name: string, dir = sshDir()): void {
  if (!validKeyName(name)) throw new Error(`키 이름이 올바르지 않습니다: ${name}`);
  chmodSync(join(dir, name), 0o600);
}

/** ssh-agent 에 넣기(맥 키체인에도 저장). 암호가 걸린 키는 터미널에서 직접 ssh-add 해야 한다 */
export async function addToAgent(name: string, dir = sshDir()): Promise<{ ok: boolean; message: string }> {
  if (!validKeyName(name)) throw new Error(`키 이름이 올바르지 않습니다: ${name}`);
  const path = join(dir, name);
  const r = await runCapture('ssh-add', ['--apple-use-keychain', path], { timeoutMs: 8000, env: { ...process.env, SSH_ASKPASS: '/usr/bin/false', SSH_ASKPASS_REQUIRE: 'force', DISPLAY: '' } });
  if (r.code === 0) return { ok: true, message: (r.err || r.out).trim() };
  const r2 = r.err.includes('illegal option') ? await runCapture('ssh-add', [path], { timeoutMs: 8000, env: { ...process.env, SSH_ASKPASS: '/usr/bin/false', SSH_ASKPASS_REQUIRE: 'force', DISPLAY: '' } }) : r;
  return { ok: r2.code === 0, message: (r2.err || r2.out).trim() };
}

/** 저장된 터미널의 키 경로(~ 포함)를 실제 경로로 */
export const expandKeyPath = (p: string) => resolve(p.trim().replace(/^~(?=$|\/)/, homedir()));
