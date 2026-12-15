import { describe, expect, it } from 'vitest';
import { HeavySlots } from '../server/po/slots.ts';
import { isInteractive, KEEP_RUNS, ScriptRunner } from '../server/scripts.ts';
import { sleep } from '../server/util.ts';
import type { TerminalSnippet } from '../shared/types.ts';
import { ansiSpans, lastErrorLine, stripAnsi } from '../web/src/ansi.ts';
import { makeRepo, testEnv, tmp } from './helpers.ts';

const until = async (f: () => boolean, ms = 10_000) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error('timeout'); await sleep(20); } };

function setup(o: { slots?: HeavySlots; snippets?: TerminalSnippet[]; groupCwd?: string } = {}) {
  const { store } = testEnv();
  const repo = makeRepo();
  const p = store.insertProject({ name: 'app', path: repo, base_ref: 'main', deps_strategy: 'none', heavy_patterns: ['\\bnpm\\s+run\\s+build\\b'], blocked_patterns: [], memory_paths: [], default_template_id: null });
  const notes: { title: string; body: string; url: string }[] = [];
  const sr = new ScriptRunner(store, { slots: o.slots, notify: (title, body, url) => notes.push({ title, body, url }), snippets: () => o.snippets ?? [], groupCwd: () => o.groupCwd ?? null });
  return { store, repo, p, sr, notes };
}

describe('실행 패널(서버)', () => {
  it('성공·실패(알림·마지막 오류 줄)·이름과 종류가 기록에 남음', async () => {
    const { sr, p, notes } = setup();
    const ok = sr.save({ project_id: p.id, name: '테스트', command: 'echo 시작; echo 끝' });
    const r1 = sr.run(ok.id, 'local') as number;
    await until(() => sr.getRun(r1)?.finished_at != null);
    expect(sr.getRun(r1)).toMatchObject({ exit_code: 0, name: '테스트', kind: 'script' });
    const bad = sr.save({ project_id: p.id, name: '빌드', command: 'echo 컴파일; echo "Error: 타입 오류 3개" 1>&2; exit 2' });
    const r2 = sr.run(bad.id, 'local') as number;
    await until(() => sr.getRun(r2)?.finished_at != null);
    expect(sr.getRun(r2)!.exit_code).toBe(2);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ title: expect.stringContaining('빌드'), url: `/#run-${r2}` });
    expect(notes[0]!.body).toContain('Error: 타입 오류 3개');
    expect(lastErrorLine(sr.getRun(r2)!.output!)).toBe('Error: 타입 오류 3개');
  });

  it('멈춤은 알림 없이 끝남 · 다른 항목은 동시에 · 같은 항목은 하나만', async () => {
    const { sr, p, notes } = setup();
    const a = sr.save({ project_id: p.id, name: 'A', command: 'sleep 20' });
    const b = sr.save({ project_id: p.id, name: 'B', command: 'sleep 0.3; echo B끝' });
    const ra = sr.run(a.id, 'local') as number;
    const rb = sr.run(b.id, 'local') as number;
    expect(() => sr.run(a.id, 'local')).toThrow(/이미/);
    await until(() => sr.getRun(rb)?.finished_at != null);
    expect(sr.getRun(ra)!.finished_at).toBeNull();
    expect(sr.stop(ra)).toBe(true);
    await until(() => sr.getRun(ra)?.finished_at != null);
    expect(sr.getRun(ra)!.exit_code).not.toBe(0);
    expect(notes).toHaveLength(0);
  });

  it('입력을 기다리는 명령·「터미널에서 실행」 설정은 패널 대신 터미널로 열라고 답한다', () => {
    const { sr, p, repo } = setup();
    for (const c of ['vim README.md', 'ssh me@server', 'python3', 'git commit', 'read -p "이름?" x']) expect(isInteractive(c)).toBe(true);
    for (const c of ['npm test', 'ssh me@server uptime', 'git commit -m "x"', 'python3 build.py']) expect(isInteractive(c)).toBe(false);
    const v = sr.save({ project_id: p.id, name: '편집', command: 'vim README.md' });
    expect(sr.run(v.id, 'local')).toEqual({ terminal: { cwd: repo, command: 'vim README.md', name: '편집', groupId: null } });
    const t = sr.save({ project_id: p.id, name: '배포', command: './deploy.sh', run_in: 'terminal' });
    expect(sr.run(t.id, 'local')).toMatchObject({ terminal: { command: './deploy.sh' } });
    expect(sr.list().find((x) => x.id === t.id)!.run_in).toBe('terminal');
  });

  it('명령 조각: 그룹 폴더에서 · 채울 값 · 출력 속 토큰은 가림', async () => {
    const dir = tmp('hl-grp-');
    const { sr } = setup({ groupCwd: dir, snippets: [{ id: 'sn-1', name: '위치', command: 'pwd; echo token=ghp_abcdefghijklmnopqrstuvwxyz0123456789', groupId: 'g1', run: true }, { id: 'sn-2', name: '로그', command: 'echo {service}', groupId: null, run: true }] });
    const r = sr.runSnippet('sn-1', 'local') as number;
    await until(() => sr.getRun(r)?.finished_at != null);
    const out = sr.getRun(r)!.output!;
    expect(out).toContain(dir.split('/').pop());
    expect(out).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789');
    expect(sr.getRun(r)!.kind).toBe('snippet');
    expect(() => sr.runSnippet('sn-2', 'local')).toThrow(/채울 값/);
    const r2 = sr.runSnippet('sn-2', 'local', { service: 'api' }) as number;
    await until(() => sr.getRun(r2)?.finished_at != null);
    expect(sr.getRun(r2)!.output).toContain('api');
  });

  it('무거운 명령은 자리를 기다림(「차례 기다림」) · 기다리다 멈추면 끝', async () => {
    const slots = new HeavySlots(0);
    const { sr, p } = setup({ slots });
    const h = sr.save({ project_id: p.id, name: '빌드', command: 'npm run build' });
    const r = sr.run(h.id, 'local') as number;
    await sleep(50);
    expect(sr.getRun(r)).toMatchObject({ waiting: true, finished_at: null });
    expect(sr.stop(r)).toBe(true);
    await until(() => sr.getRun(r)?.finished_at != null);
    expect(sr.getRun(r)!.exit_code).toBe(130);
  });

  it('최근 실행은 서버를 다시 켜도 남고, 오래된 것은 정해진 개수만 남긴다', async () => {
    const { sr, p, store } = setup();
    const s = sr.save({ project_id: p.id, name: '짧음', command: 'true' });
    const r = sr.run(s.id, 'local') as number;
    await until(() => sr.getRun(r)?.finished_at != null);
    const again = new ScriptRunner(store); // 서버 재시작
    expect(again.recent(5)[0]).toMatchObject({ id: r, name: '짧음' });
    const ins = store.db.prepare("INSERT INTO script_runs (script_id, command, cwd, started_at, finished_at, exit_code, by) VALUES ('x', 'true', '/', '2026-01-01', '2026-01-01', 0, 'local')");
    for (let i = 0; i < KEEP_RUNS + 20; i++) ins.run();
    const r2 = sr.run(s.id, 'local') as number;
    await until(() => sr.getRun(r2)?.finished_at != null);
    expect((store.db.prepare('SELECT count(*) n FROM script_runs').get() as { n: number }).n).toBeLessThanOrEqual(KEEP_RUNS);
  });
});

describe('ANSI 색', () => {
  it('색·굵게를 조각으로, 다른 제어 코드는 지움, \\r 덮어쓰기는 마지막만', () => {
    const s = ansiSpans('\x1b[32m✓ ok\x1b[0m 그리고 \x1b[1;31mFAIL\x1b[0m\x1b[2K');
    expect(s).toEqual([{ text: '✓ ok', fg: 2 }, { text: ' 그리고 ' }, { text: 'FAIL', fg: 1, bold: true }]);
    expect(stripAnsi('진행 10%\r진행 50%\r진행 100%\n끝')).toBe('진행 100%\n끝');
    expect(stripAnsi('\x1b]0;title\x07글')).toBe('글');
  });
});
