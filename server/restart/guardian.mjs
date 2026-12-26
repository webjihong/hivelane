/**
 * 재시작을 지켜보는 프로세스 — 서버와 따로 launchd 가 띄운다(server/restart/index.ts 가 등록).
 * 새 서버가 정한 시간 안에 정상 응답하지 않으면 직전 판(~/.hivelane/fallback)으로 되돌린다.
 *
 * 이 파일은 ~/.hivelane/restart/guardian.mjs 로 복사돼 돈다: 새 코드가 망가져도 영향받지 않게 저장소·패키지를 하나도 불러오지 않는다.
 * 상태는 op.json 하나. 도중에 꺼지면 launchd 가 다시 띄우고 적힌 단계부터 이어 간다.
 *
 * 단계: armed → switching(옛 서버가 내려감) → confirmed(새 서버 정상, 이제 일 시작) → done
 *                       └ 실패 → rolling-back → rolled-back | failed
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { join } from 'node:path';

const dir = process.argv[2];
const OP = join(dir, 'op.json');
const END = ['done', 'rolled-back', 'failed', 'aborted'];
const LIMITS = { exit: 25_000, boot: 90_000, steady: 5_000, soak: 45_000, back: 120_000, silent: 30_000, crashes: 3 };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const read = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; } };
const write = (p, text, mode) => { const t = `${p}.tmp-${process.pid}`; writeFileSync(t, text, mode ? { mode } : undefined); renameSync(t, p); };
const log = (m) => { try { appendFileSync(join(dir, 'guardian.log'), `${new Date().toISOString()} ${m}\n`); } catch { /* 기록 못 함 */ } };
const ctl = (...args) => { const r = spawnSync('/bin/launchctl', args, { encoding: 'utf8', timeout: 30_000 }); return { ok: r.status === 0, out: `${r.stdout ?? ''}${r.stderr ?? ''}` }; };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

let op = read(OP);
if (!op || END.includes(op.phase)) process.exit(0);
const L = { ...LIMITS, ...(op.limits ?? {}) };
const service = `${op.domain}/${op.label}`;
const save = (patch) => { op = { ...op, ...patch }; write(OP, JSON.stringify(op, null, 2)); };

function get(port, path) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path, timeout: 4000, agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { if (body.length < 200_000) body += d; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
      res.on('error', () => resolve(null));
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
}
async function health() {
  const r = await get(op.port, '/api/health');
  if (r?.status !== 200) return null;
  try { const h = JSON.parse(r.body); return h.ok ? h : null; } catch { return null; }
}
/** 화면도 나오고 휴대폰이 들어오는 포트도 열려 있나 */
async function serves() {
  const page = await get(op.port, '/');
  if (page?.status !== 200 || !/<div id="root"/.test(page.body)) return false;
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port: op.remotePort, timeout: 3000 });
    const end = (ok) => { s.destroy(); resolve(ok); };
    s.on('connect', () => end(true)); s.on('error', () => end(false)); s.on('timeout', () => end(false));
  });
}

const runs = () => Number(ctl('print', service).out.match(/^\s*runs = (\d+)/m)?.[1] ?? 0);
const loaded = () => ctl('print', service).ok;
const errSize = () => { try { return statSync(op.errLog).size; } catch { return 0; } };
/** 새 서버가 남긴 마지막 오류(사람에게 보일 이유) */
function lastError() {
  try {
    const buf = readFileSync(op.errLog);
    const text = buf.subarray(Math.min(op.errFrom ?? 0, buf.length)).toString('utf8');
    const ls = text.split('\n').map((l) => l.trim());
    const i = ls.findLastIndex((l) => /^([A-Z]\w*)?Error\b|Cannot find|not found/.test(l));
    return i < 0 ? null : ls.slice(i, i + 2).filter((l) => l && !l.startsWith('at ')).join(' ').slice(0, 300);
  } catch { return null; }
}

function setLaunch(text) {
  let cur = null;
  try { cur = readFileSync(op.launch.file, 'utf8'); } catch { /* 없음 */ }
  if (cur === text) return false;
  // 실행 파일에 붙은 아이콘을 지우지 않게 제자리에서 쓴다
  writeFileSync(op.launch.file, text);
  return true;
}
async function bootout() {
  ctl('bootout', service);
  for (let i = 0; i < 40 && loaded(); i++) await sleep(500);
}
async function bootstrap() {
  // 방금 내린 서비스가 다 빠지기 전이면 실패한다 → 기다리며 다시
  for (let i = 0; i < 60; i++) {
    ctl('enable', service);
    const r = ctl('bootstrap', op.domain, op.plist);
    if (r.ok || loaded()) return true;
    if (i === 0 || i === 59) log(`bootstrap 실패: ${r.out.trim()}`);
    await sleep(1000);
  }
  return false;
}

/** want(health) 이 맞는 서버가 steady 동안 이어서 정상일 때까지. 실패하면 이유 */
async function waitUp(ms, want) {
  const from = Date.now();
  const base = op.runsBase ?? runs();
  let boot = null, since = 0, seen = false;
  while (Date.now() - from < ms) {
    const h = await health();
    if (h && want(h) && (await serves())) {
      seen = true;
      if (h.boot !== boot) { boot = h.boot; since = Date.now(); }
      if (Date.now() - since >= L.steady) return { h };
    } else {
      if (h) seen = true;
      boot = null;
      if (!seen && runs() - base >= L.crashes) return { why: 'crash' };
    }
    await sleep(700);
  }
  return { why: seen ? 'unhealthy' : 'timeout' };
}

/** 일을 시작한 뒤에도 잠시 더 본다: 되풀이해 꺼지거나 응답이 없으면 실패 */
async function soak(boot) {
  let from = Date.now(), good = Date.now(), changes = 0, ready = false;
  for (;;) {
    const h = await health();
    if (h) {
      good = Date.now();
      ready ||= !!h.ready;
      if (h.boot !== boot) { boot = h.boot; from = Date.now(); if (++changes >= 2) return 'crash'; }
    }
    if (Date.now() - good > L.silent) return 'silent';
    if (Date.now() - from > L.soak && ready && h) return null;
    if (Date.now() - from > L.soak + L.boot) return 'not-ready';
    await sleep(1000);
  }
}

function finish(phase, result) {
  save({ phase, finishedAt: new Date().toISOString(), result: { ...(op.result ?? {}), ...result } });
  const { launch: _l, limits: _m, ...rest } = op;
  try { appendFileSync(join(dir, 'history.jsonl'), `${JSON.stringify(rest)}\n`); } catch (e) { log(`이력 저장 실패 ${e}`); }
  log(`끝 ${phase} ${JSON.stringify(op.result)}`);
}

async function rollback(why) {
  if (op.phase !== 'rolling-back') {
    const h = await health();
    save({ phase: 'rolling-back', failedBoot: h?.boot ?? null, result: { why, error: lastError(), triedSha: op.to?.sha ?? null } });
    log(`되돌리기 시작 · ${why} · ${op.result.error ?? ''}`);
  }
  const changed = read(join(dir, 'db-changed.json'));
  const restore = changed && changed.op === op.id && existsSync(changed.backup) ? changed : null;
  for (let tryN = 1; tryN <= 2; tryN++) {
    const down = op.launch.reload || (restore && !op.dbRestored) || tryN > 1;
    if (down) {
      await bootout();
      if (restore && !op.dbRestored) {
        const old = op.failedDb ?? join(op.home, `failed-restart-${new Date().toISOString().replace(/[:.]/g, '-')}`);
        save({ failedDb: old });
        mkdirSync(old, { recursive: true });
        for (const s of ['', '-wal', '-shm']) {
          const f = `${op.dbPath}${s}`, t = join(old, `hivelane.db${s}`);
          if (!existsSync(f)) continue;
          if (existsSync(t)) rmSync(f); else renameSync(f, t);
        }
        const tmp = `${op.dbPath}.restoring`;
        rmSync(tmp, { force: true });
        let c = spawnSync('/bin/cp', ['-c', restore.backup, tmp]);
        if (c.status !== 0) c = spawnSync('/bin/cp', [restore.backup, tmp]);
        if (c.status === 0) { renameSync(tmp, op.dbPath); save({ dbRestored: true, result: { ...op.result, dbFrom: restore.at } }); log(`DB 복원 ← ${restore.backup} · 새 DB 는 ${old}`); }
        else {
          // 백업을 못 옮기면 쓰던 DB 를 도로 놓는다(없는 것보다 낫다)
          for (const s of ['', '-wal', '-shm']) { const t = join(old, `hivelane.db${s}`); if (existsSync(t)) renameSync(t, `${op.dbPath}${s}`); }
          save({ dbRestored: true, result: { ...op.result, dbFailed: true } });
          log('DB 복원 실패 — 지금 DB 그대로');
        }
      }
      setLaunch(op.launch.back);
      save({ runsBase: 0 });
      await bootstrap();
    } else {
      setLaunch(op.launch.back);
      save({ runsBase: runs() });
      ctl('kickstart', '-k', service);
    }
    const r = await waitUp(L.back, (h) => h.kept === op.kept && h.boot !== op.failedBoot);
    if (r.h) return finish('rolled-back', { sha: r.h.sha, version: r.h.version });
    log(`되돌린 서버도 응답 없음(${tryN}번째) · ${r.why}`);
  }
  finish('failed', { error: op.result.error ?? lastError() });
  const t = op.texts ?? {};
  spawnSync('/usr/bin/osascript', ['-e', 'on run a', '-e', 'display notification (item 2 of a) with title (item 1 of a)', '-e', 'end run', t.failTitle ?? 'Hivelane', t.failBody ?? 'restart failed'], { timeout: 10_000 });
}

async function main() {
  log(`시작 pid ${process.pid} · 단계 ${op.phase} · ${op.from?.sha ?? op.from?.version} → ${op.to?.sha ?? op.to?.version}`);
  if (op.phase === 'rolling-back') return rollback(op.result?.why ?? 'resume');
  if (op.phase === 'armed') {
    // 서버가 이미 포기했으면(시간 초과로 aborted) 여기까지 오지 않는다
    save({ guardian: { pid: process.pid, at: new Date().toISOString() }, runsBase: op.launch.reload ? 0 : runs(), errFrom: errSize() });
    const swapped = setLaunch(op.launch.target);
    save({ phase: 'switching', switchedAt: new Date().toISOString() });
    if (op.launch.reload && swapped) { await bootout(); await bootstrap(); }
    else {
      const t = Date.now();
      while (alive(op.from.pid) && Date.now() - t < L.exit) await sleep(300);
      if (alive(op.from.pid)) { log('옛 서버가 스스로 꺼지지 않아 다시 시작시킴'); ctl('kickstart', '-k', service); }
      if (!loaded()) await bootstrap();
    }
  }
  let boot = op.newBoot ?? null;
  if (op.phase === 'switching') {
    const left = Math.max(15_000, L.boot - (Date.now() - Date.parse(op.switchedAt)));
    const r = await waitUp(Math.min(L.boot, left), (h) => h.boot && h.boot !== op.from.boot);
    if (!r.h) return rollback(r.why);
    boot = r.h.boot;
    save({ phase: 'confirmed', confirmedAt: new Date().toISOString(), newBoot: boot, result: { sha: r.h.sha, version: r.h.version, upMs: Date.now() - Date.parse(op.switchedAt) } });
    log(`새 서버 정상 · ${r.h.sha ?? r.h.version}`);
  }
  const bad = await soak(boot);
  if (bad) return rollback(bad);
  finish('done', {});
}

main().then(() => process.exit(0), (e) => { log(`예외 ${e?.stack ?? e}`); process.exit(1); });
