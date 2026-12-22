import { execFileSync, spawn } from 'node:child_process';
import { existsSync, lutimesSync, mkdirSync, mkdtempSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DAY_MS, OLD_TEST_TEMP, RUN_TEMP, SERVER_TEMP, sweepTemp } from '../server/tmpSweep.ts';
import { sleep } from '../server/util.ts';

const old = new Date(Date.now() - 2 * DAY_MS);
const TSX = join(process.cwd(), 'node_modules', '.bin', 'tsx');

describe('임시 폴더 정리', () => {
  it('시험은 이번 실행의 뿌리 안에서만 임시 폴더를 만든다', () => {
    expect(basename(tmpdir())).toMatch(RUN_TEMP);
  });

  it('하루 넘은 우리 것만 지운다: 최근에 쓴 것·도는 프로세스 것·다른 이름·심볼릭 링크는 남기고, 안의 링크는 가리키는 곳을 건드리지 않는다', () => {
    const root = mkdtempSync(join(tmpdir(), 'x-'));
    const real = join(root, 'real-data'); mkdirSync(real); writeFileSync(join(real, 'keep'), '1');
    const mk = (n: string, fresh = false) => { const d = join(root, n); mkdirSync(join(d, 'in'), { recursive: true }); const f = join(d, 'in', 'f'); writeFileSync(f, ''); if (!fresh) utimesSync(f, old, old); return d; };
    const age = (d: string) => { utimesSync(join(d, 'in'), old, old); utimesSync(d, old, old); };
    const dead = 'hl-run-999999-abcdef';
    const a = mk(dead); symlinkSync(real, join(a, 'in', 'link')); lutimesSync(join(a, 'in', 'link'), old, old); age(a);
    age(mk(`hl-run-${process.pid}-abcdef`)); // 지금 도는 시험
    age(mk('hl-run-999999-freshx', true)); // 안의 파일을 방금 씀
    age(mk('hl-home-abcdef')); age(mk('other'));
    symlinkSync(real, join(root, 'hl-run-999999-linkxx')); lutimesSync(join(root, 'hl-run-999999-linkxx'), old, old);
    expect(sweepTemp(RUN_TEMP, { root })).toEqual([dead]);
    expect(existsSync(join(real, 'keep'))).toBe(true);
    expect(readdirSync(root)).toHaveLength(6);
  });

  it('서버가 쓰는 이름만 맞는다', () => {
    for (const n of ['hl-home-aB3dE6', 'hl-e2e-pause-repo-aB3dE6']) expect(n).toMatch(OLD_TEST_TEMP);
    for (const n of ['hl-ssh-501', 'hl-demo', 'hl-imgreal-aB3dE6', 'claude-aB3dE6', `hl-run-${process.pid}-aB3dE6`]) expect(n).not.toMatch(OLD_TEST_TEMP);
    for (const n of ['hivelane-bk-65629-1797377445430', 'hivelane-img-aB3dE6', 'hivelane-backup-20261222-120000-test.tar.gz']) expect(n).toMatch(SERVER_TEMP);
    for (const n of ['hivelane-backup-20261222-120000.tar.gz', 'hivelane', 'hivelane-smoke-abcdef', 'hl-home-abcdef']) expect(n).not.toMatch(SERVER_TEMP);
  });

  it('성공·실패·종료 신호 어느 쪽으로 끝나도 뿌리를 지운다', async () => {
    const root = mkdtempSync(join(tmpdir(), 'y-'));
    const file = join(root, 's.ts');
    writeFileSync(file, `import { useRunTemp } from ${JSON.stringify(join(process.cwd(), 'server', 'tmpSweep.ts'))};\nimport { mkdtempSync } from 'node:fs';\nimport { tmpdir } from 'node:os';\nimport { join } from 'node:path';\nuseRunTemp(); mkdtempSync(join(tmpdir(), 'hl-home-')); console.log('ready');\nconst how = process.argv[2];\nif (how === 'throw') throw new Error('x'); if (how === 'exit') process.exit(1); if (how === 'wait') setInterval(() => {}, 1000);\n`);
    const left = () => readdirSync(root).filter((n) => n.startsWith('hl-'));
    const env = { ...process.env, TMPDIR: root };
    for (const how of ['ok', 'throw', 'exit']) { try { execFileSync(TSX, [file, how], { env, stdio: 'pipe' }); } catch { /* 실패로 끝나는 경우 */ } expect(left()).toEqual([]); }
    for (const sig of ['SIGINT', 'SIGTERM'] as const) {
      const c = spawn(process.execPath, ['--import', 'tsx', file, 'wait'], { env, stdio: ['ignore', 'pipe', 'inherit'] });
      await new Promise((r) => c.stdout.once('data', r));
      expect(left()).toHaveLength(1);
      c.kill(sig); await new Promise((r) => c.once('exit', r));
      expect(left()).toEqual([]);
    }
    await sleep(0); expect(dirname(root)).toBe(tmpdir());
  }, 30_000);
});
