/**
 * 서비스가 무엇을 띄우는지 읽기 + 되돌릴 「직전 판」 보관.
 * 보관은 서버가 뜬 직후의 코드·화면·패키지를 ~/.hivelane/fallback/<판>/ 에 복제한다(APFS 복제라 자리를 거의 안 쓴다).
 * 받아 둔 새 코드가 망가져 있어도 이 폴더는 그대로라, 감시자가 여기로 되돌릴 수 있다.
 */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync } from 'node:fs';
import { userInfo } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { logger } from '../log.ts';
import { run } from '../util.ts';
import { fallbackDir, readJson, retarget, writeAtomic, type Launch, type Origin } from './files.ts';

const log = logger('restart');

export interface Service {
  label: string; domain: string; plist: string; errLog: string | null;
  /** 지금 서비스가 띄우는 것(보관한 판으로 도는 중이면 그 판을 가리킨다) */
  launch: Launch;
}

export interface PlistInfo { args: string[]; env: Record<string, string>; cwd: string | null }
export async function parsePlist(file: string): Promise<PlistInfo | null> {
  const r = await run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', file]);
  if (r.code !== 0) return null;
  try {
    const j = JSON.parse(r.stdout) as { ProgramArguments?: string[]; EnvironmentVariables?: Record<string, string>; WorkingDirectory?: string };
    return { args: j.ProgramArguments ?? [], env: j.EnvironmentVariables ?? {}, cwd: j.WorkingDirectory ?? null };
  } catch { return null; }
}

/** 이 서버를 띄운 launchd 서비스. launchd 아래가 아니거나 우리가 아는 모양이 아니면 null */
export async function readService(label = process.env.XPC_SERVICE_NAME ?? '', asApp = !!process.env.ELECTRON_RUN_AS_NODE): Promise<Service | null> {
  if (!label.includes('com.webjihong.hivelane')) return null;
  const domain = `gui/${userInfo().uid}`;
  const out = (await run('/bin/launchctl', ['print', `${domain}/${label}`])).stdout;
  const plist = out.match(/^\s*path = (.+)$/m)?.[1]?.trim();
  if (!plist || !existsSync(plist)) return null;
  const errLog = out.match(/^\s*stderr path = (.+)$/m)?.[1]?.trim() ?? null;
  const base = { label, domain, plist, errLog };
  if (asApp) return { ...base, launch: { file: plist, reload: true, text: readFileSync(plist, 'utf8') } };
  const exe = (await parsePlist(plist))?.args[0];
  if (!exe || !existsSync(exe)) return null;
  const text = readFileSync(exe, 'utf8').slice(0, 20_000);
  if (!text.startsWith('#!/bin/sh') || !/ && exec '/.test(text)) return null;
  return { ...base, launch: { file: exe, reload: false, text } };
}

/** 되돌리는 데 필요 없는 큰 폴더 */
const SKIP = new Set(['.git', 'node_modules', 'dist', 'desktop', 'tests', 'docs', 'coverage']);

async function clone(from: string, to: string): Promise<void> {
  const args = (c: boolean) => ['-n', '15', '/bin/cp', ...(c ? ['-c'] : []), '-R', '-p', from, to];
  let r = await run('/usr/bin/nice', args(true), { timeoutMs: 600_000 });
  if (r.code !== 0) { rmSync(to, { recursive: true, force: true }); r = await run('/usr/bin/nice', args(false), { timeoutMs: 900_000 }); }
  if (r.code !== 0) throw new Error(`${basename(from)}: ${r.stderr.trim().slice(0, 300)}`);
}

const hash = (...xs: string[]): string => { const h = createHash('sha256'); for (const x of xs) h.update(x).update('\0'); return h.digest('hex'); };
const slurp = (p: string): string => { try { return readFileSync(p, 'utf8'); } catch { return ''; } };

/** 이 판의 이름: 커밋 + 커밋 안 된 변경·화면 빌드·패키지 지문(같으면 다시 복제하지 않는다) */
async function idOf(kind: 'source' | 'app', root: string, sha: string | null, version: string): Promise<string> {
  if (kind === 'app') return `v${version}-${hash(slurp(join(root, 'Contents/Resources/app/dist/server/index.mjs')), slurp(join(root, 'Contents/Resources/app/dist/web/index.html'))).slice(0, 10)}`;
  const diff = (await run('git', ['-C', root, 'diff', 'HEAD'])).stdout;
  return `${(sha ?? `v${version}`).slice(0, 12)}-${hash(diff, slurp(join(root, 'dist/web/index.html')), slurp(join(root, 'node_modules/.package-lock.json'))).slice(0, 10)}`;
}

export interface KeepIn { home: string; kind: 'source' | 'app'; root: string; sha: string | null; version: string; launch: Launch; /** 복제하는 사이 코드가 바뀌었는지 볼 지금 커밋 */ head?: () => string | null }

/** 지금 도는 판을 복제해 둔다. 돌려주는 것은 fallback 폴더 이름(아직 「쓸 수 있음」 표시 전 — markGood) */
export async function keepCurrent(k: KeepIn): Promise<string> {
  const base = fallbackDir(k.home);
  mkdirSync(base, { recursive: true });
  const id = await idOf(k.kind, k.root, k.sha, k.version);
  const dir = join(base, id);
  if (existsSync(join(dir, 'origin.json'))) return id;
  const tmp = join(base, `.tmp-${id}`);
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  const t0 = Date.now();
  if (k.kind === 'app') await clone(k.root, join(tmp, basename(k.root)));
  else {
    const to = join(tmp, 'root');
    mkdirSync(join(to, 'dist'), { recursive: true });
    await clone(join(k.root, 'dist', 'web'), join(to, 'dist', 'web'));
    for (const n of readdirSync(k.root)) {
      if (SKIP.has(n) || (n.startsWith('.') && n !== '.npmrc')) continue;
      await clone(join(k.root, n), join(to, n));
    }
    // 서버가 뜬 뒤 새 커밋을 받았으면 폴더의 코드는 지금 도는 것이 아니다 → git 에서 지금 도는 커밋을 꺼낸다
    if (k.head && k.head() !== k.sha) {
      for (const n of readdirSync(to)) if (n !== 'dist') rmSync(join(to, n), { recursive: true, force: true });
      const tar = join(tmp, 'code.tar');
      const a = await run('git', ['-C', k.root, 'archive', '--format=tar', '-o', tar, k.sha ?? 'HEAD']);
      const x = a.code === 0 ? await run('/usr/bin/tar', ['-xf', tar, '-C', to]) : a;
      rmSync(tar, { force: true });
      if (x.code !== 0) throw new Error(`git archive: ${x.stderr.trim().slice(0, 300)}`);
      log.info('뜨는 사이 새 커밋을 받아, 지금 도는 커밋을 git 에서 꺼내 보관');
    }
    const mods = realpathSync(join(k.root, 'node_modules'));
    const nm = `nm-${hash(slurp(join(mods, '.package-lock.json')), mods).slice(0, 12)}`;
    if (!existsSync(join(base, nm, 'node_modules'))) {
      const nmTmp = join(base, `.tmp-${nm}`);
      rmSync(nmTmp, { recursive: true, force: true });
      mkdirSync(nmTmp, { recursive: true });
      await clone(mods, join(nmTmp, 'node_modules'));
      rmSync(join(base, nm), { recursive: true, force: true });
      renameSync(nmTmp, join(base, nm));
    }
    // 패키지끼리 서로 찾을 수 있게 실제 폴더 이름도 node_modules 로 둔다
    symlinkSync(join('..', '..', nm, 'node_modules'), join(to, 'node_modules'));
  }
  const origin: Origin = { id, kind: k.kind, root: k.root, sha: k.sha, version: k.version, at: new Date().toISOString(), launch: k.launch };
  writeAtomic(join(tmp, 'origin.json'), JSON.stringify(origin, null, 2));
  rmSync(dir, { recursive: true, force: true });
  renameSync(tmp, dir);
  log.info(`되돌릴 판 보관 ${id} · ${Math.round((Date.now() - t0) / 1000)}초`);
  return id;
}

export const keptRoot = (home: string, o: Pick<Origin, 'id' | 'kind' | 'root'>): string => join(fallbackDir(home), o.id, o.kind === 'app' ? basename(o.root) : 'root');
export const readKept = (home: string, id: string): Origin | null => readJson<Origin>(join(fallbackDir(home), id, 'origin.json'));
/** 탈 없이 돌아 본 판만 되돌릴 판으로 쓴다. 다시 설치했을 수 있어 띄우는 글은 새로 적는다 */
export const isGood = (home: string, id: string): boolean => existsSync(join(fallbackDir(home), id, 'good'));
export function markKept(home: string, id: string, launch: Launch): void {
  const o = readKept(home, id);
  if (!o) return;
  writeAtomic(join(fallbackDir(home), id, 'origin.json'), JSON.stringify({ ...o, launch }, null, 2));
  writeAtomic(join(fallbackDir(home), id, 'good'), new Date().toISOString());
}
/** 되돌릴 때 서비스가 띄울 글 */
export const backText = (home: string, o: Origin): string => retarget(o.launch, o.root, keptRoot(home, o));

/** 최근 2개만 두고 지운다(지금 도는 것·되돌릴 것은 늘 남긴다) */
export function pruneKept(home: string, use: string): void {
  const base = fallbackDir(home);
  const now = new Date();
  try { utimesSync(join(base, use, 'origin.json'), now, now); } catch { /* 없음 */ }
  const all = readdirSync(base);
  const at = (n: string) => lstatSync(join(base, n, 'origin.json'), { throwIfNoEntry: false })?.mtimeMs ?? 0;
  const vers = all.filter((n) => !n.startsWith('nm-') && !n.startsWith('.tmp-')).sort((a, b) => at(b) - at(a));
  const keep = new Set([use, ...vers.filter((v) => v !== use).slice(0, 1)]);
  for (const n of vers) if (!keep.has(n)) rmSync(join(base, n), { recursive: true, force: true });
  const mods = new Set([...keep].flatMap((n) => { try { return [basename(dirname(realpathSync(join(base, n, 'root', 'node_modules'))))]; } catch { return []; } }));
  for (const n of all) if (n.startsWith('.tmp-') || (n.startsWith('nm-') && !mods.has(n))) rmSync(join(base, n), { recursive: true, force: true });
}
