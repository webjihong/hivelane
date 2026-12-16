import { describe, expect, it } from 'vitest';
import { authEnv, ownerOf } from '../scripts/releaseAuth.ts';

describe('릴리스는 저장소 주인 계정으로', () => {
  it('원격 주소에서 주인 계정 · 토큰은 이 실행 환경 변수로만', () => {
    expect(ownerOf('https://github.com/webjihong/hivelane.git')).toBe('webjihong');
    expect(ownerOf('git@github.com:webjihong/hivelane.git')).toBe('webjihong');
    expect(ownerOf('/local/path')).toBeNull();
    expect(authEnv('T')).toEqual({ GH_TOKEN: 'T', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'url.https://x-access-token:T@github.com/.insteadOf', GIT_CONFIG_VALUE_0: 'https://github.com/' });
  });
});
