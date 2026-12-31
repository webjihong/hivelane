import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync, ftruncateSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { describe, expect, it } from 'vitest';
import { BackupManager, stagePatches, stripVectors, type SecretStore } from '../server/backup/index.ts';
import { S3Target, WebDavTarget } from '../server/backup/targets.ts';
import { saveWorktreePatch, readExcluded } from '../server/projects/archive.ts';
import { DEFAULT_PATCH_RULES, filterPatchText } from '../server/projects/patchRules.ts';
import { makeRepo, testEnv, tmp } from './helpers.ts';

const mem = (): SecretStore => { const m = new Map<string, string>(); return { async get(id) { return m.get(id) ?? null; }, async set(id, v) { m.set(id, v); }, async del(id) { m.delete(id); } }; };

/** 받은 바이트 수만 세는 HTTP 서버(본문을 메모리에 두지 않음) */
async function countingServer(): Promise<{ url: string; got: () => { bytes: number; headers: Record<string, string | string[] | undefined> }; close: () => void }> {
  let bytes = 0; let headers: Record<string, string | string[] | undefined> = {};
  const srv = createServer((req, res) => {
    if (req.method !== 'PUT') { req.resume(); res.statusCode = 405; res.end(); return; }
    headers = req.headers; bytes = 0;
    req.on('data', (c: Buffer) => { bytes += c.length; });
    req.on('end', () => { res.statusCode = 201; res.end(); });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}`, got: () => ({ bytes, headers }), close: () => srv.close() };
}

/** 2GiB 넘는 빈(성긴) 파일 — 디스크를 거의 쓰지 않는다 */
function sparse(size: number): string {
  const f = join(tmp('hl-big-'), 'big.tar.gz');
  const fd = openSync(f, 'w'); ftruncateSync(fd, size); closeSync(fd);
  return f;
}
const BIG = 2 * 1024 ** 3 + 7 * 1024 * 1024; // 2GiB + 7MiB

describe('백업 큰 파일 · 옵션', () => {
  it('WebDAV·S3: 2GiB 넘는 파일도 메모리에 읽지 않고 흘려 올린다(크기 그대로)', async () => {
    const f = sparse(BIG);
    const s = await countingServer();
    try {
      await new WebDavTarget(`${s.url}/backup/`, 'me', 'pw').put('hivelane-backup-20261216-030000.tar.gz', f);
      expect(s.got().bytes).toBe(BIG);
      expect(s.got().headers['content-length']).toBe(String(BIG));
      await new S3Target({ bucket: 'b', region: 'us-east-1', endpoint: s.url, accessKeyId: 'AK', secret: 'SK' }).put('hivelane-backup-20261216-030000.tar.gz', f);
      expect(s.got().bytes).toBe(BIG);
      expect(s.got().headers['x-amz-content-sha256']).toBe('UNSIGNED-PAYLOAD');
    } finally { s.close(); rmSync(f, { force: true }); }
  }, 120_000);

  it('정리 패치: 기본은 백업에서 뺌 · 켜면 코드 부분만(바이너리·데이터 폴더 부분 제외, 50MB 넘는 패치는 통째로 빼고 목록)', async () => {
    const { cfg, store } = testEnv();
    const arch = join(cfg.home, 'archive'); mkdirSync(arch, { recursive: true });
    const code = 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-x\n+y\n';
    const bin = 'diff --git a/img/a.png b/img/a.png\nnew file mode 100644\nGIT binary patch\nliteral 3\nKcmZ?wbN~PV\n\n';
    const data = 'diff --git a/.data/r.json b/.data/r.json\n--- /dev/null\n+++ b/.data/r.json\n@@ -0,0 +1 @@\n+{}\n';
    writeFileSync(join(arch, 'tm-a-1.patch'), code + bin + data);
    const huge = join(arch, 'tm-big-1.patch'); const fd = openSync(huge, 'w'); ftruncateSync(fd, 60 * 1024 * 1024); closeSync(fd);
    const dir = tmp('hl-bk-');
    const bm = new BackupManager({ cfg, store, onChange: () => {}, secrets: mem() });
    await bm.saveConfig({ targets: [{ id: 'loc', type: 'local', name: '맥', enabled: true, path: dir }] });
    const list = (r: { file: string | null }) => execFileSync('tar', ['-tzf', join(dir, r.file!)], { encoding: 'utf8' });
    const off = await bm.backupNow();
    expect(off.ok).toBe(true);
    expect(list(off)).not.toContain('archive/');
    await bm.saveConfig({ includePatches: true });
    await new Promise((r) => setTimeout(r, 1100)); // 백업 파일 이름(초 단위)이 겹치지 않게
    const on = await bm.backupNow();
    expect(list(on)).toContain('archive/tm-a-1.patch');
    expect(list(on)).not.toContain('tm-big-1.patch');
    const x = tmp('hl-x-'); execFileSync('tar', ['-xzf', join(dir, on.file!), '-C', x]);
    const kept = readFileSync(join(x, 'archive', 'tm-a-1.patch'), 'utf8');
    expect(kept).toContain('src/a.ts'); expect(kept).not.toContain('GIT binary patch'); expect(kept).not.toContain('.data/r.json');
    const man = JSON.parse(readFileSync(join(x, 'manifest.json'), 'utf8')) as { patches: { skipped: { name: string }[]; trimmed: { removed: { path: string }[] }[] } };
    expect(man.patches.skipped.map((s) => s.name)).toEqual(['tm-big-1.patch']);
    expect(man.patches.trimmed[0]!.removed.map((r) => r.path).sort()).toEqual(['.data/r.json', 'img/a.png']);
    expect(existsSync(huge)).toBe(true); // 원본 패치는 지우지 않는다
  }, 60_000);

  it('의미 검색 색인 빼기: 스냅숏의 벡터를 비우고 표 정의는 남긴다(복구 뒤 다시 채움)', async () => {
    const f = join(tmp('hl-vec-'), 'a.db');
    const db = new Database(f); sqliteVec.load(db);
    db.exec('CREATE VIRTUAL TABLE search_vec USING vec0(embedding float[4])');
    const ins = db.prepare('INSERT INTO search_vec(rowid, embedding) VALUES (?, ?)');
    for (let i = 1; i <= 500; i++) ins.run(BigInt(i), new Float32Array([i, 1, 2, 3]));
    db.close();
    expect(await stripVectors(f)).toBe('skipped');
    const d2 = new Database(f); sqliteVec.load(d2);
    expect((d2.prepare('SELECT count(*) n FROM search_vec').get() as { n: number }).n).toBe(0);
    d2.prepare('INSERT INTO search_vec(rowid, embedding) VALUES (?, ?)').run(1n, new Float32Array([1, 2, 3, 4])); // 같은 차원으로 다시 채울 수 있다
    d2.close();
    const empty = join(tmp('hl-vec-'), 'b.db'); new Database(empty).close();
    expect(await stripVectors(empty)).toBe('none');
  });

  it('작업 폴더 정리 패치: 바이너리·데이터 폴더·큰 파일은 넣지 않고 제외 목록만', async () => {
    const { cfg } = testEnv();
    const repo = makeRepo();
    mkdirSync(join(repo, '.data'), { recursive: true });
    writeFileSync(join(repo, 'code.ts'), 'export const a = 1;\n');
    writeFileSync(join(repo, '.data', 'reviews.json'), '{"a":1}\n');
    writeFileSync(join(repo, 'shot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]));
    writeFileSync(join(repo, 'blob.bin2'), Buffer.concat([Buffer.from([0]), Buffer.alloc(10)]));
    writeFileSync(join(repo, 'big.txt'), 'x'.repeat(3 * 1024 * 1024));
    const r = await saveWorktreePatch(cfg, repo, null, 'tm-x');
    expect(r).not.toBeNull();
    const text = readFileSync(r!.path, 'utf8');
    expect(text).toContain('code.ts');
    for (const p of ['.data/reviews.json', 'shot.png', 'blob.bin2', 'big.txt']) expect(text).not.toContain(`b/${p}`);
    const ex = readExcluded(r!.path).map((e) => [e.path, e.reason]);
    expect(ex).toEqual(expect.arrayContaining([['.data/reviews.json', 'dir:.data'], ['shot.png', 'ext:png'], ['blob.bin2', 'binary'], ['big.txt', 'size>2MB']]));
    expect(r!.excluded).toBe(4);
  });

  it('패치 거르기·스테이징 단위', async () => {
    const t = filterPatchText('diff --git a/x.ts b/x.ts\n+1\ndiff --git a/node_modules/y.js b/node_modules/y.js\n+2\n', DEFAULT_PATCH_RULES);
    expect(t.kept).toContain('x.ts'); expect(t.excluded).toEqual([{ path: 'node_modules/y.js', reason: 'dir:node_modules' }]);
    const src = tmp('hl-a-'); const dst = join(tmp('hl-b-'), 'archive');
    writeFileSync(join(src, 'p.patch'), 'diff --git a/x.ts b/x.ts\n+1\n'); writeFileSync(join(src, 'p.patch.excluded.json'), '[]'); writeFileSync(join(src, 'note.txt'), 'x');
    const r = stagePatches(src, dst, DEFAULT_PATCH_RULES);
    expect(r.files).toBe(1); expect(readdirSync(dst).sort()).toEqual(['p.patch', 'p.patch.excluded.json']);
  });
});
