/**
 * 「창 숨기기」 — 크롬을 화면 없는 방식(--headless)으로 띄우지 않고, 보통 창으로 띄운 뒤 맥의 「앱 가리기」로 숨긴다.
 * 그래서 사람이 할 일이 생기면 크롬을 다시 켜지 않고 그 창을 그대로 띄운다(세션 쿠키·탭·입력하던 내용이 남는다).
 * - 중계기(relay): Playwright 와 크롬 사이의 파이프에서 창을 앞으로 부르는 명령만 거른다(새 탭은 뒤에서, bringToFront 는 하지 않음).
 *   이게 없으면 새 탭·탭 고르기마다 크롬이 사용자의 키 입력을 가져간다.
 * - 지킴이(guard): 숨긴 동안 크롬이 스스로 나타나면(사이트가 연 팝업) 바로 다시 가린다. 조직 폴더의 shown 파일이 있으면 보이는 상태다.
 * 접근성·자동화 권한은 필요 없다(NSRunningApplication 의 hide/unhide).
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
/** 이 맥에서 창을 켜 둔 채 숨길 수 있는가(아니면 예전처럼 --headless) */
export const canHide = (): boolean => process.platform === 'darwin' && existsSync(CHROME);
export const FLAG = 'shown';

const GUARD = `ObjC.import('AppKit');
function run(argv) {
  const pid = Number(argv[0]), flag = argv[1], fm = $.NSFileManager.defaultManager;
  const say = (s) => $.NSFileHandle.fileHandleWithStandardOutput.writeData($(s + '\\n').dataUsingEncoding(4));
  const spin = (s) => $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(s));
  const shown = () => fm.fileExistsAtPath(flag);
  let app = null;
  for (let i = 0; i < 200; i++) {
    app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
    if (app && !app.isNil() && app.finishedLaunching) break;
    app = null; spin(0.05);
  }
  if (!app) return;
  ObjC.registerSubclass({ name: 'HLGuard', methods: { 'on:': { types: ['void', ['id']], implementation: (n) => {
    const who = n.userInfo.objectForKey('NSWorkspaceApplicationKey');
    if (who.processIdentifier !== pid || shown()) return;
    app.hide;
    if (ObjC.unwrap(n.name) === 'NSWorkspaceDidActivateApplicationNotification') say('activated');
  } } } });
  const o = $.HLGuard.alloc.init, nc = $.NSWorkspace.sharedWorkspace.notificationCenter;
  for (const k of ['NSWorkspaceDidUnhideApplicationNotification', 'NSWorkspaceDidActivateApplicationNotification']) nc.addObserverSelectorNameObject(o, 'on:', k, $());
  let was = shown();
  if (!was) app.hide;
  say('ready');
  while (!app.terminated) {
    const s = shown();
    if (s && !was) app.unhide;
    if (!s && !app.hidden) app.hide;
    was = s;
    spin(0.2);
  }
}
`;

const RELAY = `import { execFile, spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { dirname, join } from 'node:path';
const CHROME = process.env.HIVELANE_CHROME || ${JSON.stringify(CHROME)};
const args = process.argv.slice(2);
const profile = (args.find((a) => a.startsWith('--user-data-dir=')) || '').slice('--user-data-dir='.length);
const home = dirname(dirname(profile));
const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE; delete env.HIVELANE_CHROME;
// 첫 창은 아래에서 뒤쪽으로 연다(크롬이 켜지며 앞으로 나오지 않게)
const chrome = spawn(CHROME, [...args.filter((a) => a !== 'about:blank'), '--no-startup-window'], { stdio: ['ignore', 'inherit', 'inherit', 'pipe', 'pipe'], env });
const fromPw = createReadStream(null, { fd: 3 }), toPw = createWriteStream(null, { fd: 4 });
const toChrome = (s) => chrome.stdio[3].write(s + '\\0');
const split = (f) => { let parts = []; return (d) => { let i, from = 0; while ((i = d.indexOf(0, from)) >= 0) { parts.push(d.subarray(from, i)); const s = Buffer.concat(parts).toString(); parts = []; from = i + 1; f(s); } if (from < d.length) parts.push(d.subarray(from)); }; };
let born = 0;
const guard = spawn('/usr/bin/osascript', ['-l', 'JavaScript', join(import.meta.dirname, 'guard.js'), String(chrome.pid), join(dirname(profile), '${FLAG}')], { stdio: ['ignore', 'pipe', 'ignore'] });
let ready; const hidden = new Promise((r) => { ready = r; setTimeout(r, 5000); });
guard.on('error', () => ready()); guard.on('exit', () => ready());
guard.stdout.on('data', (d) => {
  const s = String(d);
  if (s.includes('ready')) ready();
  // 새 탭·팝업 때문이 아니면 사용자가 Dock 에서 크롬을 누른 것 → 사용자의 크롬이 꺼져 있으면 그것을 연다
  if (s.includes('activated')) setTimeout(() => { if (Date.now() - born > 1500) openMine(); }, 400);
});
const openMine = () => execFile('/bin/ps', ['-axww', '-o', 'command='], { maxBuffer: 33554432 }, (_e, out) => {
  const mine = String(out || '').split('\\n').some((l) => l.startsWith(CHROME) && !l.includes('--user-data-dir=' + home));
  if (!mine) execFile('/usr/bin/open', ['-n', '-a', CHROME.replace(/\\/Contents\\/MacOS\\/.*$/, '')], () => {});
});
let first = true;
const send = (s) => {
  if (first) { first = false; born = Date.now(); toChrome(JSON.stringify({ id: -7, method: 'Target.createTarget', params: { url: 'about:blank', background: true } })); }
  if (!/"(Page\\.bringToFront|Target\\.(createTarget|activateTarget))"/.test(s)) return toChrome(s);
  const m = JSON.parse(s);
  // hl = Hivelane 이 사람에게 보이려고 부른 것
  const ours = m.params && m.params.hl;
  if (ours) delete m.params.hl;
  if (m.method === 'Page.bringToFront' || (m.method === 'Target.activateTarget' && !ours)) return toPw.write(JSON.stringify({ id: m.id, ...(m.sessionId ? { sessionId: m.sessionId } : {}), result: {} }) + '\\0');
  born = Date.now();
  if (m.method === 'Target.createTarget') m.params.background = true;
  toChrome(JSON.stringify(m));
};
let chain = hidden;
fromPw.on('data', split((s) => { chain ? chain = chain.then(() => send(s)) : send(s); }));
hidden.then(() => setTimeout(() => { const c = chain; c.then(() => { if (chain === c) chain = null; }); }, 0));
chrome.stdio[4].on('data', split((s) => {
  if (s.startsWith('{"id":-7')) return;
  if (s.includes('"Target.attachedToTarget"')) born = Date.now();
  toPw.write(s + '\\0');
}));
const quiet = () => {};
for (const x of [fromPw, toPw, chrome.stdio[3], chrome.stdio[4]]) x.on('error', quiet);
fromPw.on('end', () => chrome.stdio[3].end());
chrome.on('error', () => process.exit(1));
chrome.on('exit', (code) => { guard.kill(); process.exit(code ?? 0); });
for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(s, () => chrome.kill('SIGTERM'));
`;

/** 중계기 파일을 써 두고, Playwright 가 크롬 대신 띄울 실행 파일의 경로를 준다 */
export function relayPath(home: string): string { return join(home, 'browser', 'bin', 'chrome-hidden'); }
export function writeRelay(home: string): void {
  const dir = join(home, 'browser', 'bin');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, 'guard.js'), GUARD, { mode: 0o600 });
  writeFileSync(join(dir, 'relay.mjs'), RELAY, { mode: 0o600 });
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  writeFileSync(relayPath(home), `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec ${q(process.execPath)} ${q(join(dir, 'relay.mjs'))} "$@"\n`, { mode: 0o700 });
}

/* ---------- 창 조작(유지 연결의 browser_run_code_unsafe 로) ---------- */
export type WinOp = 'info' | 'select' | 'raise' | 'front';
export interface WinInfo { target: string; url: string; pages: number; /** 비밀번호·인증번호 칸이 보이는가 */ secret: boolean }
/**
 * 탭 하나를 찾아(target 이 null 이면 지금 탭) op 를 한다. 없으면 null.
 * info 보기만 · select 창 안에서 그 탭을 고름 · raise 키 입력은 두고 창만 맨 앞으로(최소화했다가 되돌리면 맥이 창만 올린다) · front 그 탭을 고르고 크롬을 앞으로
 */
export const winCode = (target: string | null, op: WinOp): string => `async (page) => {
  /*hl-win ${JSON.stringify({ target, op })}*/
  const want = ${JSON.stringify(target)}, op = ${JSON.stringify(op)}, ctx = page.context(), all = ctx.pages();
  for (const p of want ? all : [page]) {
    const s = await ctx.newCDPSession(p).catch(() => null);
    if (!s) continue;
    try {
      const { targetInfo: t } = await s.send('Target.getTargetInfo');
      if (want && t.targetId !== want) continue;
      if (op === 'select' || op === 'front') await s.send('Target.activateTarget', { targetId: t.targetId, hl: 1 });
      if (op === 'raise') {
        const { windowId, bounds } = await s.send('Browser.getWindowForTarget');
        if (bounds.windowState !== 'fullscreen') {
          if (bounds.windowState !== 'minimized') { await s.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } }); await new Promise((r) => setTimeout(r, 700)); }
          await s.send('Browser.setWindowBounds', { windowId, bounds: { windowState: bounds.windowState === 'maximized' ? 'maximized' : 'normal' } });
        }
      }
      let secret = false;
      if (op === 'info' && want) for (const f of p.frames()) secret = secret || await Promise.race([f.evaluate(() => [...document.querySelectorAll('input')].some((e) => (e.type === 'password' || /one-time-code/.test(e.autocomplete)) && e.getClientRects().length > 0)), new Promise((r) => setTimeout(() => r(true), 1500))]).catch(() => false);
      return { target: t.targetId, url: p.url(), pages: all.length, secret };
    } finally { await s.detach().catch(() => {}); }
  }
  return null;
}`;
