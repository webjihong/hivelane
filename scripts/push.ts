/**
 * 지금 커밋(HEAD)을 원격 main 에 올리기 — 어느 worktree·브랜치에서든:
 *   npm run push             # 원격 main 이 앞서 있지 않은지 보고 → 일반 push
 *   npm run push -- --dry    # 올릴 커밋만 보여 줌
 * 저장소 주인 계정 토큰을 이 실행에만 쓴다(gh 활성 계정·전역 git 설정은 그대로 — releaseAuth.ts).
 * 대상은 main 하나, 강제 push 없음.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { hideToken, ownerAuth } from './releaseAuth.ts';

const ROOT = join(import.meta.dirname, '..');
const args = process.argv.slice(2);
const fail = (m: string): never => { console.error(`✗ ${m}`); process.exit(1); };
if (args.some((a) => a !== '--dry')) fail('쓸 수 있는 옵션은 --dry 뿐입니다. 대상은 늘 main 입니다.');

const auth = (() => { try { return ownerAuth(ROOT); } catch (e) { return fail((e as Error).message); } })();
/** git 이 주소를 오류에 적어도 토큰은 보이지 않게 가려서 내보낸다 */
const git = (...a: string[]) => {
  const r = spawnSync('git', a, { cwd: ROOT, encoding: 'utf8', env: { ...process.env, ...auth.env } });
  return { ok: r.status === 0, out: hideToken(r.stdout ?? '', auth.token).trim(), err: hideToken(r.stderr ?? '', auth.token).trim() };
};

const f = git('fetch', 'origin', 'main');
if (!f.ok) fail(`git fetch 실패\n${f.err}`);
if (!git('merge-base', '--is-ancestor', 'origin/main', 'HEAD').ok) fail(`원격 main 에 여기 없는 커밋이 있습니다. git rebase origin/main 뒤 다시 하세요.\n${git('log', '--oneline', 'HEAD..origin/main').out}`);
const list = git('log', '--oneline', 'origin/main..HEAD').out;
if (!list) { console.log('✓ 올릴 커밋이 없습니다(원격 main 과 같음).'); process.exit(0); }
console.log(`올릴 커밋:\n${list}`);
if (args.includes('--dry')) process.exit(0);
const p = git('push', 'origin', 'HEAD:refs/heads/main');
if (!p.ok) fail(`git push 실패\n${p.err}`);
console.log(`${p.err}\n✓ main 에 올렸습니다(저장소 주인 계정 · gh 활성 계정은 그대로).`);
