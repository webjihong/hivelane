/** 릴리스를 저장소 주인 계정으로(gh 활성 계정·전역 설정은 그대로) — release.ts 가 쓴다 */
/** 원격 주소(https·ssh)의 주인 계정 */
export function ownerOf(remoteUrl: string): string | null { return remoteUrl.match(/github\.com[:/]([^/]+)\//)?.[1] ?? null; }
/** 그 계정 토큰을 이 실행의 자식 프로세스에만: gh 는 GH_TOKEN, git 은 https 주소 바꿔 쓰기(환경 변수 설정 — ~/.gitconfig 는 안 건드림) */
export function authEnv(token: string): Record<string, string> {
  return { GH_TOKEN: token, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.https://x-access-token:${token}@github.com/.insteadOf`, GIT_CONFIG_VALUE_0: 'https://github.com/' };
}
