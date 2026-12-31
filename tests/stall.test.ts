/** 본 스레드 멈춤: 기록이 남는가 · 큰 일이 본 스레드를 오래 잡지 않는가 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { offload } from '../server/db/offload.ts';
import { collectChanges, foldUntracked } from '../server/projects/git.ts';
import { Search } from '../server/search/index.ts';
import { makeRepo, testEnv, tmp } from './helpers.ts';

/** fn 이 도는 동안 본 스레드가 가장 길게 멈춘 시간(ms) */
async function longest<T>(fn: () => Promise<T>): Promise<{ v: T; ms: number }> {
  let last = performance.now(); let ms = 0;
  const h = setInterval(() => { const n = performance.now(); ms = Math.max(ms, n - last); last = n; }, 5);
  try { const v = await fn(); await new Promise((r) => setTimeout(r, 10)); return { v, ms }; } finally { clearInterval(h); }
}
const row = (path: string, n = 1) => ({ path, change_type: 'added', lines_added: n, lines_removed: 0 });

describe('멈춤 기록', () => {
  it('멈춘 채 강제 종료돼도 무엇을 하다 멈췄는지 남는다 · 풀리면 얼마나 멈췄는지 남는다', async () => {
    const dir = tmp(); const file = join(dir, 'server.log');
    const code = `
      import { startStallWatch, watchDb, markHttp, duty } from ${JSON.stringify(join(import.meta.dirname, '../server/stall.ts'))};
      import { openDb } from ${JSON.stringify(join(import.meta.dirname, '../server/db/index.ts'))};
      const db = openDb(':memory:'); watchDb(db);
      startStallWatch(${JSON.stringify(file)}, { firstMs: 400, everyMs: 50 });
      const hang = (ms) => { const e = Date.now() + ms; while (Date.now() < e); };
      setTimeout(() => {
        markHttp('GET', '/api/teams/x');
        duty('색인 다시 만들기', () => hang(900));
        setTimeout(() => {
          markHttp('POST', '/api/uploads');
          db.prepare("WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 1e12) SELECT count(*) n FROM c WHERE x > ?").get('비밀 값');
        }, 600);
      }, 600);`;
    writeFileSync(join(dir, 'a.mts'), code);
    const p = spawn(process.execPath, ['--import', 'tsx', join(dir, 'a.mts')], { cwd: join(import.meta.dirname, '..'), stdio: 'ignore' });
    const read = () => (existsSync(file) ? readFileSync(file, 'utf8') : '');
    for (let i = 0; i < 400 && !read().includes('/api/uploads'); i++) await new Promise((r) => setTimeout(r, 50));
    p.kill('SIGKILL');
    const log = read();
    expect(log).toMatch(/멈춤 · 마지막 요청 GET \/api\/teams\/x .*일\(하는 중\) 색인 다시 만들기/);
    expect(log).toMatch(/다시 움직임 · 약 [\d.]+초 멈췄음/);
    expect(log).toMatch(/멈춤 · 마지막 요청 POST \/api\/uploads .*조회\(하는 중\) WITH RECURSIVE.*멈춘 동안 조회 \d+건/);
    expect(log).not.toContain('비밀 값');
  }, 40_000);
});

describe('바뀐 파일이 아주 많은 팀', () => {
  it('새 파일이 많은 폴더는 한 줄 · 적은 폴더와 고친 파일은 그대로', async () => {
    const wt = makeRepo();
    mkdirSync(join(wt, 'temp', 'deep'), { recursive: true }); mkdirSync(join(wt, 'src'), { recursive: true });
    for (let i = 0; i < 1500; i++) writeFileSync(join(wt, 'temp', i % 2 ? 'deep' : '.', `f${i}.txt`), 'a\nb\n');
    writeFileSync(join(wt, 'src', 'new.ts'), '1\n2\n3');
    writeFileSync(join(wt, 'README.md'), '# 고침\n');
    const { v } = await longest(() => collectChanges(wt, 'HEAD'));
    expect(v.map((r) => [r.path, r.change_type, r.lines_added]).sort()).toEqual([['README.md', 'modified', 1], ['src/new.ts', 'added', 3], ['temp/', 'added', 1500]]);
  });
  it('접기 규칙: 적으면 그대로 · 새 폴더가 자잘하게 많으면 맨 위 폴더로 묶고, 센 파일 수는 빠지지 않는다', () => {
    expect(foldUntracked(['a/1', 'b'], ['a/', 'b'])).toEqual({ files: ['a/1', 'b'], folded: [] });
    const many = Array.from({ length: 60 }, (_, d) => Array.from({ length: 50 }, (_, i) => `logs/d${d}/${i}`)).flat();
    const r = foldUntracked([...many, ...Array.from({ length: 300 }, (_, i) => `logs/big/${i}`), 'src/a.ts'], [...Array.from({ length: 60 }, (_, d) => `logs/d${d}/`), 'logs/big/']);
    expect(r).toEqual({ files: ['src/a.ts'], folded: [{ path: 'logs/', n: 3300 }] });
  });
  it('2만 개를 넣고 접어도 본 스레드를 오래 잡지 않고, 달라진 것만 고친다 · 접힌 것의 옛 색인은 지우지 않는다', async () => {
    const { store } = testEnv();
    const t = store.insertTeam({ name: 't' }).id;
    const all = [row('src/a.ts'), ...Array.from({ length: 20_000 }, (_, i) => row(`temp/${i}.txt`))];
    const a = await longest(() => store.replaceFileChanges(t, all));
    expect(store.teamFiles(t)).toHaveLength(20_001);
    const n = () => (store.db.prepare("SELECT count(*) n FROM fts_map WHERE source_type = 'file'").get() as { n: number }).n;
    expect(n()).toBe(20_001);
    expect(store.teamDetail(t)).toMatchObject({ files_total: 20_001 });
    expect(store.teamDetail(t)!.files).toHaveLength(500);
    const id = () => (store.db.prepare("SELECT id FROM file_changes WHERE path = 'src/a.ts'").get() as { id: number }).id;
    const was = id();
    const b = await longest(() => store.replaceFileChanges(t, [row('src/a.ts'), row('temp/', 20_000)]));
    expect(store.teamFiles(t).map((r) => r.path)).toEqual(['src/a.ts', 'temp/']);
    expect(id()).toBe(was);
    expect(n()).toBe(20_002);
    // 한 덩이는 약 50ms. 바쁜 시험 기계를 생각해 넉넉히 둔다(예전 방식은 한 번에 몇 초)
    expect(Math.max(a.ms, b.ms)).toBeLessThan(700);
  }, 60_000);
  it('한꺼번에 두 번 불러도 줄이 겹치지 않고 나중 것이 남는다', async () => {
    const { store } = testEnv();
    const t = store.insertTeam({ name: 't' }).id;
    const list = (k: number) => Array.from({ length: 4000 }, (_, i) => row(`f/${i}.ts`, k));
    await Promise.all([store.replaceFileChanges(t, list(1)), store.replaceFileChanges(t, list(2))]);
    expect(store.teamFiles(t)).toHaveLength(4000);
    expect(new Set(store.teamFiles(t).map((r) => r.lines_added))).toEqual(new Set([2]));
  }, 60_000);
});

describe('큰 읽기는 본 스레드 밖에서', () => {
  it('접혔던 폴더가 다시 풀려도 검색에 같은 파일이 두 번 나오지 않는다', async () => {
    const { store } = testEnv(); const t = store.insertTeam({ name: 't' }).id;
    const n = () => (store.db.prepare("SELECT count(*) n FROM fts_map WHERE source_id = ?").get(`${t}:temp/a.txt`) as { n: number }).n;
    await store.replaceFileChanges(t, [row('temp/a.txt')]);
    await store.replaceFileChanges(t, [row('temp/', 300)]);
    await store.replaceFileChanges(t, [row('temp/a.txt')]);
    expect(n()).toBe(1);
  });
  it('오래 걸리는 조회 동안에도 본 스레드가 돈다 · 잘못된 조회는 실패로 돌아오고 다음 것은 된다', async () => {
    const { store } = testEnv();
    const far = offload(store.db);
    const slow = 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 4000000) SELECT count(*) n FROM c';
    await far.all('SELECT 1');
    const r = await longest(() => far.all<{ n: number }>(slow));
    expect(r.v[0]!.n).toBe(4_000_000);
    expect(r.ms).toBeLessThan(200);
    await expect(far.all('SELECT * FROM 없는표')).rejects.toThrow(/no such table/);
    await expect(far.all("DELETE FROM settings")).rejects.toThrow(); // 읽기만
    expect(await far.all('SELECT 2 AS a')).toEqual([{ a: 2 }]);
  });
  it('바뀐 파일 줄은 벡터로 만들지 않는다(전문 검색으로는 찾는다)', async () => {
    const { store } = testEnv();
    const s = new Search(store);
    store.saveSettings({ embedding: { provider: 'ollama', model: 'm', url: 'http://127.0.0.1:1' } });
    if (!(await s.status()).vecReady) return;
    const seen: string[] = [];
    s.embed = async (xs) => { seen.push(...xs); return xs.map(() => [1, 0, 0]); };
    const t = store.insertTeam({ name: 't' }).id;
    await store.replaceFileChanges(t, [row('payment/checkout.ts')]);
    store.index('summary', 's1', '결제 화면을 고쳤다', null);
    await new Promise((r) => setTimeout(r, 50));
    await s.fillMissing(); await s.reindexAll();
    expect(seen.some((x) => x.includes('checkout.ts'))).toBe(false);
    expect(await s.status()).toMatchObject({ docs: 2, targets: 1, vectors: 1 });
    const hits = await s.search('checkout');
    expect(hits.some((h) => h.source_type === 'file' && h.via === 'fts')).toBe(true);
    expect(hits.every((h) => h.via !== 'vector' || h.source_type !== 'file')).toBe(true);
  });
});
