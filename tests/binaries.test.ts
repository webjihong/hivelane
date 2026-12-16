/**
 * AI 실행 파일 지연 내려받기 — 받기·sha512 검증 실패·버전 바뀜 다시 받기·이어받기·Codex 는 필요할 때만·경로 연결.
 * 진짜 레지스트리 대신 이 테스트가 만든 tarball 을 fetch 로 돌려준다.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Binaries, binPath, ensureBin, initBinaries, PKG, specsFromLock, type BinSpec } from '../server/binaries.ts';

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'hl-bin-')); dirs.push(d); return d; };
afterEach(() => { initBinaries(null); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** npm 패키지 모양 tarball(package/<exe>) 과 integrity */
function makeTgz(exe: string, body: string): { buf: Buffer; integrity: string } {
  const root = tmp();
  const pkg = join(root, 'package');
  mkdirSync(join(pkg, ...exe.split('/').slice(0, -1)), { recursive: true });
  writeFileSync(join(pkg, 'package.json'), '{}');
  writeFileSync(join(pkg, exe), body);
  const out = join(root, 'p.tgz');
  execFileSync('tar', ['-czf', out, '-C', root, 'package']);
  const buf = readFileSync(out);
  return { buf, integrity: `sha512-${createHash('sha512').update(buf).digest('base64')}` };
}

/** Range 를 받는 가짜 레지스트리 */
function registry(files: Record<string, Buffer>, opts: { failAt?: number } = {}) {
  const calls: { url: string; range: string | null }[] = [];
  const f = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    const range = (init?.headers as Record<string, string> | undefined)?.Range ?? null;
    calls.push({ url: u, range });
    const buf = files[u];
    if (!buf) return new Response('nope', { status: 404 });
    let start = 0;
    if (range) start = Number(range.match(/bytes=(\d+)-/)![1]);
    const part = buf.subarray(start);
    // failAt: 그 바이트까지 보내고 끊기(받다 만 상태 만들기)
    if (opts.failAt && start === 0) {
      const cut = part.subarray(0, opts.failAt);
      let n = 0;
      const body = new ReadableStream({ pull: async (c) => { if (n++ === 0) { c.enqueue(new Uint8Array(cut)); return; } await new Promise((r) => setTimeout(r, 20)); c.error(new Error('connection reset')); } });
      return new Response(body, { status: 200, headers: { 'content-length': String(part.length) } });
    }
    return new Response(new Uint8Array(part), { status: range ? 206 : 200, headers: { 'content-length': String(part.length) } });
  }) as typeof fetch;
  return { f, calls };
}

const spec = (name: 'claude' | 'codex', version: string, integrity: string): BinSpec => ({ pkg: PKG[name].pkg, version, tarball: `https://registry.test/${name}-${version}.tgz`, integrity, exe: PKG[name].exe });
const none = () => null;

describe('AI 실행 파일 내려받기', () => {
  it('package-lock 에서 정확한 버전·tarball·integrity 를 읽는다', () => {
    const lock = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package-lock.json'), 'utf8'));
    const s = specsFromLock(lock);
    expect(s.claude?.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(s.claude?.tarball).toMatch(/^https:\/\/registry\.npmjs\.org\//);
    expect(s.claude?.integrity).toMatch(/^sha512-/);
    expect(s.codex?.tarball).toMatch(/^https:\/\/registry\.npmjs\.org\/@openai\/codex\//);
  });

  it('없으면 받아서 검증·풀기·실행 권한까지 하고, 두 번째부터는 받지 않는다', async () => {
    const home = tmp();
    const t = makeTgz('claude', '#!/bin/sh\necho ok\n');
    const r = registry({ 'https://registry.test/claude-1.0.0.tgz': t.buf });
    const b = new Binaries({ home, onChange: () => {}, fetch: r.f, specs: { claude: spec('claude', '1.0.0', t.integrity) }, resolveInstalled: none });
    expect(b.status().claude.state).toBe('missing');
    const p = await b.ensure('claude');
    expect(p).toBe(join(home, 'bin', `${PKG.claude.pkg.replace('/', '__')}@1.0.0`, 'claude'));
    expect(statSync(p).mode & 0o111).toBeTruthy();
    expect(execFileSync(p).toString().trim()).toBe('ok');
    expect(b.status().claude).toMatchObject({ state: 'ok', source: 'downloaded', version: '1.0.0' });
    await b.ensure('claude');
    expect(r.calls).toHaveLength(1);
    // 받다 남은 조각·임시 폴더가 없다
    expect(readdirSync(join(home, 'bin')).filter((n) => n.startsWith('.') || n.endsWith('.tmp'))).toEqual([]);
  });

  it('동시에 여러 번 불러도 한 번만 받는다', async () => {
    const t = makeTgz('claude', 'x');
    const r = registry({ 'https://registry.test/claude-1.0.0.tgz': t.buf });
    const b = new Binaries({ home: tmp(), onChange: () => {}, fetch: r.f, specs: { claude: spec('claude', '1.0.0', t.integrity) }, resolveInstalled: none });
    const [a, c] = await Promise.all([b.ensure('claude'), b.ensure('claude')]);
    expect(a).toBe(c);
    expect(r.calls).toHaveLength(1);
  });

  it('sha512 가 다르면 쓰지 않고 받은 파일도 버린다(다시 시도는 처음부터)', async () => {
    const home = tmp();
    const t = makeTgz('claude', 'x');
    const other = makeTgz('claude', 'tampered');
    const r = registry({ 'https://registry.test/claude-1.0.0.tgz': other.buf });
    const b = new Binaries({ home, onChange: () => {}, fetch: r.f, specs: { claude: spec('claude', '1.0.0', t.integrity) }, resolveInstalled: none });
    await expect(b.ensure('claude')).rejects.toThrow(/sha512/);
    expect(b.path('claude')).toBeNull();
    expect(b.status().claude.state).toBe('error');
    expect(readdirSync(join(home, 'bin'))).toEqual([]);
  });

  it('끊긴 받기는 이어받는다(Range)', async () => {
    const home = tmp();
    const t = makeTgz('claude', 'y'.repeat(5000));
    const url = 'https://registry.test/claude-1.0.0.tgz';
    const broken = registry({ [url]: t.buf }, { failAt: 100 });
    const b1 = new Binaries({ home, onChange: () => {}, fetch: broken.f, specs: { claude: spec('claude', '1.0.0', t.integrity) }, resolveInstalled: none });
    await expect(b1.ensure('claude')).rejects.toThrow();
    const ok = registry({ [url]: t.buf });
    const b2 = new Binaries({ home, onChange: () => {}, fetch: ok.f, specs: { claude: spec('claude', '1.0.0', t.integrity) }, resolveInstalled: none });
    await b2.ensure('claude');
    expect(ok.calls[0]!.range).toBe('bytes=100-');
    expect(b2.path('claude')).not.toBeNull();
  });

  it('수동 설치: 다른 곳에서 받은 tarball 을 조각 자리에 넣으면 네트워크 없이 검증 후 풀기', async () => {
    const home = tmp();
    const t = makeTgz('claude', 'manual');
    mkdirSync(join(home, 'bin'), { recursive: true });
    writeFileSync(join(home, 'bin', `.${PKG.claude.pkg.replace('/', '__')}@1.0.0.tgz.part`), t.buf);
    const r = registry({});
    const b = new Binaries({ home, onChange: () => {}, fetch: r.f, specs: { claude: spec('claude', '1.0.0', t.integrity) }, resolveInstalled: none });
    expect(readFileSync(await b.ensure('claude'), 'utf8')).toBe('manual');
    expect(r.calls).toHaveLength(0);
  });

  it('앱 업데이트로 버전이 바뀌면 새 버전을 받고 예전 버전은 지운다', async () => {
    const home = tmp();
    const v1 = makeTgz('claude', '1');
    const v2 = makeTgz('claude', '2');
    const r = registry({ 'https://registry.test/claude-1.0.0.tgz': v1.buf, 'https://registry.test/claude-2.0.0.tgz': v2.buf });
    await new Binaries({ home, onChange: () => {}, fetch: r.f, specs: { claude: spec('claude', '1.0.0', v1.integrity) }, resolveInstalled: none }).ensure('claude');
    const b2 = new Binaries({ home, onChange: () => {}, fetch: r.f, specs: { claude: spec('claude', '2.0.0', v2.integrity) }, resolveInstalled: none });
    expect(b2.needsDownload('claude')).toBe(true);
    const p = await b2.ensure('claude');
    expect(readFileSync(p, 'utf8')).toBe('2');
    expect(readdirSync(join(home, 'bin'))).toEqual([`${PKG.claude.pkg.replace('/', '__')}@2.0.0`]);
  });

  it('Codex 는 부를 때만 받는다(Claude 를 받아도 Codex 는 안 받음) · 패키지 안 vendor 경로', async () => {
    const home = tmp();
    const c = makeTgz('claude', 'c');
    const x = makeTgz(PKG.codex.exe, 'codex');
    const r = registry({ 'https://registry.test/claude-1.0.0.tgz': c.buf, 'https://registry.test/codex-0.1.0.tgz': x.buf });
    const b = new Binaries({ home, onChange: () => {}, fetch: r.f, specs: { claude: spec('claude', '1.0.0', c.integrity), codex: spec('codex', '0.1.0', x.integrity) }, resolveInstalled: none });
    await b.ensure('claude');
    expect(b.status().codex.state).toBe('missing');
    expect(r.calls.map((k) => k.url)).toEqual(['https://registry.test/claude-1.0.0.tgz']);
    const p = await b.ensure('codex');
    expect(p.endsWith(PKG.codex.exe)).toBe(true);
    expect(existsSync(p)).toBe(true);
  });

  it('설치된 패키지(소스 설치)가 있으면 받지 않고 그것을 쓴다', async () => {
    const home = tmp();
    const inst = tmp();
    writeFileSync(join(inst, 'claude'), 'installed');
    const r = registry({});
    const b = new Binaries({ home, onChange: () => {}, fetch: r.f, specs: { claude: spec('claude', '1.0.0', 'sha512-x') }, resolveInstalled: (pkg) => (pkg === PKG.claude.pkg ? inst : null) });
    expect(await b.ensure('claude')).toBe(join(inst, 'claude'));
    expect(b.status().claude.source).toBe('installed');
    expect(r.calls).toHaveLength(0);
  });

  it('경로 연결: 서버 공용(bins)이 받은 경로를 binPath·ensureBin 이 돌려준다', async () => {
    const home = tmp();
    const t = makeTgz('claude', 'z');
    const r = registry({ 'https://registry.test/claude-1.0.0.tgz': t.buf });
    initBinaries(new Binaries({ home, onChange: () => {}, fetch: r.f, specs: { claude: spec('claude', '1.0.0', t.integrity) }, resolveInstalled: none }));
    expect(binPath('claude')).toBeNull();
    let waited = 0;
    const p = await ensureBin('claude', () => { waited++; });
    expect(waited).toBe(1);
    expect(binPath('claude')).toBe(p);
    expect(await ensureBin('claude', () => { waited++; })).toBe(p);
    expect(waited).toBe(1);
  });

  it('소스 설치(공용 없음)는 node_modules 의 실행 파일 그대로', () => {
    initBinaries(null);
    const p = binPath('claude');
    if (p) expect(p).toContain('node_modules');
  });
});
