/**
 * 우리가 만든 임시 폴더 치우기. 서버·시험·점검 스크립트가 함께 쓴다.
 * 정상일 때는 만든 쪽이 끝나며 지우고, 여기서는 강제 종료로 남은 것만 치운다.
 */
import { lstatSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { duty } from './stall.ts';

export const DAY_MS = 86_400_000;

/** 폴더 안(심볼릭 링크는 따라가지 않음)까지 봐서 cut 뒤에 쓴 흔적이 있나 */
function touchedSince(path: string, cut: number): boolean {
  const s = lstatSync(path);
  if (s.mtimeMs > cut) return true;
  return s.isDirectory() && readdirSync(path).some((n) => touchedSince(join(path, n), cut));
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; } };

/**
 * root 바로 아래에서 이름이 re 에 맞고 하루 넘게 쓰지 않은 것만 지운다. re 의 첫 묶음은 만든 프로세스 번호(있으면 살아 있는 동안 남긴다).
 * 심볼릭 링크·남의 것은 건드리지 않고, 폴더 안의 링크는 링크만 지운다(가리키는 곳은 그대로). 확인하지 못한 것은 남긴다.
 */
export function sweepTemp(re: RegExp, o: { root?: string; maxAgeMs?: number; now?: number } = {}): string[] { return duty('임시 폴더 정리', () => sweep(re, o)); }
function sweep(re: RegExp, o: { root?: string; maxAgeMs?: number; now?: number }): string[] {
  const root = o.root ?? tmpdir();
  const cut = (o.now ?? Date.now()) - (o.maxAgeMs ?? DAY_MS);
  const gone: string[] = [];
  let names: string[] = [];
  try { names = readdirSync(root); } catch { return gone; }
  for (const name of names) {
    const m = re.exec(name);
    if (!m) continue;
    const p = join(root, name);
    try {
      const s = lstatSync(p);
      if (s.isSymbolicLink() || (process.getuid && s.uid !== process.getuid())) continue;
      if (m[1] && alive(Number(m[1]))) continue;
      if (touchedSince(p, cut)) continue;
      rmSync(p, { recursive: true, force: true });
      gone.push(name);
    } catch { /* 권한·동시 삭제 → 남긴다 */ }
  }
  return gone;
}

/** 서버가 쓰는 임시 이름(백업 작업 폴더 · 저장소 연결 시험 파일 · 이미지 생성) */
export const SERVER_TEMP = /^hivelane-(?:bk-(\d+)-\d+|img-[A-Za-z0-9]{6}|backup-[\d-]+-test\.tar\.gz)$/;
/** 시험·점검 스크립트 한 번이 쓰는 임시 뿌리 */
export const RUN_TEMP = /^hl-run-(\d+)-[A-Za-z0-9]{6}$/;
/** 뿌리로 모으기 전(2026-12-22 이전 코드·옛 브랜치) 시험이 TMPDIR 바로 아래 남긴 이름 — 시험 코드에서 확인한 것만 */
export const OLD_TEST_TEMP = /^hl-(?:home|repo|img|bk|init|auth|keys|oxo?|root|brew|grp|link|web|dav|term|tmux|vec|png|out|x|big|a|b|cwd|bin|e2e(?:-po|-pause)?(?:-repo)?)-[A-Za-z0-9]{6}$/;

/**
 * 시험·점검 스크립트용: 이번 실행만의 임시 뿌리를 만들고 TMPDIR 을 그리로 돌린다. 그래서 tmpdir() 아래 만드는 것은 이름과 상관없이 모두 그 안에 들어간다.
 * 끝날 때(성공·실패·process.exit·Ctrl-C·종료 신호) 통째로 지운다. HL_KEEP_TMP=1 이면 살펴볼 수 있게 남긴다(하루 뒤 다음 실행이 치움).
 */
export function useRunTemp(): { dir: string; done: () => void } {
  sweepTemp(RUN_TEMP);
  sweepTemp(OLD_TEST_TEMP);
  const before = process.env.TMPDIR;
  const dir = mkdtempSync(join(tmpdir(), `hl-run-${process.pid}-`));
  process.env.TMPDIR = dir;
  process.env.TMUX_TMPDIR = dir; // tmux 소켓은 TMPDIR 이 아니라 /tmp 에 생긴다
  let over = false;
  const done = () => {
    if (over) return;
    over = true;
    if (before === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = before;
    if (process.env.HL_KEEP_TMP) { console.log(`임시 폴더 남김: ${dir}`); return; }
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (e) { console.warn(`임시 폴더를 지우지 못함(하루 뒤 다음 실행이 치움): ${dir}`, e); }
  };
  process.once('exit', done);
  for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]] as const) process.once(sig, () => { if (process.listenerCount(sig) === 0) process.exit(code); });
  return { dir, done };
}
