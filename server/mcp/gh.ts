/**
 * GitHub: 원격 MCP 는 동적 등록이 없어(로그인 서버 메타데이터에 registration_endpoint 없음, 2026-12-03 확인) 앱 등록 없이 OAuth 로그인을 할 수 없다.
 * 대신 이 맥에 이미 로그인된 gh CLI 의 토큰을 가져온다(「gh 로그인 가져오기」). 토큰은 키체인에만 넣고 화면·기록에 남기지 않는다.
 */
import { existsSync } from 'node:fs';
import { run } from '../util.ts';

/** 서비스(launchd)로 돌면 PATH 에 Homebrew 가 없을 수 있다 */
const ghBin = () => process.env.HIVELANE_GH || (['/opt/homebrew/bin/gh', '/usr/local/bin/gh'].find((p) => existsSync(p)) ?? 'gh');

export interface GhAccount { login: string; active: boolean; scopes: string[] }

/** gh auth status 에서 계정·권한 범위만(토큰은 읽지 않음) */
export async function ghAccounts(): Promise<{ installed: boolean; accounts: GhAccount[] }> {
  const r = await run(ghBin(), ['auth', 'status', '--hostname', 'github.com']).catch(() => null);
  const out = r ? `${r.stdout}\n${r.stderr}` : '';
  if (!out.trim()) return { installed: false, accounts: [] };
  return { installed: true, accounts: parseGhStatus(out) };
}

/** 그 계정의 토큰(키체인에 넣을 때만 잠깐 읽는다) */
export async function ghToken(login: string): Promise<string | null> {
  if (!/^[A-Za-z0-9-]{1,39}$/.test(login)) return null;
  const r = await run(ghBin(), ['auth', 'token', '--hostname', 'github.com', '-u', login]).catch(() => null);
  const tok = r?.code === 0 ? r.stdout.trim() : '';
  return tok || null;
}

/** gh auth status 출력 → 계정·활성·권한 범위 */
export function parseGhStatus(out: string): GhAccount[] {
  const accounts: GhAccount[] = [];
  let cur: GhAccount | null = null;
  for (const line of out.split('\n')) {
    const m = line.match(/Logged in to github\.com account (\S+)/);
    if (m) { cur = { login: m[1]!, active: false, scopes: [] }; accounts.push(cur); continue; }
    if (!cur) continue;
    if (/Active account:\s*true/.test(line)) cur.active = true;
    const s = line.match(/Token scopes:\s*(.*)$/);
    if (s) cur.scopes = (s[1] ?? '').split(',').map((x) => x.trim().replace(/^'|'$/g, '')).filter(Boolean);
  }
  return accounts;
}
