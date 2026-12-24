import { initServerI18n } from './i18n.ts';
import { randomBytes } from 'node:crypto';
import { st } from './i18n.ts';
import { diskVersion, VERSION } from './version.ts';
import { SERVER_EN } from './locales/en/index.ts';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { dirname, join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { serve } from '@hono/node-server';
import { ensureDirs, loadConfig } from './config.ts';
import { openDb } from './db/index.ts';
import { initLog, logger } from './log.ts';
import { AppNotifier } from './notify/index.ts';
import { PrWatcher } from './projects/prs.ts';
import { RepoWatcher } from './projects/repos.ts';
import { ScriptRunner } from './scripts.ts';
import { AgentRunner } from './agents/runner.ts';
import { PlanUsage } from './po/usage.ts';
import { AccountManager } from './accounts.ts';
import { GitCleanWatcher } from './projects/cleanwatch.ts';
import { OllamaManager } from './search/ollama.ts';
import { bus } from './bus.ts';
import { parseJson, truncate } from './util.ts';
import { OpHours } from './opHours.ts';
import { bgCount, bgHooks, stopAllBg, sweepBackground } from './agents/background.ts';
import { ghLookup, TeamWaits } from './teams/waits.ts';
import type { PrView } from '../shared/types.ts';
import { SERVER_TEMP, sweepTemp } from './tmpSweep.ts';
import { Engine, realSampler } from './po/engine.ts';
import { PoHub } from './po/hub.ts';
import { HeavySlots } from './po/slots.ts';
import { Search } from './search/index.ts';
import { seedTemplates, Store } from './store.ts';
import { Orchestrator } from './teams/orchestrator.ts';
import { createApp } from './http/app.ts';
import { applyPendingRestore, BackupManager } from './backup/index.ts';
import { installKind, UpdateChecker } from './updates.ts';
import { flushPendingDeploys, headOf } from './xorg.ts';
import { restartClocks } from './progress.ts';
import { claudeDirs, flushRotations } from './purge.ts';
import { McpApprovals, McpRegistry } from './mcp/index.ts';
import { ClaudeAiDirectory } from './mcp/claudeai.ts';
import { mcpKeychain, memorySecrets } from './mcp/secrets.ts';
import { BrowserHub } from './mcp/browser.ts';
import { ImageGen } from './imagegen.ts';
import { Binaries, initBinaries } from './binaries.ts';
import { findTmux, realTmux, TerminalManager } from './terminals.ts';
import { attachTerminalWs } from './http/termws.ts';
import { setStepNames } from './agents/guard.ts';
import { recalcCosts, type RecalcSummary } from './costRecalc.ts';
import { TermRun } from './termRun.ts';
import { initSuperSeal } from './teams/superPerm.ts';
import { leadNotify } from './notify/route.ts';
import { Watcher } from './watch.ts';
import { decideShowCost, setCostShown } from './costShow.ts';

const cfg = loadConfig();
ensureDirs(cfg);
initLog(cfg.logsDir);
const log = logger('main');
// 복구를 골랐으면 DB 를 열기 전에 풀어 둔 백업으로 바꿔 끼운다
try { const r = applyPendingRestore(cfg); if (r) log.warn(`백업으로 복구함: ${r}`); } catch (e) { log.error('백업 복구 실패(지금 DB 그대로 씀)', e); }

// AI 실행 파일: 맥 앱은 설치 파일에 넣지 않고 ~/.hivelane/bin 에 받아 둔다(소스 설치는 node_modules 그대로)
const binaries = new Binaries({ home: cfg.home, onChange: () => bus.emitEvent({ type: 'state', reason: 'binaries' }) });
initBinaries(binaries);
// 시작할 때마다 이 앱이 요구하는 정확한 버전이 있는지 보고, 없을 때만(첫 실행·버전 바뀜) 받는다
if (binaries.needsDownload('claude')) void binaries.ensure('claude').catch(() => undefined);
const store = new Store(openDb(cfg.dbPath));
initServerI18n(() => store.getSettings().lang ?? 'ko', SERVER_EN);
// 비용 과대 기록 바로잡기(한 번만): 세션 누적액을 턴마다 통째로 더하던 것을 증분으로 다시 계산 — 먼저 DB 를 백업한다
if (!store.getKv<string | null>('cost_recalc:v1', null)) {
  try {
    const bak = join(cfg.home, 'backups', `pre-cost-recalc-${new Date().toISOString().replace(/[:.]/g, '-')}.db`);
    mkdirSync(dirname(bak), { recursive: true });
    await store.db.backup(bak);
    const r = recalcCosts(store);
    if (r) noticeCostRecalc(r, bak);
  } catch (e) { log.error('비용 재계산 실패(원래 값 그대로)', e); }
}
function noticeCostRecalc(r: RecalcSummary, bak: string): void {
  const tot = (xs: { old: number; new: number }[]) => xs.reduce((a, x) => [a[0]! + x.old, a[1]! + x.new], [0, 0]);
  const [to, tn] = tot(r.teams);
  const notes = r.agents.filter((x) => x.note).length + r.workRuns.filter((x) => x.note).length;
  log.warn(`비용 재계산: 팀 ${r.teams.length}개 $${to!.toFixed(2)} → $${tn!.toFixed(2)} · 에이전트 ${r.agents.length}개 · 작업 기록 ${r.workRuns.length}개 · 다시 계산 불가 ${notes}건 · 백업 ${bak}`);
  for (const t of [...r.teams].sort((a, b) => b.old - a.old).slice(0, 20)) log.info(`  ${t.id} ${t.name.slice(0, 40)}: $${t.old.toFixed(2)} → $${t.new.toFixed(2)}${t.note ? ` (${t.note})` : ''}`);
  if (r.budgetHits.length) log.warn(`예산 상한에 걸려 있던 팀(재계산 전 기준): ${r.budgetHits.map((b) => `${b.name.slice(0, 30)} $${b.old.toFixed(0)}/${b.budget} → $${b.new.toFixed(2)}`).join(' · ')}`);
  const orgOfAgent = store.db.prepare('SELECT org_id FROM agents WHERE id = ?');
  for (const o of store.listOrgs()) {
    const mine = r.teams.filter((t) => (t.org_id ?? 'o-default') === o.id);
    const po = r.agents.filter((a) => !a.team_id && (orgOfAgent.get(a.id) as { org_id: string | null } | undefined)?.org_id === o.id);
    if (!mine.length && !po.length) continue;
    const [mo, mn] = tot([...mine, ...po]);
    const hits = r.budgetHits.filter((b) => mine.some((t) => t.id === b.id));
    store.addChat({ org_id: o.id, role: 'event', tone: 'warn', body: st('비용 기록을 다시 계산했습니다: 이 조직 ${old} → ${new}. 예전엔 턴마다 세션 누적액을 통째로 더해 비용이 부풀어 있었습니다(이제 새로 쓴 만큼만 더함). 원래 값은 보관돼 있어 되돌릴 수 있습니다.', { old: mo!.toFixed(2), new: mn!.toFixed(2) }) + (hits.length ? `\n${st('예산 상한에 걸려 있던 팀: {list}', { list: hits.map((h) => `${h.name} ($${h.old.toFixed(0)} → $${h.new.toFixed(2)} / $${h.budget})`).join(', ') })}` : '') });
  }
}
seedTemplates(store);
const notifier = new AppNotifier(store, cfg.home);
notifier.start();
store.initSeenBaseline();
const slots = new HeavySlots(store.getSettings().engine.slotsGreen);
const usage: PlanUsage = new PlanUsage({ onChange: (u) => { accounts.watchLogin('default'); bus.emitEvent({ type: 'usage', usage: u }); } });
void usage.refresh();
const usageTimer = setInterval(() => void usage.refresh(), 300_000);
setCostShown(() => store.getSettings().showCost === true);
usageTimer.unref();
const accounts: AccountManager = new AccountManager({ cfg, store, defaultUsage: usage, onChange: () => bus.emitEvent({ type: 'state', reason: 'accounts' }), notify: (title, body, to) => void notifier.send({ title, body, level: 'warn', url: to?.url ?? '/#settings/accounts', tag: to?.tag ?? 'acct-switch' }) });
// 비용 표시 기본값을 처음 한 번 정한다: API 키 계정이 하나라도 있으면 켬, 모두 구독 로그인이면 끔(이후엔 사용자 선택 유지)
{
  let tries = 0;
  const decide = () => {
    if (store.getSettings().showCost != null) return;
    const methods = accounts.list().map((a) => accounts.usage(a.id).last.login?.method ?? null);
    const v = decideShowCost(methods, !!process.env.ANTHROPIC_API_KEY);
    if (v == null && ++tries < 10) { setTimeout(decide, 30_000).unref(); return; }
    store.saveSettings({ showCost: v ?? false });
    log.info(`비용 표시 기본값: ${v ?? false ? '켬(API 키 계정 있음)' : '끔(구독 로그인)'}`);
    bus.emitEvent({ type: 'state', reason: 'settings' });
  };
  setTimeout(decide, 20_000).unref();
}
// 기본 계정 말고 추가한 계정들도 5분마다 사용량을 읽는다
const accountsTimer = setInterval(() => { for (const a of accounts.list()) if (a.id !== 'default') void accounts.usage(a.id).refresh(); }, 300_000);
accountsTimer.unref();
// 시작하자마자 한 번(예전엔 15초 뒤라 그동안 화면이 「사용량 모름」)
for (const a of accounts.list()) if (a.id !== 'default') void accounts.usage(a.id).refresh();
const runner = new AgentRunner({ store, slots, onRateLimit: () => usage.poke() });
const imageGen = new ImageGen({ store, onChange: () => bus.emitEvent({ type: 'state', reason: 'image' }) });
// Codex 는 이미지 생성을 켰는데 쓸 codex 가 없을 때만(첫 실행엔 받지 않음 · 버전이 바뀌면 다시)
if (imageGen.config().enabled && !imageGen.codexPath() && binaries.needsDownload('codex')) void binaries.ensure('codex').catch(() => undefined);
// 저장소에서 직접 도는 서버면 지금 커밋(조직 간 회신의 「반영됨」 판단용)
const selfRoot = join(import.meta.dirname, '..');
const runningSha = installKind() === 'source' ? headOf(selfRoot) : null;
const mcpReg = new McpRegistry(store, process.env.HIVELANE_SECRETS === 'memory' ? memorySecrets() : mcpKeychain, `http://127.0.0.1:${cfg.port}/api/mcp/oauth/callback`);
const browserHub = new BrowserHub(store, cfg.home);
mcpReg.browser = browserHub;
mcpReg.remotePort = cfg.remotePort;
// 창을 언제 닫을지: 쓴 팀·총괄이 일하는 중인지, 사람의 답을 기다리는지 본다
browserHub.holderState = (orgId, h) => {
  if (h === 'po') return po.busyOf(orgId) ? 'busy' : 'none';
  if (orch.isRunning(h)) return 'busy';
  // 「업무팀 작업종료」 확인만 남은 팀은 창이 필요 없다
  const q = parseJson<{ kind?: string } | null>(store.getTeam(h)?.question ?? null, null);
  return q && q.kind !== 'close' ? 'waiting' : 'none';
};
// 사람에게 부탁한 브라우저 일: 질문이 사라졌으면(답함·종료) 창을 숨기고, 끝난 주소에 닿으면 이어서 하게 한다
browserHub.stillAsked = (_org, h) => h.holder === 'po' || parseJson<{ browser?: { id?: string } } | null>(store.getTeam(h.holder)?.question ?? null, null)?.browser?.id === h.id;
browserHub.onDone = (orgId, h) => { if (h.holder === 'po') store.addPoEvent('browser_done', null, { url: h.doneUrl }, orgId); else orch.browserDone(h.holder, h.doneUrl ?? h.url); };
mcpReg.proxy = { base: `http://127.0.0.1:${cfg.port}`, secret: randomBytes(24).toString('hex') };
mcpReg.onExpired = (c) => void notifier.send({ title: st('외부 연결 만료'), body: st('「{label}」 — 설정 › 연결에서 다시 로그인하세요', { label: c.label }), level: 'warn', url: '/#settings/connections', tag: `mcp-expired-${c.id}` });
// claude.ai 계정 연결(조직별 연결마다 켜기 · 기본 모두 끔) — 목록은 계정마다 설정 › 연결에서 「다시 읽기」
mcpReg.cai = new ClaudeAiDirectory({ store, envOf: (id) => { const a = accounts.get(id) ?? (id === 'default' ? accounts.resolve(null) : null); return a && a.provider === 'claude' ? accounts.env(a) : null; } });
const mcp = { reg: mcpReg, approvals: new McpApprovals(mcpReg), browser: browserHub };
const orch = new Orchestrator({ cfg, store, runner, slots, notifier, accounts, imageGen, selfRepo: runningSha ? { root: selfRoot, runningSha } : null, mcp });
const search = new Search(store);
// 조직 운영 시간: 시간 밖 팀을 깨우지 않는 문지기(orch.hours) + 엔진 틱마다 시각에 맞추기
const hours = new OpHours({ store, orch, notifier });
// 팀 사이 선행 조건(다른 팀 기다림) — PR 목록은 아래에서 만드는 감시자가 채운다
let prList: () => PrView[] = () => [];
const waits = new TeamWaits({ store, orch, prs: () => prList(), lookup: ghLookup(store) });
const engine = new Engine({ store, orch, slots, sampler: realSampler(), notifier, hours, waits });
orch.room = () => ({ zone: engine.last.zone, cpu: engine.last.cpu, mem: engine.last.mem });
const gitClean = new GitCleanWatcher({ cfg, store, orch, onChange: () => bus.emitEvent({ type: 'state', reason: 'git-clean' }) });
// 재시작을 기다리던 조직 간 회신에 「반영됨」 보내기
try { flushPendingDeploys(store, runningSha); } catch (e) { log.warn('반영됨 회신 실패', e); }
// 서버가 꺼져 있던 시간은 「일한 시간」이 아니다
try { restartClocks(store); } catch (e) { log.warn('진행률 시계 정리 실패', e); }
const po = new PoHub({ cfg, store, runner, orch, search, notifier, onGitCleaned: () => void gitClean.refresh(), accounts, mcp });
// 완전 삭제 뒤 일하는 중이라 미뤄 둔 AI 세션 비우기(그 턴이 끝나면)
setInterval(() => {
  try {
    flushRotations(store, claudeDirs(cfg), (id) => {
      const a = store.getAgent(id);
      if (!a) return false;
      const org = (store.db.prepare('SELECT org_id FROM agents WHERE id = ?').get(id) as { org_id: string | null } | undefined)?.org_id ?? 'o-default';
      return a.team_id ? orch.isRunning(a.team_id) : po.busyOf(org);
    });
  } catch (e) { log.warn('세션 비우기 실패', e); }
}, 15_000).unref();

// 지난 서버가 뒤에서 돌리던 작업: 남은 프로세스를 정리하고 꺼진 것을 알린다(팀이 이어서 일하기 전에)
for (const x of await sweepBackground(store).catch((e) => { log.warn('뒤에서 돌던 작업 정리 실패', e); return []; })) {
  const what = x.tasks.map((t) => truncate(t.command ?? t.description, 100)).join(' · ');
  if (x.teamId) store.addMessage({ team_id: x.teamId, from_label: 'PO 엔진', kind: 'engine', body: st('서버가 다시 시작돼 뒤에서 돌던 작업이 꺼짐 · {what}', { what }) });
  else store.addChat({ org_id: orgOfAgent(x.agentId), role: 'event', tone: 'warn', body: st('서버가 다시 시작돼 뒤에서 돌던 작업이 꺼짐 · {what}', { what }) });
}
// 오래 도는 작업은 한 번 알리기만 한다(끄지 않음)
bgHooks.long = (s, t) => {
  const body = st('뒤에서 도는 작업이 {n}분 넘게 돌고 있습니다. 필요 없으면 「끄기」를 누르세요 · {what}', { n: Math.round(bgHooks.longMs / 60_000), what: truncate(t.command ?? t.description, 160) });
  if (s.teamId) store.addMessage({ team_id: s.teamId, from_label: 'PO 엔진', kind: 'engine', body });
  else store.addChat({ org_id: orgOfAgent(s.agentId), role: 'event', tone: 'info', body });
};
orch.recover();
{ const n = sweepTemp(SERVER_TEMP).length; if (n) log.info(`강제 종료로 남은 임시 폴더 ${n}개 정리`); }
await initSuperSeal(store, process.env.HIVELANE_SECRETS === 'memory' ? memorySecrets() : mcpKeychain);
engine.start();

const prs = new PrWatcher({ store, notifier });
prList = () => prs.prs;
void prs.refresh();
const prTimer = setInterval(() => void prs.refresh(), 120_000);
prTimer.unref();
const repos = new RepoWatcher({ store });
void repos.refresh(true);
const repoTimer = setInterval(() => void repos.refresh(true), 300_000);
repoTimer.unref();
// 실행 패널: 무거운 명령은 자원 엔진 자리 · 실패는 실행한 사람(사용자)에게 알림 · 명령 조각은 터미널 그룹 폴더에서
const scripts = new ScriptRunner(store, { slots, notify: (title, body, url) => void notifier.send({ title, body, level: 'warn', url, tag: 'script-fail' }), snippets: () => terminals.snippets(), groupCwd: (g) => terminals.groups().find((x) => x.id === g)?.cwd ?? null });
const ollama = new OllamaManager({ store, logsDir: cfg.logsDir, onChange: () => {} });
void ollama.ensure(); // 검색 방식이 Ollama 면 Hivelane 과 함께 켠다
try { const n = store.backfillChatIndex(); if (n) log.info(`총괄 대화 ${n}줄 검색 색인`); } catch (e) { log.warn('총괄 대화 색인 실패', e); }
// 빠진 벡터 채우기: 부팅 1분 뒤, 그다음 10분마다(빠진 것만이라 가볍다)
setTimeout(() => void search.fillMissing(), 60_000).unref();
const fillTimer = setInterval(() => void search.fillMissing(), 600_000);
fillTimer.unref();
setTimeout(() => void gitClean.refresh(), 20_000).unref();
const gitCleanTimer = setInterval(() => void gitClean.refresh(), 600_000);
gitCleanTimer.unref();
// 백업: launchd 서비스로 돌 때만 복구 후 스스로 내려가 다시 뜬다(KeepAlive)
const underLaunchd = (process.env.XPC_SERVICE_NAME ?? '').includes('com.webjihong.hivelane');
const backups = new BackupManager({
  cfg, store, onChange: () => bus.emitEvent({ type: 'state', reason: 'backup' }),
  notify: (title, body, ok) => void notifier.send({ title, body, level: ok ? 'good' : 'warn', url: '/#settings/backup', tag: 'backup' }),
  exit: underLaunchd ? () => void shutdown('restore') : undefined,
});
backups.start();
// 새 버전 확인(GitHub 최신 릴리스, 시작 때·6시간마다) → 화면·메뉴 막대에 안내, 버전마다 알림 한 번
const updates = new UpdateChecker({ store, upgradeLog: join(cfg.logsDir, 'brew-upgrade.log'), onChange: () => bus.emitEvent({ type: 'state', reason: 'update' }), notify: (title, body) => void notifier.send({ title, body, level: 'info', url: '/#home', tag: 'update' }) });
updates.start();
// 터미널(node-pty) — 그룹은 설정에 남고, 터미널은 서버가 켜져 있는 동안만
// tmux 가 있으면 터미널을 Hivelane 전용 tmux 세션에서 돌려 서버가 다시 시작해도 살린다
const tmuxBin = findTmux();
const terminals = new TerminalManager({ store, onChange: () => bus.emitEvent({ type: 'state', reason: 'terminals' }), tmux: tmuxBin ? realTmux(tmuxBin, join(cfg.home, 'tmux'), `hivelane-${cfg.port}`) : null, home: cfg.home });
// 행동 제목에 팀·터미널 이름(「결제팀 팀에 전달」 · 「web-1에서 점검」)
setStepNames({ team: (id) => store.getTeam(id)?.name ?? null, terminal: (id) => terminals.list().find((t) => t.id === id)?.name ?? null });
// 총괄이 허락받고 터미널에서 실행(terminal_run): 허락 카드(총괄 대화 + 승인 목록) · 휴대폰 알림 · 감사 기록
// 엔진 감시: CI·배포·터미널 명령을 총괄 대신 지켜보고 끝나면 사건으로
const watcher = new Watcher({ store });
po.watcher = watcher;
const termRun = new TermRun({ store, host: () => terminals.termHost(), watch: (orgId, label, done) => { const w = watcher.add(orgId, { kind: 'terminal', label }); watcher.attach(w.id, done); return w.id; }, chat: (orgId, m) => void store.addChat({ org_id: orgId, role: 'event', ...m }), notify: (orgId, title, body) => leadNotify(store, notifier, orgId, { title, body, level: 'crit', url: `/?org=${orgId}#po`, tag: `termrun-${orgId}` }) });
po.termRun = termRun;
po.terminals = terminals; // 총괄이 터미널을 보고 점검할 수 있게(읽기·읽기 전용 점검·입력만)
try { terminals.restore(); } catch (e) { log.warn('tmux 터미널 되찾기 실패', e); }
const app = createApp({ cfg, store, orch, engine, po, search, notifier, prs, repos, scripts, usage, gitClean, ollama, hours, accounts, backups, updates, terminals, termRun, imageGen, mcp });
const server = serve({ fetch: app.fetch, hostname: cfg.host, port: cfg.port }, (info) => {
  log.info(`Hivelane 관제실 http://${cfg.host}:${info.port} · 데이터 ${cfg.home}`);
  void browserHub.begin().catch((e) => log.warn('남은 브라우저 정리 실패', e));
});
// tailscale serve 전용 리스너: 여기로 들어온 요청은 항상 원격(주인 계정 확인 + 원격 제한)
const remoteServer = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: cfg.remotePort }, (info) => {
  log.info(`원격(tailscale serve) 리스너 127.0.0.1:${info.port}`);
});
// 터미널 입출력(WebSocket) — 두 리스너 모두(원격은 주인 계정만)
attachTerminalWs([server as unknown as import('node:http').Server, remoteServer as unknown as import('node:http').Server], { store, terminals, port: cfg.port, remotePort: cfg.remotePort, dev: cfg.dev, testServer: cfg.testServer });

// 맥이 잠들면 팀이 멈춘다: 서버가 살아 있는 동안 잠자기 방지(전원 연결 시)
let caffeinate: ChildProcess | null = null;
if (process.platform === 'darwin' && !process.env.HIVELANE_NO_CAFFEINATE) {
  caffeinate = spawn('caffeinate', ['-i', '-s', '-w', String(process.pid)], { stdio: 'ignore' });
  caffeinate.on('error', (e) => log.warn('caffeinate 실행 실패', e));
}

let closing = false;
// 새 버전이 깔리면(brew upgrade·DMG 교체·git pull) 일하는 팀·총괄이 없을 때 스스로 내려가 새 버전으로 다시 뜬다(launchd KeepAlive)
if (underLaunchd) {
  const updTimer = setInterval(() => {
    const next = diskVersion();
    if (next === VERSION || next === '0.0.0') return;
    // tmux 없이 열린 터미널도 「일하는 중」 — 다시 시작하면 셸이 꺼진다(tmux 터미널은 살아남는다)
    const busy = store.listTeams("state IN ('running','reviving')").length > 0 || po.busy || terminals.fragileCount() > 0;
    if (busy) return;
    log.info(`새 버전 ${next} 감지(지금 ${VERSION}) · 일하는 팀이 없어 다시 시작`);
    clearInterval(updTimer);
    // 저장소에서 직접 도는 서버(git pull·릴리스로 버전이 바뀜)는 화면도 새로 빌드해야 새 화면이 나온다
    if (installKind() === 'source') {
      const r = spawnSync('npm', ['run', 'build'], { cwd: join(import.meta.dirname, '..'), stdio: 'ignore', timeout: 300_000, env: { ...process.env, NODE_ENV: '' } });
      log.info(`화면 빌드 ${r.status === 0 ? '완료' : `실패(${r.status ?? r.error?.message})`}`);
    }
    void shutdown('update');
  }, 60_000);
  updTimer.unref();
}

function orgOfAgent(id: string): string { return (store.db.prepare('SELECT org_id FROM agents WHERE id = ?').get(id) as { org_id: string | null } | undefined)?.org_id ?? 'o-default'; }

async function shutdown(sig: string) {
  if (closing) return;
  closing = true;
  // 브라우저 창·서버가 꺼지는 것까지 본 뒤 끝낸다(남겨 두면 다음에 같은 프로필로 열지 못한다)
  const browserOff = browserHub.stopAll().catch(() => {});
  log.info(`${sig} 받음 · 종료`);
  engine.stop();
  updates.stop();
  terminals.stopAll();
  ollama.stop();
  backups.stop();
  caffeinate?.kill();
  server.close();
  remoteServer.close();
  // 뒤에서 도는 작업이 있으면 끄고 끝낸다(남겨 두면 주인 없는 프로세스가 된다)
  const bgOn = bgCount() > 0;
  const least = new Promise((r) => setTimeout(r, bgOn ? 0 : 1500));
  void Promise.all([browserOff, least, bgOn ? stopAllBg() : null]).finally(() => process.exit(0));
  setTimeout(() => process.exit(0), 12_000).unref();
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('unhandledRejection', (e) => log.error('처리되지 않은 Promise 거부', e));
process.on('uncaughtException', (e) => log.error('처리되지 않은 예외', e));
