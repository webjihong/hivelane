/**
 * AI 실행 파일(Claude Code · Codex CLI) — 맥 앱(DMG)에는 넣지 않고(각 300MB 안팎) 처음 쓸 때 공식 npm 레지스트리에서 내려받는다.
 *
 * 찾는 순서: ① 설치된 패키지(node_modules — 소스로 도는 서버·예전 DMG는 지금처럼) ② ~/.hivelane/bin/<패키지>@<버전>/ 에 받아 둔 것
 *            ③ 없으면 받기(이 앱 버전이 package-lock 으로 고정한 정확한 버전 · lock 의 integrity(sha512)로 검증 · 이어받기).
 * 버전은 binaries.json(빌드 때 package-lock 에서 만듦) 또는 저장소의 package-lock.json 에서 읽는다.
 * 앱 업데이트로 버전이 바뀌면 새 버전을 받고, 예전 버전 폴더는 지운다(지금 버전만 보관).
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { BinaryView } from '../shared/types.ts';
import { logger } from './log.ts';
import { st } from './i18n.ts';

const log = logger('binaries');
const run = promisify(execFile);

export type BinName = 'claude' | 'codex';
export interface BinSpec { pkg: string; version: string; tarball: string; integrity: string; exe: string }

const TRIPLE = process.arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin';
/** 패키지 이름·패키지 안 실행 파일 위치 */
export const PKG: Record<BinName, { pkg: string; exe: string }> = {
  claude: { pkg: `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`, exe: 'claude' },
  codex: { pkg: `@openai/codex-${process.platform}-${process.arch}`, exe: `vendor/${TRIPLE}/bin/codex` },
};

/** package-lock.json 의 packages → 받을 정보 */
export function specsFromLock(lock: { packages?: Record<string, { version?: string; resolved?: string; integrity?: string }> }): Partial<Record<BinName, BinSpec>> {
  const out: Partial<Record<BinName, BinSpec>> = {};
  for (const name of Object.keys(PKG) as BinName[]) {
    const e = lock.packages?.[`node_modules/${PKG[name].pkg}`];
    if (e?.resolved && e.integrity && e.version) out[name] = { pkg: PKG[name].pkg, version: e.version, tarball: e.resolved, integrity: e.integrity, exe: PKG[name].exe };
  }
  return out;
}

/** 이 앱 버전이 요구하는 정확한 버전 */
function loadSpecs(): Partial<Record<BinName, BinSpec>> {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const f of [join(here, 'binaries.json'), join(here, '..', 'package-lock.json'), join(here, '..', '..', 'package-lock.json')]) {
    try {
      const j = JSON.parse(readFileSync(f, 'utf8')) as Record<string, unknown>;
      return f.endsWith('binaries.json') ? (j as Partial<Record<BinName, BinSpec>>) : specsFromLock(j as Parameters<typeof specsFromLock>[0]);
    } catch { /* 다음 */ }
  }
  return {};
}

/** sha512 검증(npm integrity 「sha512-<base64>」) */
export async function verifyIntegrity(file: string, integrity: string): Promise<boolean> {
  const m = integrity.match(/^sha512-(.+)$/);
  if (!m) return false;
  const h = createHash('sha512');
  await pipeline(createReadStream(file), h);
  return h.digest('base64') === m[1];
}

type Fetcher = typeof fetch;

export class Binaries {
  private specs: Partial<Record<BinName, BinSpec>>;
  private jobs = new Map<BinName, Promise<string>>();
  private prog = new Map<BinName, { got: number; total: number; startedAt: number; error: string | null }>();
  constructor(private d: { home: string; onChange: () => void; fetch?: Fetcher; specs?: Partial<Record<BinName, BinSpec>>; resolveInstalled?: (pkg: string) => string | null }) {
    this.specs = d.specs ?? loadSpecs();
  }
  private dir(): string { return join(this.d.home, 'bin'); }
  private target(name: BinName): string | null { const s = this.specs[name]; return s ? join(this.dir(), `${s.pkg.replace('/', '__')}@${s.version}`) : null; }

  /** ① 설치된 패키지 */
  installed(name: BinName): string | null {
    const res = this.d.resolveInstalled ?? ((pkg: string) => { try { return dirname(createRequire(import.meta.url).resolve(`${pkg}/package.json`)); } catch { return null; } });
    const dir = res(PKG[name].pkg);
    const p = dir ? join(dir, PKG[name].exe) : null;
    return p && existsSync(p) ? p : null;
  }
  /** ② 받아 둔 것(지금 버전) */
  downloaded(name: BinName): string | null {
    const t = this.target(name);
    const p = t ? join(t, this.specs[name]!.exe) : null;
    return p && existsSync(p) ? p : null;
  }
  /** 쓸 실행 파일 경로(없으면 null — ensure 로 받는다) */
  path(name: BinName): string | null { return this.installed(name) ?? this.downloaded(name); }
  /** 받기가 필요한 설치인가(설치된 패키지가 없음 = 맥 앱) */
  needsDownload(name: BinName): boolean { return !this.path(name); }

  status(): Record<BinName, BinaryView> {
    const out = {} as Record<BinName, BinaryView>;
    for (const name of Object.keys(PKG) as BinName[]) {
      const p = this.prog.get(name);
      const path = this.path(name);
      const s = this.specs[name];
      out[name] = {
        state: path ? 'ok' : this.jobs.has(name) ? 'downloading' : p?.error ? 'error' : 'missing',
        version: s?.version ?? null, source: this.installed(name) ? 'installed' : path ? 'downloaded' : null,
        got: p?.got ?? 0, total: p?.total ?? 0, startedAt: p?.startedAt ? new Date(p.startedAt).toISOString() : null, error: p?.error ?? null,
      };
    }
    return out;
  }

  /** 있으면 그 경로, 없으면 받아서(한 번에 하나) */
  ensure(name: BinName): Promise<string> {
    const have = this.path(name);
    if (have) return Promise.resolve(have);
    const cur = this.jobs.get(name);
    if (cur) return cur;
    const job = this.download(name).finally(() => { this.jobs.delete(name); this.d.onChange(); });
    this.jobs.set(name, job);
    this.d.onChange();
    return job;
  }

  private async download(name: BinName): Promise<string> {
    const s = this.specs[name];
    const final = this.target(name);
    if (!s || !final) throw new Error(st('{name}: 받을 버전 정보가 없습니다(binaries.json · package-lock)', { name }));
    mkdirSync(this.dir(), { recursive: true });
    const part = join(this.dir(), `.${s.pkg.replace('/', '__')}@${s.version}.tgz.part`);
    const p = { got: 0, total: 0, startedAt: Date.now(), error: null as string | null };
    this.prog.set(name, p);
    try {
      // 이어받기: 받다 만 파일이 있으면 그 뒤부터(서버가 Range 를 안 받으면 처음부터)
      let have = existsSync(part) ? statSync(part).size : 0;
      // 이미 다 받은 조각(또는 수동 설치로 넣어 둔 tarball)이 검증되면 받지 않고 바로 풀기
      if (have && (await verifyIntegrity(part, s.integrity))) { p.got = p.total = have; return await this.install(name, s, part, final, p); }
      const f = this.d.fetch ?? fetch;
      let r = await f(s.tarball, { headers: have ? { Range: `bytes=${have}-` } : {}, signal: AbortSignal.timeout(30 * 60_000) });
      if (have && r.status !== 206) { have = 0; if (r.status === 416) { r = await f(s.tarball, { signal: AbortSignal.timeout(30 * 60_000) }); } }
      if (!r.ok && r.status !== 206) throw new Error(st('내려받기 실패(HTTP {status})', { status: r.status }));
      const len = Number(r.headers.get('content-length') ?? 0);
      p.total = have + len; p.got = have;
      let last = 0;
      const counter = new TransformStream<Uint8Array, Uint8Array>({ transform: (chunk, ctl) => { p.got += chunk.byteLength; if (Date.now() - last > 500) { last = Date.now(); this.d.onChange(); } ctl.enqueue(chunk); } });
      await pipeline(Readable.fromWeb(r.body!.pipeThrough(counter) as unknown as import('node:stream/web').ReadableStream), createWriteStream(part, { flags: have ? 'a' : 'w' }));
      // 검증: lock 의 sha512 와 다르면 버리고 처음부터 다시 받게
      if (!(await verifyIntegrity(part, s.integrity))) { rmSync(part, { force: true }); throw new Error(st('검증 실패(sha512 불일치) — 받은 파일을 버렸습니다. 다시 시도하세요')); }
      return await this.install(name, s, part, final, p);
    } catch (e) {
      p.error = e instanceof Error ? e.message : String(e);
      log.warn(`${name} 받기 실패`, p.error);
      throw e;
    }
  }

  /** 검증된 tarball → 풀기·실행 권한·격리 속성 지우기 → 제자리로 옮기고 예전 버전 지우기 */
  private async install(name: BinName, s: BinSpec, part: string, final: string, p: { total: number }): Promise<string> {
    const tmp = `${final}.tmp`;
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(tmp, { recursive: true });
    await run('tar', ['-xzf', part, '-C', tmp, '--strip-components', '1']);
    const exe = join(tmp, s.exe);
    if (!existsSync(exe)) throw new Error(st('압축 안에 실행 파일이 없습니다: {exe}', { exe: s.exe }));
    await run('chmod', ['+x', exe]);
    // 격리 속성은 브라우저로 받은 파일에만 붙지만, 혹시 붙어 있으면 실행이 막히지 않게 지운다(코드 서명은 배포처 서명 그대로)
    await run('xattr', ['-dr', 'com.apple.quarantine', tmp]).catch(() => undefined);
    rmSync(final, { recursive: true, force: true });
    renameSync(tmp, final);
    rmSync(part, { force: true });
    this.prune(name);
    log.info(`${name} ${s.version} 받음 (${Math.round(p.total / 1048576)}MB)`);
    return join(final, s.exe);
  }

  /** 예전 버전 폴더 지우기(지금 버전만 보관) */
  private prune(name: BinName): void {
    const keep = this.target(name)!.split('/').pop()!;
    const prefix = `${PKG[name].pkg.replace('/', '__')}@`;
    for (const n of readdirSync(this.dir())) if (n.startsWith(prefix) && n !== keep) rmSync(join(this.dir(), n), { recursive: true, force: true });
  }
}

/** 서버 전체가 쓰는 하나(server/index.ts 에서 만든다 · 테스트·도구에서는 없을 수 있음) */
let shared: Binaries | null = null;
export function initBinaries(b: Binaries | null): void { shared = b; }
export function bins(): Binaries | null { return shared; }
/** 쓸 실행 파일 경로(받지는 않음) — 없으면 null */
export function binPath(name: BinName): string | null {
  if (shared) return shared.path(name);
  try { const dir = dirname(createRequire(import.meta.url).resolve(`${PKG[name].pkg}/package.json`)); const p = join(dir, PKG[name].exe); return existsSync(p) ? p : null; } catch { return null; }
}
/** 쓸 실행 파일 경로(없으면 받고 나서) · onWait 는 받기를 기다려야 할 때 한 번 */
export async function ensureBin(name: BinName, onWait?: () => void): Promise<string | null> {
  const have = binPath(name);
  if (have || !shared) return have;
  onWait?.();
  return shared.ensure(name);
}
