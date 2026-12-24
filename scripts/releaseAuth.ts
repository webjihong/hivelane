/** 릴리스·평소 push 를 저장소 주인 계정으로(gh 활성 계정·전역 설정은 그대로) — release.ts · push.ts 가 쓴다 */
import { execFileSync } from 'node:child_process';

/** 원격 주소(https·ssh)의 주인 계정 */
export function ownerOf(remoteUrl: string): string | null { return remoteUrl.match(/github\.com[:/]([^/]+)\//)?.[1] ?? null; }
/** 그 계정 토큰을 이 실행의 자식 프로세스에만: gh 는 GH_TOKEN, git 은 https 주소 바꿔 쓰기(환경 변수 설정 — ~/.gitconfig 는 안 건드림) */
export function authEnv(token: string): Record<string, string> {
  return { GH_TOKEN: token, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.https://x-access-token:${token}@github.com/.insteadOf`, GIT_CONFIG_VALUE_0: 'https://github.com/' };
}
/** 글에서 토큰을 가린다(git 오류가 바꿔 쓴 주소를 그대로 적을 때) */
export function hideToken(text: string, token: string | null): string { return token ? text.replaceAll(token, '***') : text; }
/** 저장소 주인 계정과 이 실행에만 쓸 환경 변수. 깃허브 주소가 아니면 빈 값, 토큰이 없으면 오류. 바꾸려면 HIVELANE_RELEASE_ACCOUNT=<계정> */
export function ownerAuth(root: string): { owner: string | null; token: string | null; env: Record<string, string> } {
  const owner = process.env.HIVELANE_RELEASE_ACCOUNT || ownerOf(execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: root, encoding: 'utf8' }).trim());
  if (!owner) return { owner: null, token: null, env: {} };
  let token = '';
  try { token = execFileSync('gh', ['auth', 'token', '-u', owner], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); } catch { /* 아래에서 알린다 */ }
  if (!token) throw new Error(`gh 에 ${owner} 계정 토큰이 없습니다. gh auth login 으로 ${owner} 계정을 추가하세요(활성 계정은 바꾸지 않아도 됩니다).`);
  return { owner, token, env: authEnv(token) };
}
