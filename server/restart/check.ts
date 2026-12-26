/**
 * 재시작 전 점검 — 하나라도 「안 됨」이면 재시작하지 않는다.
 * 가장 중요한 것은 시험 기동: 재시작 뒤와 똑같은 명령을 **DB 사본 · 다른 포트 · 빈 데이터 폴더**로 띄워 본다.
 * 시험 서버는 팀을 깨우지 않고(HIVELANE_TRIAL), macOS 샌드박스로 밖에 나가는 연결과 시험 폴더 밖 쓰기를 막는다.
 */
import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, openSync, closeSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import type { RestartCheck, RestartCheckItem } from '../../shared/restart.ts';
import type { DB } from '../db/index.ts';
import { st } from '../i18n.ts';
import { logger } from '../log.ts';
import { run, sleep } from '../util.ts';
import { appliedMigrations, cloneDb, readJson, restartDir, type Launch } from './files.ts';
import { parsePlist, type Service } from './keep.ts';

const log = logger('restart');
const GB = 1024 ** 3;
export const TRIAL_MS = 60_000;

/** 화면 빌드에 남기는 표시(vite.config.ts 가 쓴다) */
export interface WebMeta { sha: string | null; api: number; builtAt: string }

/** 재시작하면 뜰 코드의 폴더들 */
export interface Target { kind: 'source' | 'app'; root: string; /** package.json 이 있는 곳 */ code: string; web: string; guardian: string }
export function targetOf(kind: 'source' | 'app', root: string): Target {
  const code = kind === 'app' ? join(root, 'Contents', 'Resources', 'app') : root;
  return { kind, root, code, web: join(code, 'dist', 'web'), guardian: kind === 'app' ? join(code, 'dist', 'server', 'guardian.mjs') : join(code, 'server', 'restart', 'guardian.mjs') };
}

/** 화면이 이 코드의 것인가: 빌드 표시의 커밋과 지금 커밋 사이에 화면 쪽이 바뀌지 않았어야 한다 */
export async function webProblem(t: Target, head: string | null): Promise<string | null> {
  const index = join(t.web, 'index.html');
  if (!existsSync(index)) return st('화면 빌드가 없습니다');
  if (t.kind === 'app') return null;
  const src = ['web', 'shared', 'vite.config.ts', 'package-lock.json'];
  const meta = readJson<WebMeta>(join(t.web, 'build.json'));
  if (meta?.sha && head) {
    if (meta.sha === head) return null;
    const d = await run('git', ['-C', t.root, 'diff', '--name-only', meta.sha, head, '--', ...src]);
    if (d.code === 0) return d.stdout.trim() ? st('화면이 옛 커밋({sha})으로 빌드돼 있습니다', { sha: meta.sha.slice(0, 7) }) : null;
  }
  // 표시가 없는 옛 빌드: 화면 쪽 마지막 커밋보다 뒤에 만들었으면 맞는 것으로 본다
  const last = await run('git', ['-C', t.root, 'log', '-1', '--format=%ct', '--', ...src]);
  return statSync(index).mtimeMs / 1000 >= Number(last.stdout.trim() || 0) ? null : st('화면 빌드가 코드보다 오래됐습니다');
}

/** 들어가는 변경(커밋 제목 — 이 저장소의 제목은 사람이 읽을 말로 쓴다) */
export async function changesOf(root: string, from: string | null, to: string | null): Promise<RestartCheck['changes']> {
  const none = { commits: [], more: 0, notes: null };
  if (!from || !to || from === to) return none;
  const r = await run('git', ['-C', root, 'log', '--no-merges', '--format=%h%x09%s', `${from}..${to}`]);
  if (r.code !== 0) return none;
  const all = r.stdout.split('\n').filter(Boolean).map((l) => { const [sha, ...t] = l.split('\t'); return { sha: sha!, title: t.join('\t').slice(0, 200) }; });
  return { commits: all.slice(0, 12), more: Math.max(0, all.length - 12), notes: null };
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => { const s = createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => resolve(p)); }); });
}

/** 시험 서버가 밖에 손대지 못하게: 나가는 연결 전부 · 시험 폴더 밖 쓰기 · 다른 프로세스에 신호 보내기 금지 */
export function sandboxProfile(dir: string): string {
  const q = JSON.stringify(dir);
  return `(version 1)\n(allow default)\n(deny network-outbound)\n(deny file-write*)\n(allow file-write* (subpath ${q}) (subpath "/dev"))\n(deny signal)\n(allow signal (target same-sandbox))\n`;
}

export interface Trial { ok: boolean; error: string | null; ms: number; version: string | null; migrations: Map<number, string> | null }

/** 새 코드를 실제로 띄워 본다. dbFrom 은 지금 열려 있는 DB */
export async function trialBoot(o: { home: string; db: DB; dbPath: string; service: Pick<Service, 'plist'>; launch: Launch; timeoutMs?: number }): Promise<Trial> {
  const base = join(restartDir(o.home), 'trial');
  rmSync(base, { recursive: true, force: true });
  mkdirSync(join(base, 'home', 'logs'), { recursive: true });
  mkdirSync(join(base, 'tmp'), { recursive: true });
  const dir = realpathSync(base);
  const home = join(dir, 'home');
  const out = join(dir, 'out.log');
  const t0 = Date.now();
  let child: ReturnType<typeof spawn> | null = null;
  try {
    cloneDb(o.db, o.dbPath, join(home, 'hivelane.db'));
    // 재시작 뒤 launchd 가 띄울 것과 같은 명령·환경
    const file = join(dir, o.launch.reload ? 'launch.plist' : 'launch.sh');
    writeFileSync(file, o.launch.text);
    const plist = await parsePlist(o.launch.reload ? file : o.service.plist);
    const args = o.launch.reload ? plist?.args ?? [] : ['/bin/sh', file];
    if (!args.length) return { ok: false, error: 'plist', ms: 0, version: null, migrations: null };
    const [port, remote] = [await freePort(), await freePort()];
    const env: NodeJS.ProcessEnv = {
      ...plist?.env, HIVELANE_HOME: home, HIVELANE_PORT: String(port), HIVELANE_REMOTE_PORT: String(remote), HIVELANE_TRIAL: '1', HIVELANE_SECRETS: 'memory',
      HIVELANE_NO_CAFFEINATE: '1', HIVELANE_NO_UPDATE_CHECK: '1', TMPDIR: join(dir, 'tmp'),
    };
    const profile = join(dir, 'sandbox.sb');
    writeFileSync(profile, sandboxProfile(dir));
    const fd = openSync(out, 'w');
    const c = child = spawn('/usr/bin/sandbox-exec', ['-f', profile, ...args], { cwd: dir, env, detached: true, stdio: ['ignore', fd, fd] });
    closeSync(fd);
    let gone: number | string | null = null;
    c.on('exit', (code, sig) => { gone = code ?? sig ?? 1; });
    c.on('error', (e) => { gone = e.message; });
    const get = async (path: string) => { try { const r = await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(5000) }); return { status: r.status, text: await r.text() }; } catch { return null; } };
    const tail = () => {
      try {
        const ls = readFileSync(out, 'utf8').trim().split('\n').map((l) => l.trim());
        const at = ls.findIndex((l) => /^([A-Z]\w*)?Error\b|Cannot find|not found/.test(l));
        return (at < 0 ? ls.slice(-1) : ls.slice(at, at + 2)).filter((l) => l && !l.startsWith('at ')).join(' ').slice(0, 300);
      } catch { return ''; }
    };
    while (Date.now() - t0 < (o.timeoutMs ?? TRIAL_MS)) {
      if (gone !== null) return { ok: false, error: tail() || String(gone), ms: Date.now() - t0, version: null, migrations: null };
      const h = await get('/api/health');
      if (h?.status === 200) {
        const j = JSON.parse(h.text) as { version?: string; trial?: boolean };
        // 시험 기동을 모르는 옛 코드면 팀을 깨웠을 수 있다(샌드박스 안이라 밖에는 영향 없음)
        if (!j.trial) return { ok: false, error: st('이 코드는 시험 기동을 지원하지 않습니다'), ms: Date.now() - t0, version: j.version ?? null, migrations: null };
        const [state, page] = [await get('/api/state'), await get('/')];
        if (state?.status !== 200) return { ok: false, error: `/api/state ${state?.status ?? '-'} · ${tail()}`, ms: Date.now() - t0, version: j.version ?? null, migrations: null };
        if (page?.status !== 200 || !page.text.includes('id="root"')) return { ok: false, error: `/ ${page?.status ?? '-'}`, ms: Date.now() - t0, version: j.version ?? null, migrations: null };
        return { ok: true, error: null, ms: Date.now() - t0, version: j.version ?? null, migrations: appliedMigrations(join(home, 'hivelane.db')) };
      }
      await sleep(300);
    }
    return { ok: false, error: tail() || st('{n}초 안에 응답하지 않았습니다', { n: Math.round((o.timeoutMs ?? TRIAL_MS) / 1000) }), ms: Date.now() - t0, version: null, migrations: null };
  } finally {
    if (child?.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* 이미 꺼짐 */ } }
    await sleep(200);
    rmSync(base, { recursive: true, force: true });
  }
}

export interface CheckIn {
  home: string; db: DB; dbPath: string; service: Service; target: Target; launch: Launch;
  from: { sha: string | null; version: string }; to: { sha: string | null; version: string };
  kept: { ready: boolean; why: string | null };
  /** 횟수 제한에 걸렸으면 이유 */
  limited: string | null;
  notes: string | null;
  free: number;
  onStep: (c: RestartCheck) => void;
  trial?: typeof trialBoot;
}

export async function preflight(d: CheckIn): Promise<RestartCheck> {
  const c: RestartCheck = { state: 'running', at: new Date().toISOString(), step: null, items: [], changes: { commits: [], more: 0, notes: d.notes }, db: [] };
  const step = (s: string) => { c.step = s; d.onStep(c); };
  const add = (key: RestartCheckItem['key'], level: RestartCheckItem['level'], title: string, text: string) => { c.items.push({ key, level, title, text }); d.onStep(c); };
  const done = () => { c.step = null; c.state = c.items.some((i) => i.level === 'bad') ? 'bad' : 'ok'; c.at = new Date().toISOString(); log.info(`점검 ${c.state} · ${c.items.filter((i) => i.level !== 'ok').map((i) => `${i.key}: ${i.text}`).join(' · ')}`); d.onStep(c); return c; };
  const bad = () => c.items.some((i) => i.level === 'bad');

  step(st('기본 점검'));
  c.changes = { ...(await changesOf(d.target.root, d.from.sha, d.to.sha)), notes: d.notes };
  if (d.limited) add('limit', 'bad', st('되풀이 방지'), d.limited);
  add('kept', d.kept.ready ? 'ok' : 'bad', st('되돌릴 판'), d.kept.ready ? st('지금 도는 판을 보관해 두었습니다. 새 서버가 안 뜨면 여기로 돌아옵니다.') : d.kept.why ?? st('지금 도는 판을 보관하는 중입니다. 1~2분 뒤 다시 누르세요.'));

  // 실행 파일: 껍데기 스크립트에 적힌 node 나 앱 실행 파일이 사라졌으면(brew 정리 등) 재시작하는 순간 못 뜬다
  const exe = d.launch.reload ? d.launch.text.match(/<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]+)</)?.[1]?.replace(/&amp;/g, '&') : d.launch.text.match(/ && exec '([^']+)'/)?.[1];
  let exeOk = false;
  try { if (exe) { accessSync(exe, constants.X_OK); exeOk = true; } } catch { /* 없음 */ }
  add('launch', exeOk ? 'ok' : 'bad', st('실행 파일'), exeOk ? st('있음') : st('서버를 띄울 실행 파일이 없습니다: {p}. 맥에서 npm run service:install 을 실행하세요.', { p: exe ?? '-' }));

  const need = statSync(d.dbPath).size + GB;
  add('disk', d.free >= need ? 'ok' : 'bad', st('디스크 여유'), d.free >= need ? st('{n}GB 남음', { n: Math.floor(d.free / GB) }) : st('{n}GB 만 남았습니다. {m}GB 가 필요합니다.', { n: (d.free / GB).toFixed(1), m: (need / GB).toFixed(1) }));

  if (!existsSync(d.target.guardian)) add('target', 'bad', st('새 코드'), st('받아 둔 코드가 원격 재시작을 지원하지 않는 옛 판입니다. 맥에서 재시작하세요.'));
  else if (d.target.kind === 'source') {
    const dirty = (await run('git', ['-C', d.target.root, 'status', '--porcelain', '--untracked-files=no'])).stdout.split('\n').filter(Boolean).length;
    if (dirty) add('target', 'warn', st('새 코드'), st('커밋하지 않은 변경 {n}개도 함께 적용됩니다.', { n: dirty }));
  }

  const web = await webProblem(d.target, d.to.sha);
  add('web', web ? 'bad' : 'ok', st('화면 빌드'), web ? st('{why}. 맥에서 npm run build 를 실행하세요.', { why: web }) : st('서버 코드와 맞음'));
  if (bad()) return done();

  step(st('시험 기동 — DB 사본과 다른 포트로 새 코드를 띄워 보는 중'));
  const before = new Set((d.db.prepare('SELECT id FROM _migrations').all() as { id: number }[]).map((r) => r.id));
  let t: Trial;
  try { t = await (d.trial ?? trialBoot)({ home: d.home, db: d.db, dbPath: d.dbPath, service: d.service, launch: d.launch }); } catch (e) { t = { ok: false, error: e instanceof Error ? e.message : String(e), ms: 0, version: null, migrations: null }; }
  add('trial', t.ok ? 'ok' : 'bad', st('시험 기동'), t.ok ? st('DB 사본으로 {n}초 만에 정상 응답', { n: (t.ms / 1000).toFixed(1) }) : st('새 코드가 시작되지 않습니다: {e}', { e: t.error ?? '-' }));
  if (t.ok && t.migrations) {
    c.db = [...t.migrations].filter(([id]) => !before.has(id)).map(([, name]) => name);
    add('db', c.db.length ? 'warn' : 'ok', st('DB 구조'), c.db.length ? st('구조 변경 {n}건이 적용됩니다. 바꾸기 직전에 자동으로 백업하고, 되돌리면 그 백업으로 돌아갑니다.', { n: c.db.length }) : st('바뀌지 않음'));
  }
  return done();
}
