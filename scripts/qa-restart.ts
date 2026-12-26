/**
 * 서버 재시작을 진짜 launchd 로 시험한다 — 실제 서비스와 이름·포트·데이터·코드 폴더가 모두 다르다.
 *   npx tsx scripts/qa-restart.ts [시나리오…] [--slot=N] [--keep]   (slot 이 다르면 동시에 돌릴 수 있다)
 *   … 앱 --app=<Hivelane.app>   맥 앱 설치 방식(묶은 서버 · plist 를 바꿔 되돌림). 앱은 HIVELANE_DMG_OUT=… npm run dist:mac 으로 만든 것
 * .qa-restart-N/ 아래에 이 저장소의 복제본(git)·빈 데이터 폴더를 만들고 com.webjihong.hivelane.qa-restart 로 띄운다. 끝나면 서비스와 폴더를 지운다.
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import type { RestartView } from '../shared/restart.ts';
import { launcherText } from '../server/restart/files.ts';

const ROOT = join(import.meta.dirname, '..');
const SLOT = Number(process.argv.find((a) => a.startsWith('--slot='))?.slice(7) ?? 0);
const QA = join(ROOT, `.qa-restart-${SLOT}`);
const REPO = join(QA, 'repo');
const HOME = join(QA, 'home');
const PORT = 4710 + SLOT * 10;
const LABEL = `com.webjihong.hivelane.qa-restart-${SLOT}`;
const DOMAIN = `gui/${userInfo().uid}`;
const PLIST = join(QA, 'service.plist');
const EXE = join(HOME, 'Hivelane.app', 'Contents', 'MacOS', 'Hivelane');
const APP_SRC = process.argv.find((a) => a.startsWith('--app='))?.slice(6) ?? null;
const APP = join(QA, 'Hivelane.app');
const APP_CODE = join(APP, 'Contents', 'Resources', 'app');
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sh = (cmd: string, args: string[], cwd = ROOT) => { const r = spawnSync(cmd, args, { cwd, encoding: 'utf8' }); return { ok: r.status === 0, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() }; };
const must = (cmd: string, args: string[], cwd = ROOT) => { const r = sh(cmd, args, cwd); if (!r.ok) throw new Error(`${cmd} ${args.join(' ')}\n${r.out}`); return r.out; };
const git = (...a: string[]) => must('git', ['-c', 'user.name=qa', '-c', 'user.email=qa@example.invalid', '-c', 'commit.gpgsign=false', ...a], REPO);

interface Health { ok: boolean; boot: string; sha: string | null; kept: string | null; ready: boolean }
async function health(): Promise<Health | null> { try { const r = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(3000) }); return r.ok ? ((await r.json()) as Health) : null; } catch { return null; } }
async function until<T>(what: string, ms: number, fn: () => Promise<T | null | false | undefined>): Promise<T> {
  const t = Date.now();
  for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() - t > ms) throw new Error(`시간 초과: ${what}`); await sleep(300); }
}
async function call(method: string, path: string, body?: unknown): Promise<{ status: number; json: RestartView & { error?: string } }> {
  const r = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', 'x-hivelane': '1' }, ...(method === 'GET' ? {} : { body: JSON.stringify(body ?? {}) }) });
  return { status: r.status, json: (await r.json()) as RestartView & { error?: string } };
}
const view = async () => (await call('GET', '/api/restart')).json;
const checked = async () => { await call('POST', '/api/restart/check'); return until('점검', 90_000, async () => { const x = await view(); return x.check && x.check.state !== 'running' ? x : null; }); };
const kept = () => until('되돌릴 판 보관', 180_000, async () => { const v = await checked(); return v.check!.items.find((i) => i.key === 'kept')?.level === 'ok' ? v : (await sleep(3000), null); });
const head = () => git('rev-parse', 'HEAD');
const opOf = () => JSON.parse(readFileSync(join(HOME, 'restart', 'op.json'), 'utf8')) as { id: string; phase: string; result: Record<string, unknown>; limits?: unknown };
const ended = (id: string | null) => until('재시작 끝', 240_000, async () => { const o = opOf(); return o.id !== id && ['done', 'rolled-back', 'failed', 'aborted'].includes(o.phase) ? o : null; });
const lastId = () => { try { return opOf().id; } catch { return null; } };
const assert = (c: unknown, m: string) => { if (!c) throw new Error(`틀림: ${m}`); console.log(`   ✓ ${m}`); };

function plist(env: Record<string, string>): string {
  const node = process.execPath;
  const args = APP_SRC ? [join(APP, 'Contents', 'MacOS', 'Hivelane'), join(APP_CODE, 'dist', 'server', 'index.mjs')] : [EXE];
  const e = { ...(APP_SRC ? { ELECTRON_RUN_AS_NODE: '1', HIVELANE_WEB_DIST: join(APP_CODE, 'dist', 'web') } : {}), NODE_ENV: 'production', PATH: `${dirname(node)}:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: process.env.HOME!, HIVELANE_HOME: HOME, HIVELANE_PORT: String(PORT), HIVELANE_NO_UPDATE_CHECK: '1', HIVELANE_NO_CAFFEINATE: '1', HIVELANE_SECRETS: 'memory', HIVELANE_LANG: 'ko', ...env };
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${LABEL}</string>
<key>ProgramArguments</key><array>${args.map((a) => `<string>${a}</string>`).join('')}</array>
<key>WorkingDirectory</key><string>${APP_SRC ? HOME : REPO}</string>
<key>EnvironmentVariables</key><dict>${Object.entries(e).map(([k, v]) => `<key>${k}</key><string>${v.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</string>`).join('')}</dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>10</integer>
<key>StandardOutPath</key><string>${join(HOME, 'logs', 'out.log')}</string><key>StandardErrorPath</key><string>${join(HOME, 'logs', 'err.log')}</string>
</dict></plist>`;
}
async function off(): Promise<void> {
  for (const l of [`${LABEL}.restart`, LABEL]) sh('launchctl', ['bootout', `${DOMAIN}/${l}`]);
  for (let i = 0; i < 30 && sh('launchctl', ['print', `${DOMAIN}/${LABEL}`]).ok; i++) await sleep(500);
}
async function on(env: Record<string, string> = {}): Promise<void> {
  await off();
  writeFileSync(PLIST, plist({ HIVELANE_TEST_SERVER: '1', HIVELANE_RESTART_LIMITS: JSON.stringify({ boot: 60_000, steady: 3000, soak: 10_000, back: 90_000 }), ...env }));
  for (let i = 0; i < 20; i++) { if (sh('launchctl', ['bootstrap', DOMAIN, PLIST]).ok) break; await sleep(1000); }
  await until('서버 뜸', 60_000, health);
}
function setup(): void {
  rmSync(QA, { recursive: true, force: true });
  mkdirSync(join(HOME, 'logs'), { recursive: true });
  mkdirSync(dirname(EXE), { recursive: true });
  if (APP_SRC) { must('cp', ['-c', '-R', '-p', APP_SRC, APP]); return; }
  must('git', ['clone', '-q', '--local', ROOT, REPO]);
  // 커밋하지 않은 지금 코드도 시험한다
  const files = must('git', ['ls-files', '-m', '-o', '--exclude-standard']).split('\n').filter((f) => f && !f.startsWith('.omc/') && !f.startsWith('.qa-'));
  for (const f of files) if (existsSync(join(ROOT, f))) { mkdirSync(dirname(join(REPO, f)), { recursive: true }); cpSync(join(ROOT, f), join(REPO, f)); }
  git('add', '-A'); git('commit', '-q', '--allow-empty', '-m', '시험 기준');
  must('cp', ['-c', '-R', realpathSync(join(ROOT, 'node_modules')), join(REPO, 'node_modules')]);
  must('npm', ['run', 'build'], REPO);
  writeFileSync(EXE, launcherText(REPO, process.execPath), { mode: 0o755 });
}
/** 새 커밋을 받은 것처럼 */
function commit(title: string, edit: () => void): string { edit(); git('add', '-A'); git('commit', '-q', '-m', title); return head(); }
const revert = (sha: string) => git('reset', '-q', '--hard', sha);
/** 실제로 커밋했을 때와 같게: DB 구조 변경 하나 더 */
const addMigration = () => { const f = join(REPO, 'server/db/schema.ts'); const s = readFileSync(f, 'utf8'); const i = s.lastIndexOf('];'); writeFileSync(f, `${s.slice(0, i)}  { id: 9001, name: 'qa_restart', sql: 'CREATE TABLE qa_restart (x INTEGER)' },\n${s.slice(i)}`); };
const db = <T>(fn: (d: Database.Database) => T): T => { const d = new Database(join(HOME, 'hivelane.db')); try { d.pragma('busy_timeout = 5000'); return fn(d); } finally { d.close(); } };
const hasTable = () => db((d) => !!d.prepare("SELECT 1 FROM sqlite_master WHERE name = 'qa_restart'").get());
const clearHistory = () => rmSync(join(HOME, 'restart', 'history.jsonl'), { force: true });

const S: Record<string, () => Promise<void>> = {
  async 정상() {
    await kept();
    const sha = commit('✨ 시험용 변경 — 화면은 그대로', () => appendFileSync(join(REPO, 'server/version.ts'), '\n// qa\n'));
    const v = await kept();
    assert(v.check!.state === 'ok', `점검 통과: ${v.check!.items.map((i) => `${i.key}=${i.level}`).join(' ')} · ${v.check!.items.find((i) => i.key === 'trial')?.text}`);
    assert(v.check!.changes.commits[0]?.title.includes('시험용 변경'), '들어가는 변경에 커밋 제목');
    const no = await call('POST', '/api/restart', { mode: 'now' });
    assert(no.status === 400, '「지금」은 확인 없이 거절');
    const id = lastId(), b = await health(), t = Date.now();
    let down = 0, upAt = 0;
    assert((await call('POST', '/api/restart', { mode: 'now', confirm: true })).status === 200, '「지금 재시작」 받음');
    const o = await until('끝', 120_000, async () => { const h = await health(); if (!h) down ||= Date.now(); else if (down && !upAt) upAt = Date.now(); const x = opOf(); return x.id !== id && ['done', 'rolled-back', 'failed'].includes(x.phase) ? x : null; });
    const h = (await health())!;
    assert(o.phase === 'done' && h.sha === sha && h.boot !== b!.boot && h.ready, `새 커밋 ${sha.slice(0, 7)} 로 돌고 있음 · 끊긴 시간 ${((upAt - down) / 1000).toFixed(1)}초 · 전체 ${Math.round((Date.now() - t) / 1000)}초`);
    const last = await until('결과', 10_000, async () => (await view()).last);
    assert(last.by.from === 'mac' && last.phase === 'done', '누가·언제·결과가 남음');
  },
  async 안뜸() {
    const good = head();
    await kept();
    const sha = commit('💥 뜨자마자 죽는 코드(시험 기동은 통과)', () => { const f = join(REPO, 'server/index.ts'); writeFileSync(f, `if (process.env.HIVELANE_TRIAL !== '1') throw new Error('qa: 새 코드가 안 뜸');\n${readFileSync(f, 'utf8')}`); });
    const id = lastId();
    await call('POST', '/api/restart', { mode: 'now', confirm: true });
    const t = Date.now(), o = await ended(id), h = await until('되돌린 서버', 30_000, health);
    assert(o.phase === 'rolled-back' && h.sha === good && !!h.kept, `직전 판 ${good.slice(0, 7)} 로 되돌아옴 · ${Math.round((Date.now() - t) / 1000)}초 · 까닭 ${o.result.why} · ${o.result.error}`);
    await until('일 시작', 30_000, async () => (await health())?.ready);
    const v = await view();
    assert(v.onFallback && v.stale && v.target.sha === sha, '보관한 판으로 도는 중 · 새 코드는 아직 적용 안 됨으로 표시');
    // 같은 코드로 한 번 더 → 되돌아옴 → 세 번째는 막힘
    const id2 = lastId();
    await call('POST', '/api/restart', { mode: 'now', confirm: true });
    assert((await ended(id2)).phase === 'rolled-back', '보관한 판에서 다시 시도해도 되돌아옴');
    await until('뜸', 30_000, async () => (await health())?.ready);
    await call('POST', '/api/restart/check');
    const c = await until('점검', 60_000, async () => { const x = await view(); return x.check && x.check.state !== 'running' ? x.check : null; });
    assert(c.state === 'bad' && c.items.some((i) => i.key === 'limit'), `되풀이 방지: ${c.items.find((i) => i.key === 'limit')?.text}`);
    // 고친 커밋을 받으면 보관한 판에서 새 판으로 넘어간다
    revert(good);
    const fixed = commit('🐛 고침', () => appendFileSync(join(REPO, 'server/version.ts'), '\n// fixed\n'));
    clearHistory();
    const id3 = lastId();
    await call('POST', '/api/restart', { mode: 'now', confirm: true });
    const o3 = await ended(id3), h3 = (await health())!;
    assert(o3.phase === 'done' && h3.sha === fixed && !h3.kept, '고친 커밋으로는 원래 저장소에서 다시 돈다');
  },
  async 시험기동실패() {
    const good = head();
    await kept();
    commit('💥 문법이 깨진 코드', () => appendFileSync(join(REPO, 'server/version.ts'), '\nconst = ;\n'));
    const b = (await health())!, id = lastId();
    await call('POST', '/api/restart', { mode: 'now', confirm: true });
    const c = await until('점검', 60_000, async () => { const x = await view(); return x.check?.state === 'bad' ? x.check : null; });
    assert(c.items.some((i) => i.key === 'trial' && i.level === 'bad'), `시험 기동에서 걸림: ${c.items.find((i) => i.key === 'trial')?.text}`);
    await sleep(2000);
    assert((await health())!.boot === b.boot && lastId() === id, '재시작하지 않음(서버 그대로)');
    revert(good);
    commit('✨ 화면만 바뀐 커밋(빌드 안 함)', () => appendFileSync(join(REPO, 'web/src/copy.ts'), '\n// qa\n'));
    await call('POST', '/api/restart/check');
    const w = await until('점검', 60_000, async () => { const x = await view(); return x.check && x.check.state !== 'running' ? x.check : null; });
    assert(w.items.some((i) => i.key === 'web' && i.level === 'bad') && !w.items.some((i) => i.key === 'trial'), `화면 빌드가 옛것이면 막힘: ${w.items.find((i) => i.key === 'web')?.text}`);
    revert(good);
  },
  async DB변경() {
    const good = head();
    clearHistory();
    await kept();
    // ① 구조가 바뀐 뒤 죽는 코드 → DB 도 되돌림
    commit('💥 DB 를 바꾼 뒤 죽는 코드', () => { addMigration(); const f = join(REPO, 'server/index.ts'); const s = readFileSync(f, 'utf8'); writeFileSync(f, s.replace('initServerI18n(() =>', "if (!trial) throw new Error('qa: DB 를 바꾼 뒤 죽음');\ninitServerI18n(() =>")); });
    db((d) => d.exec("CREATE TABLE qa_mark (x); INSERT INTO qa_mark VALUES ('전')"));
    const id = lastId();
    await call('POST', '/api/restart', { mode: 'now', confirm: true });
    const o = await ended(id);
    const h = await until('뜸', 30_000, async () => { const x = await health(); return x?.ready ? x : null; });
    assert(o.phase === 'rolled-back' && h.sha === good && !!o.result.dbFrom, `DB 까지 되돌림(${o.result.dbFrom}) · ${o.result.error}`);
    assert(!hasTable() && db((d) => !!d.prepare("SELECT 1 FROM qa_mark WHERE x = '전'").get()), '새 구조는 없고 재시작 전 기록은 그대로');
    // ② 잘 뜨는 구조 변경 → 점검에 표시·백업·적용
    revert(good);
    clearHistory();
    const sha = commit('✨ DB 구조 변경', addMigration);
    await call('POST', '/api/restart/check');
    const c = await until('점검', 60_000, async () => { const x = await view(); return x.check && x.check.state !== 'running' ? x.check : null; });
    assert(c.db.join() === 'qa_restart' && c.state === 'ok' && !hasTable(), `확인 화면에 구조 변경 표시(${c.db}) · 시험 기동은 진짜 DB 를 건드리지 않음`);
    const id2 = lastId();
    await call('POST', '/api/restart', { mode: 'now', confirm: true });
    const o2 = await ended(id2);
    assert(o2.phase === 'done' && (await health())!.sha === sha && hasTable(), '구조 변경 적용됨');
    assert(sh('ls', [join(HOME, 'backups')]).out.includes('pre-restart-'), '바꾸기 전 백업이 있음');
  },
  async 예약() {
    clearHistory();
    commit('✨ 예약 시험', () => appendFileSync(join(REPO, 'server/version.ts'), '\n// idle\n'));
    await kept();
    const orgId = (db((d) => d.prepare('SELECT id FROM orgs LIMIT 1').get()) as { id: string }).id;
    const now = new Date().toISOString();
    const cols = db((d) => (d.prepare('PRAGMA table_info(teams)').all() as { name: string; notnull: number; dflt_value: string | null; type: string }[]).filter((c) => c.notnull && c.dflt_value === null).map((c) => c.name));
    const val: Record<string, unknown> = { id: 'tm-qa', name: '시험 팀', state: 'running', lifetime: 'task', org_id: orgId, created_at: now, updated_at: now, managed_by: 'po', stage: 0 };
    const names = [...new Set([...cols, 'id', 'name', 'state', 'lifetime', 'org_id', 'created_at', 'updated_at'])];
    db((d) => d.prepare(`INSERT INTO teams (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`).run(...names.map((n) => val[n] ?? '')));
    const b = (await health())!, id = lastId();
    await call('POST', '/api/restart', { mode: 'idle' });
    await sleep(14_000);
    let v = await view();
    assert(v.plan && v.plan.busy.some((x) => x.kind === 'team' && x.name === '시험 팀') && (await health())!.boot === b.boot, '일하는 팀이 있으면 기다림 · 무엇을 기다리는지 표시');
    v = (await call('POST', '/api/restart/hold', { on: true })).json;
    assert(v.plan?.hold && v.plan.holdUntil, '새 턴 멈추고 기다리기');
    v = (await call('DELETE', '/api/restart')).json;
    assert(!v.plan, '예약 취소');
    db((d) => d.prepare("UPDATE teams SET state = 'done' WHERE id = 'tm-qa'").run());
    await sleep(12_000);
    assert((await health())!.boot === b.boot && lastId() === id, '취소한 뒤에는 틈이 나도 재시작하지 않음');
    await call('POST', '/api/restart', { mode: 'idle' });
    const o = await ended(id);
    assert(o.phase === 'done' && (await health())!.sha === head(), '틈이 나면 저절로 재시작');
  },
  async 끊김() {
    // 감시자가 도중에 죽어도 launchd 가 다시 띄워 이어서 지켜본다 · 화면 연결(SSE)은 끊겼다가 다시 붙는다
    clearHistory();
    const good = head();
    await kept();
    commit('💥 안 뜨는 코드 + 감시자 죽임', () => { const f = join(REPO, 'server/index.ts'); writeFileSync(f, `if (process.env.HIVELANE_TRIAL !== '1') throw new Error('qa: 안 뜸');\n${readFileSync(f, 'utf8')}`); });
    const sse = await fetch(`${BASE}/api/events`);
    const closed = (async () => { try { const r = sse.body!.getReader(); while (!(await r.read()).done); } catch { /* 끊김 */ } return true; })();
    const id = lastId();
    await call('POST', '/api/restart', { mode: 'now', confirm: true });
    const pid = await until('감시자', 60_000, async () => { const o = opOf() as unknown as { id: string; guardian?: { pid: number }; phase: string }; return o.id !== id && o.phase === 'switching' && o.guardian?.pid; });
    await closed;
    process.kill(pid, 'SIGKILL');
    console.log('   … 감시자를 강제로 끔');
    const o = await ended(id);
    assert(o.phase === 'rolled-back' && (await until('뜸', 30_000, health)).sha === good, '감시자가 되살아나 끝까지 되돌림');
    assert((await fetch(`${BASE}/api/events`)).ok, '화면 연결이 다시 붙음');
    revert(good);
  },
  async 앱() {
    const pkg = join(APP_CODE, 'package.json'), idx = join(APP_CODE, 'dist', 'server', 'index.mjs');
    const setVer = (v: string) => writeFileSync(pkg, readFileSync(pkg, 'utf8').replace(/"version": "[^"]+"/, `"version": "${v}"`));
    const ver = async () => ((await (await fetch(`${BASE}/api/health`)).json()) as { version: string }).version;
    const v0 = await ver();
    await kept();
    // ① 새 버전이 깔리면 쉬는 틈에 저절로(1분마다 확인)
    const id = lastId();
    setVer('99.0.0');
    const o = await ended(id);
    assert(o.phase === 'done' && (await ver()) === '99.0.0', `새 버전이 깔리면 쉬는 틈에 저절로 재시작(${v0} → 99.0.0)`);
    assert((await view()).history[0]?.by.from === 'auto', '「자동」으로 기록');
    // ② 안 뜨는 새 버전 → plist 를 보관한 앱으로 바꿔 되돌림
    await kept();
    const good = readFileSync(idx, 'utf8');
    const lines = good.split('\n');
    writeFileSync(idx, [`if (process.env.HIVELANE_TRIAL !== '1') throw new Error('qa: 새 앱이 안 뜸');`, ...lines].join('\n'));
    const id2 = lastId(), t = Date.now();
    await call('POST', '/api/restart', { mode: 'now', confirm: true });
    const o2 = await ended(id2), h = await until('뜸', 30_000, async () => { const x = await health(); return x?.ready ? x : null; });
    assert(o2.phase === 'rolled-back' && !!h.kept && readFileSync(PLIST, 'utf8').includes('/fallback/'), `보관한 앱으로 되돌아옴 · ${Math.round((Date.now() - t) / 1000)}초 · ${o2.result.error}`);
    // ③ 고친 앱을 다시 깔면 원래 자리의 앱으로
    writeFileSync(idx, good);
    setVer('99.0.1');
    clearHistory();
    const id3 = lastId();
    const r = await call('POST', '/api/restart', { mode: 'now', confirm: true });
    if (r.status !== 200) console.log(`   … ${r.json.error}`);
    const o3 = await ended(id3), h3 = (await health())!;
    assert(o3.phase === 'done' && !h3.kept && (await ver()) === '99.0.1' && !readFileSync(PLIST, 'utf8').includes('/fallback/'), '고친 앱으로는 원래 앱 폴더에서 다시 돈다');
  },
  /** 브라우저로 직접 눌러 볼 상태만 만든다(--keep 과 함께) */
  async 화면() {
    await kept();
    commit('✨ 휴대폰에서 서버를 재시작할 수 있음 — 안 뜨면 직전 판으로 되돌림', () => { appendFileSync(join(REPO, 'server/version.ts'), '\n// ui\n'); addMigration(); });
    commit('🐛 알림이 두 번 오던 것 고침', () => appendFileSync(join(REPO, 'server/version.ts'), '\n// ui2\n'));
    console.log(`   ${BASE}/#restart`);
  },
  async 거절() {
    await on({ HIVELANE_TEST_SERVER: '0' });
    const b = (await health())!;
    for (const [m, p, x] of [['POST', '/api/restart', { mode: 'now', confirm: true }], ['POST', '/api/restart', { mode: 'idle' }], ['POST', '/api/restart/check', {}], ['DELETE', '/api/restart', {}]] as const) {
      const r = await call(m, p, x);
      assert(r.status === 403, `사람 화면이 아닌 프로그램의 ${m} ${p} 거절: ${r.json.error?.slice(0, 60)}`);
    }
    const remote = await fetch(`http://127.0.0.1:${PORT + 2}/api/restart`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hivelane': '1', 'tailscale-user-login': 'someone@example.invalid' }, body: '{"mode":"now","confirm":true}' });
    assert(remote.status === 403, '원격인 척하는 이 맥의 요청도 거절');
    await sleep(1500);
    assert((await health())!.boot === b.boot, '서버 그대로');
    await on();
  },
};

const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
let bad = 0;
try {
  console.log('준비: 복제본·화면 빌드·별도 서비스');
  setup();
  await on();
  for (const n of args.length ? args : Object.keys(S).filter((k) => k !== '화면' && (k === '앱') === !!APP_SRC)) {
    const t = Date.now();
    console.log(`\n■ ${n}`);
    try { await S[n]!(); console.log(`   (${Math.round((Date.now() - t) / 1000)}초)`); } catch (e) { bad++; console.log(`   ✗ ${e instanceof Error ? e.message : e}`); console.log(sh('tail', ['-n', '25', join(HOME, 'restart', 'guardian.log')]).out); console.log(sh('tail', ['-n', '15', join(HOME, 'logs', 'err.log')]).out); }
  }
} finally {
  if (!process.argv.includes('--keep')) { await off(); rmSync(QA, { recursive: true, force: true }); }
}
console.log(bad ? `\n실패 ${bad}` : '\n모두 통과');
process.exit(bad ? 1 : 0);
