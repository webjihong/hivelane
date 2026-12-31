import { titleOf, todosOf } from '../todos.ts';
import { HHMM } from '../../shared/opHours.ts';
import type { OpHours } from '../opHours.ts';
import { setSplitCfg, splitCfg } from '../split.ts';
import { SPLIT_WAYS_MAX, SPLIT_WAYS_MIN } from '../../shared/split.ts';
import { API_VERSION } from '../../shared/apiVersion.ts';
import { localClaudeBin } from '../mcp/claudeai.ts';
import { bins } from '../binaries.ts';
import { revertCostRecalc } from '../costRecalc.ts';
import { VERSION } from '../version.ts';
import { expandFrom, purgeMessages } from '../purge.ts';
import { logSuper, setSuper, superPlan, superView } from '../teams/superPerm.ts';
import { HUMAN_READS, isWrite, needsHuman, worthLogging } from './guard.ts';
import { BUSY, notHuman, notHumanText, notSession, whyText } from './human.ts';
import { onceOf } from './once.ts';
import { markHttp } from '../stall.ts';
import { permitLogs } from '../teams/permits.ts';
import { argKey } from '../mcp/browserLook.ts';
import { isDevSite, siteFromInput } from '../../shared/site.ts';
import { choiceText, type McpApprovals, type McpRegistry } from '../mcp/index.ts';
import { probe } from '../mcp/probe.ts';
import { ghAccounts } from '../mcp/gh.ts';
import type { BrowserHub } from '../mcp/browser.ts';
import { existsSync, readFileSync } from 'node:fs';
import { readUpload, saveUpload } from '../uploads.ts';
import type { PrWatcher } from '../projects/prs.ts';
import type { RepoWatcher } from '../projects/repos.ts';
import type { ScriptRunner } from '../scripts.ts';
import type { PlanUsage } from '../po/usage.ts';
import type { AccountManager, LoginBy } from '../accounts.ts';
import type { BackupManager } from '../backup/index.ts';
import type { UpdateChecker } from '../updates.ts';
import { BOOT, type RestartManager } from '../restart/index.ts';
import { restartGate } from '../restart/gate.ts';
import type { RestartBy } from '../../shared/restart.ts';
import type { ImageGen } from '../imagegen.ts';
import { TermError, type TerminalManager } from '../terminals.ts';
import { readSshConfig } from '../ssh.ts';
import { addToAgent, expandKeyPath, fixKeyPerm, importKey, listKeys } from '../sshKeys.ts';
import type { GitCleanWatcher } from '../projects/cleanwatch.ts';
import { readExcluded, readPatch } from '../projects/archive.ts';
import { parseJson, run } from '../util.ts';
import { tailscaleState } from '../remote.ts';
import { compactDb, storageReport } from '../storage.ts';
import { createGithubRepo, githubAccounts, linkRemoteUrl } from '../projects/link.ts';
import type { OllamaManager } from '../search/ollama.ts';
import { join } from 'node:path';
import type { HttpBindings } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono, type Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import { bus, type BusEvent } from '../bus.ts';
import type { AppConfig } from '../config.ts';
import { logger } from '../log.ts';
import { serverLang, st } from '../i18n.ts';
import type { Notifier } from '../notify/index.ts';
import type { Engine } from '../po/engine.ts';
import type { PoHub } from '../po/hub.ts';
import { applyMigration, backupDb, busyCount, mergeAll, migrationDraft, OrgError, saveHandoff, type MigratePlan } from '../orgs.ts';
import { diffText, initRepo, inspectRepo } from '../projects/git.ts';
import type { Search } from '../search/index.ts';
import { DEFAULT_BLOCKED, DEFAULT_HEAVY, DEFAULT_ORG, type Store } from '../store.ts';
import { ConflictError, normalizeRoles, type Orchestrator } from '../teams/orchestrator.ts';
import { checkTeam, deleteRole, getRole, listRoles, upsertRole } from '../teams/roles.ts';
import { compositionLabel, MEMBER_LIMIT_MAX, picksOf, WORK_TYPES, type WorkType } from '../../shared/roles.ts';
import type { ClaudeAiState, Priority, StateSnapshot, TemplateRole } from '../../shared/types.ts';

const log = logger('http');

export interface AppDeps { cfg: AppConfig; restart?: RestartManager; /** 재시작 전 점검의 시험 기동 */ trial?: boolean; store: Store; orch: Orchestrator; engine: Engine; po: PoHub; search: Search; notifier: Notifier; prs?: PrWatcher; repos?: RepoWatcher; scripts?: ScriptRunner; usage?: PlanUsage; gitClean?: GitCleanWatcher; ollama?: OllamaManager; hours?: OpHours; accounts?: AccountManager; backups?: BackupManager; updates?: UpdateChecker; terminals?: TerminalManager; termRun?: import('../termRun.ts').TermRun; imageGen?: ImageGen; mcp?: { reg: McpRegistry; approvals: McpApprovals; browser?: BrowserHub }; /** 사람 화면에서 온 요청인가(시험에서 바꿔 끼움) */ human?: typeof notHuman; /** 이 서버가 띄운 세션의 연결인가(시험에서 바꿔 끼움) */ session?: typeof notSession }
type Env = { Bindings: HttpBindings; Variables: { access: 'local' | 'remote'; login: string | null } };

/** 지시·답·총괄 대화 한 번에 보낼 수 있는 글자 수(긴 로그·명세 붙여넣기도 되게) · 상시 지시서 */
export const MSG_MAX = 100_000;
const BRIEF_MAX = 20_000;
const roleZ = z.object({ key: z.string().min(1).max(20).regex(/^[a-z0-9_-]+$/), name: z.string().min(1).max(20), model: z.enum(['opus', 'sonnet', 'haiku']), mode: z.enum(['session', 'subagent']), tools: z.enum(['pm', 'write', 'verify', 'read']), prompt: z.string().max(4000).optional(), account: z.string().max(40).nullable().optional(), connections: z.record(z.string().max(40), z.enum(['none', 'read', 'write'])).optional(), role: z.string().max(40).optional(), cap: z.enum(['pm', 'write', 'verify', 'read']).optional(), note: z.string().max(2000).optional() });
const priorityZ = z.enum(['urgent', 'normal', 'low']);

class HttpError extends Error { constructor(public status: 400 | 403 | 404 | 409, msg: string) { super(msg); } }

const pushLog = logger('push');

/** 스냅샷엔 일하는 팀 전부 + 끝난 팀은 최근 것(7일 안 또는 최근 20개)만. 나머지는 /api/finished-teams 로 */
export function snapshotTeams<T extends { lifetime: string; state: string; finished_at: string | null; updated_at: string; org_id?: string | null }>(all: T[], now = Date.now()): T[] {
  const fin = (t: T) => t.lifetime === 'task' && (t.state === 'done' || t.state === 'failed');
  const at = (t: T) => Date.parse(t.finished_at ?? t.updated_at) || 0;
  // 조직마다 최근 20개(또는 7일 안) — 다른 조직의 끝난 팀이 많아도 이 조직 것이 밀려나지 않게
  const seen = new Map<string, number>();
  const recent = new Set(all.filter(fin).sort((a, b) => at(b) - at(a)).filter((t) => { const o = t.org_id ?? ''; const i = seen.get(o) ?? 0; seen.set(o, i + 1); return i < 20 || now - at(t) < 7 * 86_400_000; }));
  return all.filter((t) => !fin(t) || recent.has(t));
}

const httpLog = logger('http');

/** 로그인 기록에 남길 기기 종류(User-Agent 전체는 남기지 않는다) */
export function deviceOf(ua: string | undefined): string | null {
  // 안드로이드 UA 에는 Linux 도 들어 있어 순서대로 본다
  return ['iPhone', 'iPad', 'Android', 'Macintosh', 'Windows', 'Linux'].find((k) => ua?.includes(k))?.replace('Macintosh', 'Mac') ?? null;
}

/** 지금 서버가 내보내는 화면 빌드(index.html 이 부르는 /assets 스크립트 이름). 화면이 자기 것과 다르면 새로 불러온다. */
export function webBuild(dir: string): string | null {
  try { return readFileSync(join(dir, 'index.html'), 'utf8').match(/\/assets\/[\w.-]+\.js/)?.[0] ?? null; } catch { return null; }
}

/** index.html 의 <html lang> 을 설정 언어로 바꾸고 data-default-lang 으로 화면에 알린다 */
export function withLang(html: string, lang: 'ko' | 'en'): string {
  return html.replace(/<html\b[^>]*>/i, `<html lang="${lang}" data-default-lang="${lang}">`);
}

export function createApp(d: AppDeps): Hono<Env> {
  const { store, orch, engine, po, search, cfg, notifier } = d;
  const app = new Hono<Env>();

  /* ---------- 접속 확인 ----------
   * - 어느 리스너로 들어왔는지로 로컬/원격을 정한다. tailscale serve 는 remotePort 로만 넘긴다.
   *   (serve 는 127.0.0.1 에서 프록시하고, 태그 기기 요청엔 신원 헤더가 없으므로 주소·헤더만으로는 로컬과 구분 못 한다)
   * - Host 허용 목록: DNS 리바인딩 차단.
   * - 변경 요청(POST/PUT/PATCH/DELETE): JSON + X-Hivelane 헤더 필수, Origin 이 있으면 허용 목록. → 다른 사이트의 CSRF 차단.
   * - 그다음 공통 관문: 상태를 바꾸는 요청은 사람 화면에서 온 것만(기본 거절 · 예외는 guard.ts).
   */
  const LOCAL_HOSTS = new Set([`127.0.0.1:${cfg.port}`, `localhost:${cfg.port}`, '127.0.0.1:4311', 'localhost:4311']);
  const hostOk = (host: string, remote: boolean) => (remote ? /^[a-z0-9-]+(\.[a-z0-9-]+)*\.ts\.net(:\d+)?$/i.test(host) : LOCAL_HOSTS.has(host.toLowerCase()));
  const human = (c: Context<Env>): Promise<string | null> => cfg.testServer ? Promise.resolve(null) : (d.human ?? notHuman)(c.env?.incoming, c.env?.incoming?.socket?.localPort === cfg.remotePort, cfg.dev);
  const humanOnly = async (c: Context<Env>, next: () => Promise<void>): Promise<Response | void> => {
    const why = await human(c);
    // 맥이 바빠 확인을 못 끝낸 것은 「사람이 아님」과 다르다: 처리하지 않는 것은 같지만 화면이 다시 보낼 수 있게 알린다
    if (why === BUSY) return c.json({ error: st('맥이 바빠 어디서 온 요청인지 확인하지 못했습니다. 잠시 뒤 다시 하세요.'), code: 'check_busy' }, 503);
    if (why) return c.json({ error: notHumanText(why), code: 'not_human' }, 403);
    await next();
  };
  app.use('*', async (c, next) => { markHttp(c.req.method, c.req.path); await next(); });
  app.use('/api/*', async (c, next) => {
    const r = await gate(c, next);
    const res = r instanceof Response ? r : c.res;
    if (res.status === 403) {
      // 원격 기기에서 왜 막혔는지 맥에서 볼 수 있게 남긴다
      let why = '';
      try { why = ((await res.clone().json()) as { error?: string }).error ?? ''; } catch { /* 본문 없음 */ }
      httpLog.warn(`403 ${c.req.method} ${c.req.path} · ${why} · ${(c.req.header('user-agent') ?? '').slice(0, 80)}`);
    }
    // 나중에 누가 바꿨는지 가려낼 수 있게 허용한 변경도 한 줄(내용은 남기지 않는다)
    else if (worthLogging(c.req.method, c.req.path)) httpLog.info(`변경 ${c.req.method} ${c.req.path} · ${res.status} · ${c.get('access') === 'remote' ? '원격' : '맥'} ${deviceOf(c.req.header('user-agent')) ?? '-'}`);
    return r instanceof Response ? r : undefined;
  });
  // 막 다시 뜬 서버가 정상 확인을 받기 전: 되돌리면 사라질 변경을 받지 않는다
  app.use('*', async (c, next) => {
    if ((restartGate.booting || d.trial) && isWrite(c.req.method)) return c.json({ error: st('서버가 막 다시 시작해 확인하는 중입니다. 잠시 뒤 다시 하세요.'), code: 'booting' }, 503);
    await next();
  });
  app.use('*', async (c, next) => (needsHuman(c.req.method, c.req.path) ? humanOnly(c, next) : next()));
  for (const p of HUMAN_READS) app.use(p, humanOnly);
  const gate = async (c: Context<Env>, next: () => Promise<void>): Promise<Response | void> => {
    const localPort = c.env?.incoming?.socket?.localPort;
    const remote = localPort === cfg.remotePort;
    const host = c.req.header('host') ?? '';
    if (c.env?.incoming && !hostOk(host, remote)) return c.json({ error: st('허용되지 않은 Host: {host}', { host }) }, 403);
    const method = c.req.method;
    if (method !== 'GET' && method !== 'HEAD') {
      if (!(c.req.header('content-type') ?? '').toLowerCase().startsWith('application/json') || c.req.header('x-hivelane') !== '1') {
        return c.json({ error: st('변경 요청은 Hivelane 화면에서만 보낼 수 있습니다') }, 403);
      }
      const origin = c.req.header('origin');
      if (origin) {
        let oh = '';
        try { oh = new URL(origin).host; } catch { /* 잘못된 Origin */ }
        if (!oh || oh.toLowerCase() !== host.toLowerCase()) return c.json({ error: st('허용되지 않은 출처: {origin}', { origin }) }, 403);
      }
    }
    const login = c.req.header('tailscale-user-login') ?? null;
    if (remote) {
      if (!login) return c.json({ error: st('원격 접속은 Tailscale 사용자 기기에서만 할 수 있습니다') }, 403);
      const owner = store.getSettings().ownerLogin;
      // 신원 헤더는 이 맥의 프로그램이 꾸밀 수 있어, 정말 다른 기기에서 온 것일 때만 기억한다(주인 등록 안내·알림 주소에 쓴다)
      const last = store.getKv<{ login: string; at: string } | null>('last_remote_login', null);
      const url = /\.ts\.net$/i.test(host) ? `https://${host}` : null;
      const newUrl = !!url && store.getKv<string | null>('public_url', null) !== url;
      if ((newUrl || last?.login !== login || Date.now() - Date.parse(last.at) > 60_000) && !(await human(c))) {
        store.setKv('last_remote_login', { login, at: new Date().toISOString() });
        if (newUrl) store.setKv('public_url', url);
      }
      if (!owner) return c.json({ error: st('원격 접속 주인이 아직 등록되지 않았습니다. 맥에서 설정 › 원격 접속에서 {login} 을(를) 주인으로 등록하세요.', { login }) }, 403);
      if (owner.toLowerCase() !== login.toLowerCase()) return c.json({ error: st('허용되지 않은 계정입니다: {login}', { login }) }, 403);
      c.set('access', 'remote');
    } else c.set('access', 'local');
    c.set('login', login);
    await next();
  };
  /** 화면이 고른 조직(헤더 x-hivelane-org 또는 ?org=). 없거나 모르는 조직이면 기본 조직 */
  const orgOf = (c: Context<Env>): string => { const o = c.req.query('org') ?? c.req.header('x-hivelane-org'); return o && store.getOrg(o) ? o : DEFAULT_ORG; };
  const localOnly = (c: Context<Env>) => { if (c.get('access') !== 'local') throw new HttpError(403, st('이 작업은 맥에서만 할 수 있습니다(원격은 보기만)')); };

  app.onError((e, c) => {
    if (e instanceof HttpError) return c.json({ error: e.message }, e.status);
    if (e instanceof ConflictError) return c.json({ error: e.message }, 409);
    if (e instanceof TermError) return c.json({ error: st(e.key, e.vars) }, e.status);
    if (e instanceof z.ZodError) return c.json({ error: st('입력값이 올바르지 않습니다'), detail: e.issues.map((i) => `${i.path.join('.')}: ${i.message}`) }, 400);
    log.error(`${c.req.method} ${c.req.path}`, e);
    return c.json({ error: e instanceof Error ? e.message : st('서버 오류') }, 500);
  });
  const body = async <T extends z.ZodTypeAny>(c: Context<Env>, schema: T): Promise<z.infer<T>> => schema.parse(await c.req.json().catch(() => ({})));
  const team = (id: string) => { const t = store.getTeam(id); if (!t) throw new HttpError(404, st('팀이 없습니다')); return t; };

  /* ---------- 상태·스트림 ---------- */
  app.get('/api/state', async (c) => {
    // 슬랙 웹훅 주소는 그 자체가 비밀값: 사람 화면에만 준다
    const pub = store.getSettings();
    const settings = pub.slackWebhook && (await human(c)) ? { ...pub, slackWebhook: null } : pub;
    const snap: StateSnapshot = {
      todosByOrg: Object.fromEntries(store.listOrgs().map((o) => [o.id, todosOf(store).counts(o.id)])),
      api: API_VERSION, version: VERSION, restart: d.restart?.brief(), update: d.updates?.view(), terminals: d.terminals?.view(), access: c.get('access'), settings, resource: engine.last, usage: d.usage?.last ?? { available: false, plan: null, windows: [], takenAt: null, error: null }, gitClean: d.gitClean?.summary ?? { remove: 0, ask: 0, takenAt: null, running: false }, projects: store.listProjects(), templates: store.listTemplates(), roleCatalog: listRoles(store),
      teams: snapshotTeams(store.listTeams()).map((t) => ({ ...store.teamView(t), resume_grace_until: orch.graceUntil(t.id), hours: d.hours?.teamView(t.id) ?? null })), finishedCount: store.finishedCount(), finishedByOrg: Object.fromEntries(store.listOrgs().map((o) => [o.id, store.finishedCount(o.id)])), gitCleanByOrg: d.gitClean ? Object.fromEntries(store.listOrgs().map((o) => [o.id, d.gitClean!.summaryFor(new Set(store.listProjects(o.id).map((p) => p.id)))])) : undefined, proposals: store.listProposals(), poBusy: po.busy, knowledge: store.knowledgeCounts(), poUnread: store.poUnread(), orgs: store.listOrgs(), poByOrg: Object.fromEntries(store.listOrgs().map((o) => [o.id, { unread: store.poUnread(o.id), busy: po.busyOf(o.id), activity: po.activityOf(o.id), queue: po.queueOf(o.id), watches: po.watchesOf(o.id), background: po.backgroundOf(o.id) }])), orgUsage: (() => { const u: Record<string, { cpu: number; rss: number }> = {}; for (const [tid, v] of Object.entries(engine.teamUsage)) { const o = store.orgOfTeam(tid); u[o] = { cpu: (u[o]?.cpu ?? 0) + v.cpu, rss: (u[o]?.rss ?? 0) + v.rss }; } return u; })(), prs: d.prs?.prs ?? [], repos: d.repos?.repos ?? [], scripts: d.scripts?.list() ?? [], prErrors: d.prs?.problems ?? {}, mcpApprovals: [...(d.mcp?.approvals.list() ?? []), ...(d.termRun?.list() ?? [])], hoursByOrg: d.hours ? Object.fromEntries(store.listOrgs().map((o) => [o.id, d.hours!.view(o.id)])) : undefined, splitByOrg: Object.fromEntries(store.listOrgs().map((o) => [o.id, splitCfg(store, o.id)])), superByOrg: Object.fromEntries(store.listOrgs().map((o) => [o.id, superView(store, o.id)])), acctUsage: d.accounts?.usageSnap(store.listOrgs(), snapshotTeams(store.listTeams()).map((t) => ({ id: t.id, account: orch.rolesOf(t.id).find((r) => r.key === 'pm')?.account }))), vapidPublicKey: notifier.vapidPublicKey(), binaries: bins()?.status(),
    };
    return c.json(snap);
  });
  app.get('/api/events', (c) => streamSSE(c, async (stream) => {
    const queue: BusEvent[] = [];
    let wake: (() => void) | null = null;
    // 「상태 바뀜」은 연결마다 따로 모아 최대 300ms 에 한 번만 보낸다(전역 이벤트로 되돌리면 연결끼리 서로 증폭한다).
    let statePending = false;
    let stateTimer: NodeJS.Timeout | null = null;
    let lastState = 0;
    const MAX_QUEUE = 2000;
    const off = bus.onEvent((e) => {
      if (e.type === 'state') { statePending = true; wake?.(); return; }
      queue.push(e);
      if (queue.length > MAX_QUEUE) { queue.splice(0, queue.length - MAX_QUEUE); statePending = true; } // 느린 연결: 오래된 스트림 줄은 버리고 새로 받게 한다
      wake?.();
    });
    // 맥 앱(Electron) 화면이면 연결된 동안 맥 브라우저 웹 푸시를 건너뛰게 센다
    const desktop = /\bElectron\//.test(c.req.header('user-agent') ?? '');
    let counted = false;
    if (desktop && notifier.desktopOnline) { notifier.desktopOnline(1); counted = true; }
    const uncount = () => { if (counted) { counted = false; notifier.desktopOnline?.(-1); } };
    stream.onAbort(() => { off(); uncount(); if (stateTimer) clearTimeout(stateTimer); wake?.(); });
    await stream.writeSSE({ event: 'hello', data: JSON.stringify({ version: VERSION }) });
    while (!stream.aborted) {
      if (!queue.length && !(statePending && !stateTimer)) await Promise.race([new Promise<void>((r) => { wake = r; }), stream.sleep(15000)]);
      wake = null;
      if (stream.aborted) break;
      const batch = queue.splice(0);
      for (const e of batch) await stream.writeSSE({ event: e.type, data: JSON.stringify(e) });
      if (statePending && !stateTimer) {
        const wait = 300 - (Date.now() - lastState);
        if (wait <= 0) { statePending = false; lastState = Date.now(); await stream.writeSSE({ event: 'state', data: '{}' }); }
        else stateTimer = setTimeout(() => { stateTimer = null; wake?.(); }, wait);
      }
      if (!batch.length && !statePending) await stream.writeSSE({ event: 'ping', data: '' });
    }
    off();
    uncount();
    if (stateTimer) clearTimeout(stateTimer);
  }));

  app.get('/api/teams/:id', (c) => { const dt = store.teamDetail(c.req.param('id')); if (!dt) throw new HttpError(404, st('팀이 없습니다')); return c.json(dt); });
  app.get('/api/agents/:id', (c) => { const dt = store.agentDetail(c.req.param('id')); if (!dt) throw new HttpError(404, st('에이전트가 없습니다')); return c.json(dt); });
  app.get('/api/teams/:id/diff', async (c) => {
    const t = team(c.req.param('id'));
    if (!t.worktree_path || !t.base_sha) {
      // worktree 를 정리한 팀: 남겨 둔 패치에서 보여 준다
      const patch = store.teamPatch(t.id);
      return c.json({ diff: patch ? readPatch(patch, c.req.query('path') || undefined) : '', from_patch: !!patch });
    }
    return c.json({ diff: await diffText(t.worktree_path, t.base_sha, c.req.query('path') || undefined) });
  });

  /* ---------- PO 대화 ---------- */
  app.get('/api/chat', (c) => c.json(store.chat(Number(c.req.query('limit') ?? 200), c.req.query('before') ? Number(c.req.query('before')) : undefined, orgOf(c))));
  app.get('/api/system/diag', async (c) => {
    const { CpuMeter, cwdsOf, diagnoseData, listProcDetails, memPercent } = await import('../po/resources.ts');
    const { cpus, loadavg } = await import('node:os');
    const meter = new CpuMeter();
    await new Promise((r) => setTimeout(r, 800));
    const cpu = meter.sample();
    const [procs, mem] = await Promise.all([listProcDetails(), memPercent()]);
    const teamRoots = new Map<number, string>();
    for (const t of store.listTeams("state IN ('running','paused','reviving','idle','waiting_human')")) for (const pid of orch.rootPids(t.id)) teamRoots.set(pid, st('Hivelane 팀 「{name}」', { name: t.name }));
    const input = { procs, cpu, mem, load: loadavg()[0] ?? 0, cores: cpus().length, teamRoots, hivelanePid: process.pid };
    const first = diagnoseData(input);
    return c.json(diagnoseData({ ...input, cwdOf: await cwdsOf(first.origins) }).data);
  });
  /* ---------- 스크립트 버튼 (등록·수정은 맥에서만, 실행은 원격도) ---------- */
  const scripts = () => { if (!d.scripts) throw new HttpError(409, st('스크립트 기능이 꺼져 있습니다')); return d.scripts; };
  const scriptZ = z.object({ project_id: z.string().nullable(), name: z.string().trim().min(1).max(60), command: z.string().trim().min(1).max(4000), cwd: z.string().max(500).default(''), confirm: z.boolean().default(false), run_in: z.enum(['panel', 'terminal']).default('panel') });
  /* ---------- 끝난 팀 전체·정리 기록 ---------- */
  const num = (v: string | undefined, d: number) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? Math.floor(n) : d; };
  // 끝난 팀·정리 기록은 고른 조직 것만(?all=1 이면 전부)
  const listOrg = (c: Context<Env>) => (c.req.query('all') ? null : orgOf(c));
  app.get('/api/finished-teams', (c) => c.json(store.finishedTeams({ q: c.req.query('q') ?? '', state: c.req.query('state') ?? '', projectId: c.req.query('project') || null, offset: num(c.req.query('offset'), 0), limit: num(c.req.query('limit'), 50), orgId: listOrg(c) })));
  app.get('/api/cleanup-log', (c) => c.json(store.cleanupLog({ projectId: c.req.query('project') || null, teamId: c.req.query('team') || null, offset: num(c.req.query('offset'), 0), limit: num(c.req.query('limit'), 50), orgId: listOrg(c) })));
  app.get('/api/cleanup-log/:id/patch', (c) => {
    const row = store.cleanupLogRow(Number(c.req.param('id')));
    if (!row?.patch_path) throw new HttpError(404, st('남겨 둔 패치가 없습니다'));
    return c.json({ patch: readPatch(row.patch_path, c.req.query('path') || undefined), path: row.patch_path, excluded: readExcluded(row.patch_path) });
  });
  /* ---------- worktree·로컬 브랜치 정리(화면) ---------- */
  const gc = () => { if (!d.gitClean) throw new HttpError(404, st('정리 기능을 쓸 수 없습니다')); return d.gitClean; };
  /** 고른 조직 프로젝트의 정리 거리만(지운 뒤의 응답도 같게) */
  const cleanOf = (c: Context<Env>) => {
    const pids = new Set(store.listProjects(orgOf(c)).map((p) => p.id));
    return { summary: gc().summaryFor(pids), scans: gc().views.filter((v) => pids.has(v.project_id)) };
  };
  app.get('/api/git-clean', async (c) => {
    if (c.req.query('refresh')) await gc().refresh();
    return c.json(cleanOf(c));
  });
  app.post('/api/teams/:id/clean-worktree', async (c) => {
    localOnly(c);
    team(c.req.param('id'));
    const b = await body(c, z.object({ discard: z.boolean().default(false) }));
    return c.json(await gc().cleanTeam(c.req.param('id'), b.discard));
  });
  app.post('/api/git-clean/apply', async (c) => {
    localOnly(c);
    const b = await body(c, z.object({ project_id: z.string().min(1), ids: z.array(z.string().min(3)).min(1).max(500), discard: z.boolean().default(false) }));
    const lines = await gc().apply(b.project_id, b.ids, b.discard);
    return c.json({ lines, ...cleanOf(c) });
  });
  /* ---------- 백업(저장소: 이 맥 폴더·NAS·S3) · 열어 보기 · 복구 ---------- */
  const bk = () => { if (!d.backups) throw new HttpError(404, st('백업 기능을 쓸 수 없습니다')); return d.backups; };
  const bkErr = async <T>(f: () => Promise<T> | T): Promise<T> => { try { return await f(); } catch (e) { throw new HttpError(409, e instanceof Error ? e.message : String(e)); } };
  const targetZ = z.object({
    id: z.string().max(40).default(''), type: z.enum(['local', 'webdav', 's3']), name: z.string().min(1).max(40), enabled: z.boolean().default(true),
    path: z.string().max(500).optional(), url: z.string().max(500).optional(), username: z.string().max(200).optional(),
    bucket: z.string().max(200).optional(), region: z.string().max(50).optional(), endpoint: z.string().max(500).optional(), prefix: z.string().max(200).optional(), accessKeyId: z.string().max(200).optional(),
  });
  app.get('/api/backups', async (c) => c.json(await bk().view()));
  app.put('/api/backups/config', async (c) => {
    localOnly(c);
    const b = await body(c, z.object({
      schedule: z.object({ mode: z.enum(['off', 'interval', 'daily', 'weekly']), time: z.string().regex(/^\d{2}:\d{2}$/), weekday: z.number().int().min(0).max(6), everyMin: z.number().int().min(15).max(1440) }).partial().optional(),
      keep: z.number().int().min(1).max(365).optional(), skipUnchanged: z.boolean().optional(),
      includePatches: z.boolean().optional(), skipVectors: z.boolean().optional(),
      patchRules: z.object({ maxFileMB: z.number().min(0.1).max(1024), exts: z.array(z.string().max(20)).max(200), dirs: z.array(z.string().max(100)).max(100) }).optional(),
      targets: z.array(targetZ).max(10).optional(), secrets: z.record(z.string(), z.string().max(500)).optional(),
    }));
    const { secrets, ...patch } = b;
    return c.json(await bkErr(() => bk().saveConfig(patch as never, secrets ?? {})));
  });
  app.post('/api/backups/test', async (c) => { localOnly(c); const b = await body(c, z.object({ target: targetZ, secret: z.string().max(500).optional() })); return c.json(await bk().test(b.target as never, b.secret)); });
  app.post('/api/backups/run', async (c) => { localOnly(c); return c.json(await bk().backupNow('manual')); });
  app.delete('/api/backups/:target/:name', async (c) => { localOnly(c); await bkErr(() => bk().remove(c.req.param('target'), c.req.param('name'))); return c.json({ ok: true }); });
  app.post('/api/backups/restore', async (c) => { localOnly(c); const b = await body(c, z.object({ target: z.string(), name: z.string() })); return c.json(await bkErr(() => bk().restore(b.target, b.name))); });
  app.post('/api/backups/open', async (c) => { const b = await body(c, z.object({ target: z.string(), name: z.string() })); return c.json({ id: await bkErr(() => bk().open(b.target, b.name)) }); });
  app.get('/api/backups/view/:id/teams', async (c) => c.json({ teams: await bkErr(() => bk().viewTeams(c.req.param('id'), c.req.query('q') ?? '')) }));
  app.get('/api/backups/view/:id/teams/:team', async (c) => c.json(await bkErr(() => bk().viewTeam(c.req.param('id'), c.req.param('team')))));
  app.get('/api/backups/view/:id/po', async (c) => c.json({ chat: await bkErr(() => bk().viewPo(c.req.param('id'))) }));
  app.delete('/api/backups/view/:id', (c) => { bk().close(c.req.param('id')); return c.json({ ok: true }); });

  /* ---------- AI 계정 여러 개(계정별 로그인·사용량, 역할·총괄이 고름) ---------- */
  const accts = () => { if (!d.accounts) throw new HttpError(404, st('계정 기능을 쓸 수 없습니다')); return d.accounts; };
  /** 계정을 쓰는 곳: 템플릿 역할·직속/업무 팀 역할·총괄 */
  const usedBy = (id: string): string[] => {
    const s = store.getSettings();
    const pick = (a: string | null | undefined, allowCodex = false) => accts().resolve(a, allowCodex).id;
    const out: string[] = [];
    if (pick(s.poAccount) === id) out.push(st('총괄'));
    // Agent 도구로 부르는 팀원(subagent)은 PM 계정을 쓰므로 PM·독립 세션 역할만 센다 · 템플릿 이름으로 묶는다
    for (const t of store.listTemplates()) {
      const roles = t.roles.filter((r) => (r.key === 'pm' || r.mode === 'session') && pick(r.account, r.key !== 'pm') === id).map((r) => r.name);
      if (roles.length) out.push(`${t.name}(${roles.join('·')})`);
    }
    return out;
  };
  /** 팀 id → 이름(끝난·보관 팀 포함). 화면이 글 속 팀 id 를 이름 칩으로 바꿀 때 쓴다 */
  app.get('/api/team-names', (c) => c.json({ names: store.teamNames() }));
  app.get('/api/accounts', (c) => c.json({ accounts: accts().views(usedBy), switch: accts().switchView(), hiddenDefault: accts().hidesDefault() }));
  app.post('/api/accounts/switch', async (c) => { const b = await body(c, z.object({ from: z.string(), to: z.string().optional() })); try { const t = accts().switchNow(b.from, b.to); return c.json({ to: t }); } catch (e) { throw new HttpError(409, e instanceof Error ? e.message : String(e)); } });
  app.post('/api/accounts/revert', async (c) => { const b = await body(c, z.object({ from: z.string() })); accts().revert(b.from); return c.json({ ok: true }); });
  app.post('/api/accounts', async (c) => { localOnly(c); const b = await body(c, z.object({ name: z.string().min(1).max(40), provider: z.enum(['claude', 'codex']).default('claude') })); const a = accts().add(b.name, b.provider); return c.json({ account: a }); });
  /** Codex 계정: API 키로 로그인(키는 그 계정 폴더의 auth.json 에만 저장) */
  app.post('/api/accounts/:id/apikey', async (c) => {
    localOnly(c);
    const b = await body(c, z.object({ key: z.string().min(10).max(500) }));
    const l = accts().login(c.req.param('id'));
    if (!('apiKey' in l)) throw new HttpError(409, st('API 키 로그인은 Codex 계정만 됩니다'));
    return c.json(await l.apiKey(b.key));
  });
  app.patch('/api/accounts/:id', async (c) => { localOnly(c); const b = await body(c, z.object({ name: z.string().min(1).max(40) })); try { return c.json({ account: accts().rename(c.req.param('id'), b.name) }); } catch (e) { throw new HttpError(409, e instanceof Error ? e.message : String(e)); } });
  app.delete('/api/accounts/:id', (c) => { localOnly(c); try { accts().remove(c.req.param('id')); return c.json({ ok: true }); } catch (e) { throw new HttpError(409, e instanceof Error ? e.message : String(e)); } });
  app.post('/api/accounts/:id/refresh', async (c) => { await accts().usage(c.req.param('id')).refresh(); return c.json({ accounts: accts().views(usedBy) }); });
  // 이미 있는 계정의 로그인·코드·취소는 원격에서도 된다(원격은 위 gate 가 주인 계정만 통과시킨다). 추가·이름·지우기·API 키는 맥에서만.
  const loginBy = (c: Context<Env>): LoginBy => ({ from: c.get('access') === 'remote' ? 'remote' : 'mac', device: deviceOf(c.req.header('user-agent')), login: c.get('access') === 'remote' ? c.get('login') : null });
  const acctDo = <T,>(status: 404 | 409, f: () => T): T => { try { return f(); } catch (e) { throw new HttpError(status, e instanceof Error ? e.message : String(e)); } };
  app.post('/api/accounts/:id/login', (c) => c.json(acctDo(404, () => accts().startLogin(c.req.param('id'), loginBy(c)))));
  app.post('/api/accounts/:id/login/code', async (c) => { const b = await body(c, z.object({ code: z.string().min(4).max(2000) })); return c.json(acctDo(409, () => accts().sendCode(c.req.param('id'), b.code, loginBy(c)))); });
  app.post('/api/accounts/:id/login/cancel', (c) => c.json(acctDo(404, () => accts().login(c.req.param('id')).cancel())));
  app.post('/api/scripts', async (c) => { localOnly(c); const b = await body(c, scriptZ); return c.json(scripts().save(b)); });
  app.patch('/api/scripts/:id', async (c) => { localOnly(c); const b = await body(c, scriptZ); if (!scripts().get(c.req.param('id'))) throw new HttpError(404, st('없는 스크립트입니다')); return c.json(scripts().save({ ...b, id: c.req.param('id') })); });
  app.delete('/api/scripts/:id', (c) => { localOnly(c); try { return c.json({ ok: scripts().remove(c.req.param('id')) }); } catch (e) { throw new HttpError(409, e instanceof Error ? e.message : String(e)); } });
  // 실행 → { run_id } 또는 { terminal: {cwd, command} }(입력을 기다리는 명령 · 「터미널에서 실행」 설정 — 화면이 터미널 탭으로 연다)
  const runRes = (r: number | { terminal: unknown }) => (typeof r === 'number' ? { run_id: r } : r);
  app.get('/api/script-runs', (c) => c.json(scripts().recent(Number(c.req.query('limit') ?? 30))));
  app.post('/api/snippets/:id/run', async (c) => { const b = await body(c, z.object({ values: z.record(z.string(), z.string().max(2000)).optional(), panel: z.boolean().optional() })); try { return c.json(runRes(scripts().runSnippet(c.req.param('id'), c.get('access'), b.values ?? {}, { forcePanel: b.panel }))); } catch (e) { throw new HttpError(409, e instanceof Error ? e.message : String(e)); } });
  app.post('/api/scripts/:id/run', async (c) => { const b = await body(c, z.object({ panel: z.boolean().optional() })); try { return c.json(runRes(scripts().run(c.req.param('id'), c.get('access'), { forcePanel: b.panel }))); } catch (e) { throw new HttpError(409, e instanceof Error ? e.message : String(e)); } });
  app.get('/api/scripts/:id/runs', (c) => c.json(scripts().runs(c.req.param('id'))));
  app.get('/api/script-runs/:id', (c) => { const r = scripts().getRun(Number(c.req.param('id'))); if (!r) throw new HttpError(404, st('없는 실행입니다')); return c.json(r); });
  app.post('/api/script-runs/:id/stop', (c) => c.json({ ok: scripts().stop(Number(c.req.param('id'))) }));
  app.get('/api/projects/:id/npm-scripts', (c) => { const p = store.getProject(c.req.param('id')); if (!p) throw new HttpError(404, st('프로젝트가 없습니다')); return c.json(scripts().npmScripts(p.path)); });
  app.post('/api/repos/refresh', async (c) => { await d.repos?.refresh(true); return c.json({ ok: true }); });
  app.post('/api/repos/:id/pull', async (c) => {
    if (!d.repos) throw new HttpError(409, st('저장소 감시가 꺼져 있습니다'));
    const r = await d.repos.pull(c.req.param('id'));
    if (!r.ok) throw new HttpError(409, st('받지 못했습니다: {msg}', { msg: r.message }));
    return c.json(r);
  });
  app.post('/api/prs/merge', async (c) => {
    const b = await body(c, z.object({ project_id: z.string(), number: z.number().int().positive(), method: z.enum(['merge', 'squash', 'rebase']) }));
    if (!d.prs) throw new HttpError(409, st('PR 감시가 꺼져 있습니다'));
    const r = await d.prs.merge(b.project_id, b.number, b.method);
    if (!r.ok) throw new HttpError(409, st('병합하지 못했습니다: {msg}', { msg: r.message }));
    return c.json(r);
  });
  app.post('/api/prs/refresh', async (c) => { await d.prs?.refresh(); return c.json({ ok: true, at: d.prs?.lastAt ?? null }); });
  app.post('/api/presence', async (c) => {
    const b = await body(c, z.object({ device: z.string().min(4).max(60), view: z.string().max(80).nullable(), org: z.string().max(60).nullish(), hash: z.string().max(200).nullish(), idle_ms: z.number().min(0).optional(), active: z.boolean().optional() }));
    const phone = /iPhone|iPad|Android|Mobile/i.test(c.req.header('user-agent') ?? '');
    const drop = notifier.presence?.(b.device, b.view, { phone, org: b.org, hash: b.hash, idleMs: b.idle_ms, active: b.active }) ?? [];
    return c.json({ ok: true, ...(phone && b.active ? { drop } : {}) });
  });
  // 알림이 이 기기에 떴음(맥에서 온 것만 센다) · 알림을 눌렀음
  app.post('/api/notice/ack', async (c) => {
    const b = await body(c, z.object({ id: z.string().min(1).max(2000), what: z.enum(['shown', 'opened']) }));
    if (b.what === 'opened') for (const id of b.id.split(',')) notifier.seen?.({ id });
    else if (c.get('access') === 'local' && /Macintosh/.test(c.req.header('user-agent') ?? '')) notifier.shownOnMac?.(b.id);
    return c.json({ ok: true });
  });
  app.post('/api/seen', async (c) => {
    const b = await body(c, z.object({ team_id: z.string().optional(), po: z.boolean().optional(), up_to: z.number().int().optional() }));
    // 화면만 켜 두고 자리를 비워도 불리므로 알림 「확인함」으로는 세지 않는다(그건 /api/presence)
    if (b.team_id) store.markTeamSeen(b.team_id, b.up_to);
    if (b.po) store.markPoSeen(b.up_to, orgOf(c));
    return c.json({ ok: true });
  });
  // 뒤에서 도는 작업 끄기: 그 세션이 띄운 그 작업만(자식 프로세스까지)
  app.post('/api/po/background/:id/stop', async (c) => { if (!await po.get(orgOf(c)).stopBackground(c.req.param('id'))) throw new HttpError(409, st('이미 끝났거나 끄지 못했습니다')); return c.json({ ok: true }); });
  app.post('/api/teams/:id/background/:task/stop', async (c) => { if (!await orch.stopBackground(team(c.req.param('id')).id, c.req.param('task'))) throw new HttpError(409, st('이미 끝났거나 끄지 못했습니다')); return c.json({ ok: true }); });
  app.post('/api/po/cancel', async (c) => c.json({ ok: await po.cancel(orgOf(c)) }));
  /* ---------- 이미지 첨부 ---------- */
  const once = onceOf(store);
  app.post('/api/uploads', (c) => once(c, 'upload', async () => {
    const b = await body(c, z.object({ type: z.string().max(200), data: z.string().max(28_500_000), name: z.string().max(300).optional() }));
    try { const id = await saveUpload(cfg, b.type, b.data, b.name); return { id, url: `/api/uploads/${id}` }; }
    catch (e) { throw new HttpError(400, e instanceof Error ? e.message : String(e)); }
  }));
  app.get('/api/uploads/:id', (c) => {
    const f = readUpload(cfg, c.req.param('id'));
    if (!f) throw new HttpError(404, st('없는 파일입니다'));
    return c.body(new Uint8Array(f.buf), 200, { 'content-type': f.type, 'x-content-type-options': 'nosniff', 'cache-control': 'private, max-age=31536000, immutable' });
  });
  app.post('/api/chat', (c) => once(c, `chat:${orgOf(c)}`, async () => { const b = await body(c, z.object({ text: z.string().min(1).max(MSG_MAX), mode: z.enum(['queue', 'inject', 'first']).optional() })); po.say(b.text, orgOf(c), b.mode); return { ok: true }; }));
  // 총괄 대기열: 지금 반영 · 먼저 · 차례대로 · 취소 · 고치기 · 순서 · 이어서 하지 않기
  app.post('/api/po/queue/:id', async (c) => {
    const b = await body(c, z.object({ action: z.enum(['inject', 'first', 'queue', 'cancel', 'edit']), text: z.string().max(MSG_MAX).optional() }));
    if (!po.get(orgOf(c)).queueAction(Number(c.req.param('id')), b.action, b.text)) throw new HttpError(409, st('이미 처리됐거나 없는 메시지입니다'));
    return c.json({ ok: true });
  });
  /* ---------- 할 일 ---------- (쓰기는 모두 guard 의 사람 화면 확인을 거친다) */
  const td = todosOf(store);
  const todoId = (c: Context<Env>) => Number(c.req.param('id'));
  const gone = () => new HttpError(409, st('없거나 이미 처리된 할 일입니다'));
  app.get('/api/todos', (c) => c.json(td.list(orgOf(c), { q: c.req.query('q') || undefined, doneLimit: c.req.query('all') ? 2000 : undefined })));
  app.get('/api/todos/:id', (c) => { const x = td.detail(orgOf(c), todoId(c)); if (!x) throw new HttpError(404, st('없는 할 일입니다')); return c.json(x); });
  // 「할 일로 안 만든 메시지」 → 할 일
  app.post('/api/todos', async (c) => {
    const b = await body(c, z.object({ msg_id: z.number().int().positive() }));
    const m = td.unmade(orgOf(c), 1000).items.find((x) => x.id === b.msg_id);
    if (!m) throw new HttpError(409, st('이미 할 일로 만들었거나 없는 메시지입니다'));
    return c.json({ id: td.add(orgOf(c), { title: titleOf(m.body), messages: [m.id], hold: true }, '사용자').id });
  });
  app.put('/api/todos/order', async (c) => { const b = await body(c, z.object({ ids: z.array(z.number().int()).min(1).max(1000) })); return c.json({ ok: td.order(orgOf(c), b.ids, '사용자') > 0 }); });
  // 이 조직의 자동 보내기 켬·끔(휴대폰에서도)
  app.put('/api/todos/auto', async (c) => { const b = await body(c, z.object({ on: z.boolean() })); td.setAuto(orgOf(c), b.on); return c.json({ ok: true }); });
  app.post('/api/todos/ack', async (c) => {
    const b = await body(c, z.object({ ids: z.array(z.number().int()).min(1).max(1000) }));
    let n = 0;
    for (const id of b.ids) { const t = td.get(orgOf(c), id); if (t?.kind === 'self' && !t.ack) { td.set(t, { ack: 1 }, '사용자', '확인함'); n++; } }
    return c.json({ n });
  });
  app.post('/api/todos/:id/send', (c) => { const to = po.get(orgOf(c)).todoSend(todoId(c)); if (!to) throw gone(); return c.json({ to }); });
  const todoText = z.object({ text: z.string().trim().min(1).max(4000) });
  app.post('/api/todos/:id/change', async (c) => { const b = await body(c, todoText); if (!po.get(orgOf(c)).todoChange(todoId(c), b.text)) throw gone(); return c.json({ ok: true }); });
  app.post('/api/todos/:id/answer', async (c) => { const b = await body(c, todoText); if (!po.get(orgOf(c)).todoAnswer(todoId(c), b.text)) throw gone(); return c.json({ ok: true }); });
  app.post('/api/todos/:id/cancel', (c) => { if (!po.get(orgOf(c)).todoCancel(todoId(c))) throw gone(); return c.json({ ok: true }); });
  // 내용·상태를 직접 고치기(팀에 전하지 않는다)
  app.post('/api/todos/:id/edit', async (c) => {
    const b = await body(c, z.object({ title: z.string().trim().min(2).max(200).optional(), state: z.enum(['done', 'ready']).optional(), hold: z.boolean().optional() }));
    const t = td.get(orgOf(c), todoId(c));
    if (!t) throw gone();
    if (b.title && b.title !== t.title) td.set(t, { title: b.title, auto: 0 }, '사용자', '내용 고침', b.title);
    if (b.hold !== undefined) td.set(t, { hold: b.hold ? 1 : 0 }, '사용자', b.hold ? '자동으로 보내지 않음' : '자동으로 보냄');
    if (b.state && b.state !== t.state) td.set(t, { state: b.state, ...(b.state === 'done' ? { evidence: 'user' } : { hold: 1 }) }, '사용자');
    return c.json({ ok: true });
  });

  app.put('/api/po/queue', async (c) => { const b = await body(c, z.object({ ids: z.array(z.number().int()).max(200) })); po.get(orgOf(c)).queueReorder(b.ids); return c.json({ ok: true }); });
  app.post('/api/po/queue-resume/skip', (c) => c.json({ ok: po.get(orgOf(c)).skipResume() }));
  // 조건부 자동 종료 조건 취소(팀 화면)
  app.delete('/api/teams/:id/finish-condition', (c) => { store.setKv(`finishcond:${c.req.param('id')}`, null); store.addDecision(c.req.param('id'), 'user', 'finish_condition', st('자동 종료 조건 취소')); bus.changed('team'); return c.json({ ok: true }); });
  // 엔진 감시 취소(화면)
  app.post('/api/po/watches/:id/cancel', (c) => { const w = po.get(orgOf(c)).watcher; if (!w?.cancel(orgOf(c), c.req.param('id'))) throw new HttpError(409, st('없거나 이미 끝난 감시입니다')); return c.json({ ok: true }); });

  /* ---------- PO 가 배운 것 ---------- */
  app.get('/api/knowledge', (c) => c.json(store.listKnowledge()));
  app.patch('/api/knowledge/:id', async (c) => {
    const b = await body(c, z.object({ kind: z.enum(['skill', 'note']).optional(), name: z.string().trim().min(1).max(80).optional(), when_to_use: z.string().max(500).optional(), body: z.string().min(1).max(20000).optional(), org_id: z.string().nullable().optional() }));
    if (b.org_id !== undefined) { localOnly(c); if (b.org_id !== null && !store.getOrg(b.org_id)) throw new HttpError(404, st('조직이 없습니다')); }
    try { const k = store.updateKnowledge(c.req.param('id'), b); if (!k) throw new HttpError(404, st('없는 항목입니다')); return c.json(k); }
    catch (e) { if (e instanceof Error && /UNIQUE/.test(e.message)) throw new HttpError(409, st('같은 이름이 이미 있습니다')); throw e; }
  });
  app.delete('/api/knowledge/:id', (c) => { if (!store.deleteKnowledge(c.req.param('id'))) throw new HttpError(404, st('없는 항목입니다')); return c.json({ ok: true }); });

  app.post('/api/proposals/:id/approve', async (c) => {
    const b = await body(c, z.object({ roles: z.array(roleZ).optional(), priority: priorityZ.optional(), project_id: z.string().nullable().optional(), budget_usd: z.number().positive().nullable().optional(), work_type: z.enum(WORK_TYPES as [WorkType, ...WorkType[]]).optional(), confirm: z.boolean().optional() }));
    if (c.get('access') === 'remote' && !b.confirm) throw new HttpError(409, st('원격에서는 한 번 더 확인이 필요합니다'));
    // 카드에서 역할을 더하거나 뺐으면 안전 규칙(위험 영역 검증 필수·상한·권한)을 다시 본다
    const p = store.getProposal(c.req.param('id'));
    // 팀 확장 카드: 같은 팀에 더한다(지금 세션이 PM 이 됨)
    if (p?.expand_team_id) {
      if (p.status !== 'pending') throw new HttpError(409, st('이미 처리된 제안입니다'));
      const roles = b.roles ? normalizeRoles(b.roles as TemplateRole[]) : p.roles;
      try { orch.expandTeam(p.expand_team_id, picksOf(roles), '사용자', p.reason ?? ''); }
      catch (e) { throw new HttpError(409, e instanceof Error ? e.message : String(e)); }
      store.updateProposal(p.id, { status: 'approved', roles });
      store.addChat({ role: 'event', body: st('팀 확장 승인 · 「{title}」 → {roles}', { title: p.title, roles: compositionLabel(roles) }), team_id: p.expand_team_id, proposal_id: p.id });
      return c.json({ team: store.teamView(store.getTeam(p.expand_team_id)!) });
    }
    if (p && b.work_type && b.work_type !== p.work_type) store.updateProposal(p.id, { work_type: b.work_type });
    if (p && b.roles) {
      const bad = checkTeam(store, normalizeRoles(b.roles as TemplateRole[]), `${p.title}\n${p.instruction}\n${p.brief}`);
      if (bad) throw new HttpError(409, st('안전 규칙: {reason}', { reason: bad }));
    }
    const t = orch.createFromProposal(c.req.param('id'), { roles: b.roles as TemplateRole[] | undefined, priority: b.priority, project_id: b.project_id, budget_usd: b.budget_usd });
    return c.json({ team: store.teamView(t) });
  });
  app.post('/api/proposals/:id/reject', (c) => {
    const p = store.getProposal(c.req.param('id'));
    store.updateProposal(c.req.param('id'), { status: 'rejected' });
    td.rejected(c.req.param('id'));
    store.addChat({ role: 'event', body: st('제안을 거절했습니다'), proposal_id: c.req.param('id') });
    // 확장 카드를 거절하면 팀에 알려 지금 구성으로 계속하게 한다
    if (p?.expand_team_id && p.status === 'pending') {
      store.setKv(`expand_req:${p.expand_team_id}`, null);
      try { orch.message(p.expand_team_id, '[플랫폼] 사용자가 팀 확장을 거절했다. 지금 구성으로 계속해라.', 'po', 'instruction'); } catch { /* 끝난 팀 */ }
    }
    return c.json({ ok: true });
  });

  /* ---------- 팀 조작 ---------- */
  /** when: 운영 시간 밖일 때 — now 이 팀만 지금 켜기 / start(기본) 받아 두었다가 시작 때 */
  const sayZ = z.object({ text: z.string().min(1).max(MSG_MAX), when: z.enum(['now', 'start']).optional() });
  app.post('/api/teams/:id/pause', async (c) => { team(c.req.param('id')); await orch.pause(c.req.param('id'), 'user', st('사용자가 멈춤')); return c.json({ ok: true }); });
  app.post('/api/teams/:id/resume', async (c) => { team(c.req.param('id')); await orch.resume(c.req.param('id'), 'user', st('사용자가 재개')); return c.json({ ok: true }); });
  // 다른 팀 기다림 하나 취소(남은 것이 없으면 이어서 진행). 전부 풀고 진행은 resume
  app.delete('/api/teams/:id/waits/:wid', (c) => { team(c.req.param('id')); return c.json({ ok: (orch.waits?.cancel(c.req.param('id'), c.req.param('wid'), '사용자') ?? 0) > 0 }); });
  app.post('/api/teams/:id/pin', async (c) => { const b = await body(c, z.object({ on: z.boolean() })); team(c.req.param('id')); orch.pin(c.req.param('id'), b.on); return c.json({ ok: true }); });
  app.post('/api/teams/:id/priority', async (c) => { const b = await body(c, z.object({ priority: priorityZ })); team(c.req.param('id')); orch.setPriority(c.req.param('id'), b.priority as Priority); return c.json({ ok: true }); });
  app.post('/api/teams/:id/answer', (c) => once(c, `team:${c.req.param('id')}`, async () => { const b = await body(c, sayZ); team(c.req.param('id')); notifier.seen?.({ view: `team:${c.req.param('id')}` }); return { ok: true, result: orch.answer(c.req.param('id'), b.text, '사용자', { when: b.when }) }; }));
  app.post('/api/teams/:id/message', (c) => once(c, `team:${c.req.param('id')}`, async () => { const b = await body(c, sayZ); team(c.req.param('id')); return { result: orch.message(c.req.param('id'), b.text, 'user', undefined, { when: b.when }) }; }));
  app.patch('/api/teams/:id/env', async (c) => {
    localOnly(c);
    const t = team(c.req.param('id'));
    const b = await body(c, z.object({ env_mode: z.enum(['isolated', 'mine']) }));
    store.updateTeam(t.id, { env_mode: b.env_mode });
    store.addDecision(t.id, 'user', 'env', b.env_mode === 'mine' ? st('작업 환경: 내 Claude Code 와 동일') : st('작업 환경: 격리'));
    return c.json({ ok: true });
  });
  app.post('/api/teams/:id/interrupt', async (c) => { team(c.req.param('id')); return c.json({ ok: await orch.cancelTurn(c.req.param('id')) }); });
  app.post('/api/teams/:id/cancel', async (c) => { const t = team(c.req.param('id')); if (t.lifetime === 'standing') await orch.endStanding(t.id, 'user', st('사용자가 화면에서 종료')); else await orch.cancel(t.id); return c.json({ ok: true }); });
  app.post('/api/teams/:id/close', async (c) => { localOnly(c); const b = await body(c, z.object({ reason: z.string().max(500).optional() })); team(c.req.param('id')); await orch.closeTask(c.req.param('id'), st('사용자'), b.reason ?? ''); return c.json({ ok: true }); });
  app.post('/api/teams/:id/finish', (c) => { team(c.req.param('id')); orch.finalizeTask(c.req.param('id'), st('사용자')); return c.json({ ok: true }); });
  app.post('/api/teams/:id/reopen', async (c) => { team(c.req.param('id')); return c.json(await orch.reopenTask(c.req.param('id'), st('사용자'))); });
  app.post('/api/teams/:id/archive', async (c) => { localOnly(c); team(c.req.param('id')); await orch.archive(c.req.param('id')); return c.json({ ok: true }); });
  app.post('/api/teams/:id/retry', async (c) => {
    const t = team(c.req.param('id'));
    if (t.state !== 'failed') throw new HttpError(409, st('실패한 팀만 다시 시작할 수 있습니다'));
    store.updateTeam(t.id, { state: 'queued', error: null, finished_at: null, nudges: 0, question: null });
    if (t.task_id) store.updateTask(t.task_id, { status: 'open', finished_at: null });
    store.addDecision(t.id, 'user', 'retry', st('다시 시작'));
    return c.json({ ok: true });
  });

  /* ---------- 직속 팀 ---------- */
  const standingZ = z.object({
    name: z.string().min(1).max(60), project_id: z.string().nullable().default(null), template_id: z.string().nullable().default('tpl-ops'), roles: z.array(roleZ).optional(),
    brief: z.string().max(BRIEF_MAX).default(''), check_command: z.string().max(2000).nullable().optional(), check_interval_sec: z.number().int().min(30).max(86400).nullable().optional(),
    readable_team_ids: z.array(z.string()).optional(),
  });
  app.post('/api/standing', async (c) => { localOnly(c); const b = await body(c, standingZ); const t = orch.createStanding({ ...b, org_id: orgOf(c), roles: b.roles as TemplateRole[] | undefined }); return c.json({ team: store.teamView(t) }); });
  // 수정: 보낸 값만 바꾼다(기본값을 채우지 않도록 따로 정의 · roles 는 받지 않음)
  const standingPatchZ = z.object({
    name: z.string().min(1).max(60).optional(), project_id: z.string().nullable().optional(), template_id: z.string().min(1).optional(),
    brief: z.string().max(BRIEF_MAX).optional(), check_command: z.string().max(2000).nullable().optional(), check_interval_sec: z.number().int().min(30).max(86400).nullable().optional(),
    readable_team_ids: z.array(z.string()).optional(),
  });
  // 구성 바꾸기: 바꾼 뒤의 전체 구성. 대화·작업 폴더 유지(템플릿 변경과 다름) · 일하는 중이면 예약
  const membersZ = z.object({ members: z.array(z.object({ role: z.string().min(1).max(40), count: z.number().int().min(1).max(5).optional(), note: z.string().max(2000).optional() }).strict()).min(1).max(MEMBER_LIMIT_MAX) }).strict();
  app.put('/api/teams/:id/members', async (c) => { localOnly(c); const b = await body(c, membersZ); const r = orch.setMembers(team(c.req.param('id')).id, b.members, '사용자'); return c.json({ status: r.status }); });
  app.delete('/api/teams/:id/members', (c) => { localOnly(c); return c.json({ ok: orch.cancelMembers(team(c.req.param('id')).id, '사용자') }); });
  app.put('/api/standing/:id/members', async (c) => { localOnly(c); const b = await body(c, membersZ); const r = orch.setMembers(team(c.req.param('id')).id, b.members, '사용자'); return c.json({ status: r.status }); });
  app.delete('/api/standing/:id/members', (c) => { localOnly(c); return c.json({ ok: orch.cancelMembers(team(c.req.param('id')).id, '사용자') }); });
  app.patch('/api/standing/:id', async (c) => { localOnly(c); const b = await body(c, standingPatchZ); await orch.updateStanding(c.req.param('id'), b, '사용자'); return c.json({ ok: true }); });

  /* ---------- 프로젝트 ---------- */
  /** 맥에서 Finder 폴더 고르기 창을 띄운다(맥 화면에서만 · 취소하면 path null) */
  app.post('/api/pick-folder', async (c) => {
    localOnly(c);
    const b = await body(c, z.object({ prompt: z.string().max(100).default(st('폴더 고르기')) }));
    // activate: 창이 다른 앱 뒤에 숨지 않게 앞으로(권한 필요 없음)
    const script = `activate\ntry\n  set f to choose folder with prompt ${JSON.stringify(b.prompt)} default location (path to home folder)\n  return POSIX path of f\non error number -128\n  return ""\nend try`;
    const out = await run('osascript', ['-e', script], { timeoutMs: 300_000 });
    if (out.code !== 0) throw new HttpError(409, st('폴더 창을 띄우지 못했습니다: {err}', { err: out.stderr.trim().slice(0, 200) }));
    const path = out.stdout.trim().replace(/\/$/, '');
    return c.json({ path: path || null });
  });
  /* ---------- 원격 저장소 연결(원격이 없을 때) ---------- */
  app.get('/api/github/accounts', async (c) => c.json({ accounts: await githubAccounts() }));
  app.post('/api/projects/:id/remote', async (c) => {
    localOnly(c);
    // :id 가 「path」 면 등록 전 폴더(body.path)에 연결
    const pre = c.req.param('id') === 'path';
    const raw = pre ? ((await c.req.raw.clone().json().catch(() => ({}))) as { path?: string }).path : null;
    const p = pre ? (raw ? { name: raw.split('/').pop() ?? raw, path: (await inspectRepo(raw)).root } : null) : store.getProject(c.req.param('id'));
    if (!p) throw new HttpError(404, st('프로젝트가 없습니다'));
    const b = await body(c, z.discriminatedUnion('mode', [
      z.object({ mode: z.literal('url'), url: z.string().min(5).max(500), push: z.boolean().default(true), path: z.string().optional() }),
      z.object({ mode: z.literal('github'), path: z.string().optional(), account: z.string().max(60).optional(), owner: z.string().max(60).optional(), name: z.string().min(1).max(100), visibility: z.enum(['private', 'public']).default('private'), description: z.string().max(200).optional() }),
    ]));
    try {
      const r = b.mode === 'url' ? await linkRemoteUrl(p.path, b.url, b.push) : await createGithubRepo(p.path, b);
      store.addChat({ role: 'event', body: st('원격 저장소 연결 · {name} → {remote}', { name: p.name, remote: r.remote.label }) + `\n${r.log.join('\n')}`, tone: 'good' });
      void d.repos?.refresh(true);
      return c.json(r);
    } catch (e) { throw new HttpError(409, e instanceof Error ? e.message : String(e)); }
  });
  app.post('/api/projects/inspect', async (c) => {
    localOnly(c);
    const b = await body(c, z.object({ path: z.string().min(1) }));
    try { return c.json(await inspectRepo(b.path)); } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const notGit = /^(?:git 저장소가 아닙니다|Not a git repository):\s*/.exec(msg); // projects/git.ts 오류(한국어·영어)
      if (notGit) return c.json({ notGit: true, path: msg.slice(notGit[0].length) });
      throw new HttpError(400, msg);
    }
  });
  app.post('/api/projects/git-init', async (c) => {
    localOnly(c);
    const b = await body(c, z.object({ path: z.string().min(1) }));
    try { return c.json(await initRepo(b.path)); } catch (e) { throw new HttpError(409, e instanceof Error ? e.message : String(e)); }
  });
  const projectZ = z.object({
    path: z.string().min(1), name: z.string().min(1).max(60).optional(), base_ref: z.string().min(1).optional(), deps_strategy: z.enum(['symlink', 'install', 'none']).default('symlink'),
    heavy_patterns: z.array(z.string()).optional(), blocked_patterns: z.array(z.string()).optional(), memory_paths: z.array(z.string()).optional(), default_template_id: z.string().nullable().optional(),
    git_mode: z.enum(['none', 'push']).optional(), protected_branches: z.array(z.string().min(1).max(100)).max(20).optional(),
  });
  app.post('/api/projects', async (c) => {
    localOnly(c);
    const b = await body(c, projectZ);
    const info = await inspectRepo(b.path);
    if (store.listProjects().some((p) => p.path === info.root)) throw new HttpError(409, st('이미 등록된 경로입니다'));
    const p = store.insertProject({
      name: b.name ?? info.name, path: info.root, base_ref: b.base_ref ?? info.baseRef, deps_strategy: b.deps_strategy, heavy_patterns: b.heavy_patterns ?? DEFAULT_HEAVY,
      blocked_patterns: b.blocked_patterns ?? DEFAULT_BLOCKED, memory_paths: b.memory_paths ?? info.memoryPaths, default_template_id: b.default_template_id ?? 'tpl-solo',
      git_mode: b.git_mode ?? 'none', protected_branches: b.protected_branches ?? ['prod', 'main', 'master'], org_id: orgOf(c),
    });
    return c.json(p);
  });
  app.patch('/api/projects/:id', async (c) => { localOnly(c); const b = await body(c, projectZ.omit({ path: true }).partial()); const p = store.updateProject(c.req.param('id'), b); if (!p) throw new HttpError(404, st('프로젝트가 없습니다')); return c.json(p); });
  app.delete('/api/projects/:id', (c) => { localOnly(c); if (!store.deleteProject(c.req.param('id'))) throw new HttpError(409, st('진행 중인 팀이 있는 프로젝트는 지울 수 없습니다')); return c.json({ ok: true }); });

  /* ---------- 외부 연결(MCP) ---------- */
  const mcp = () => { if (!d.mcp) throw new HttpError(409, st('외부 연결을 쓸 수 없습니다')); return d.mcp; };
  app.get('/api/mcp', (c) => {
    const m = mcp();
    const browser = m.browser ? Object.fromEntries(store.listOrgs().map((o) => [o.id, { config: m.browser!.config(o.id), ...m.browser!.status(o.id), lock: m.browser!.lockOf(o.id), held: m.browser!.heldOf(o.id).map((h) => ({ id: h.id, holder: h.holder, shown: h.shown })) }])) : {};
    return c.json({ catalog: m.reg.catalog(), connections: m.reg.list(), grants: m.reg.grants(), approvals: m.approvals.list(), callback: m.reg.callbackUrl, browser, termGrants: d.termRun?.allGrants() ?? [], termProdAlways: d.termRun ? Object.fromEntries(store.listOrgs().map((o) => [o.id, d.termRun!.prodAlways(o.id)])) : {} });
  });
  const connZ = z.object({ service: z.string().min(1).max(40), label: z.string().max(60).optional(), url: z.string().max(500).nullable().optional(), command: z.string().max(500).nullable().optional(), args: z.array(z.string().max(500)).max(30).optional() });
  app.post('/api/mcp/connections', async (c) => {
    localOnly(c);
    const b = await body(c, connZ);
    let v;
    try { v = mcp().reg.create(b); } catch (e) { throw new HttpError(400, e instanceof Error ? e.message : String(e)); }
    // 직접 추가는 주소를 보고 로그인 가능 여부를 정한다
    return c.json(v.service === 'custom' ? await mcp().reg.detect(v.id) : v);
  });
  // GitHub: 이 맥의 gh CLI 로그인(계정·권한 범위만 · 토큰은 키체인으로 바로)
  app.get('/api/mcp/gh-accounts', async (c) => { localOnly(c); return c.json(await ghAccounts()); });
  app.post('/api/mcp/connections/:id/gh-import', async (c) => {
    localOnly(c);
    const b = await body(c, z.object({ login: z.string().min(1).max(39) }));
    const m = mcp();
    const id = c.req.param('id');
    try { await m.reg.importGh(id, b.login); } catch (e) { throw new HttpError(400, e instanceof Error ? e.message : String(e)); }
    const conn = m.reg.get(id);
    const cfg = await m.reg.config(id);
    if (conn && cfg) { const r = await probe(conn.service, cfg); m.reg.setStatus(id, r.status, r.ok ? r.server : r.note, r.ok ? r.tools : undefined, r.account); }
    return c.json(m.reg.get(id));
  });
  app.patch('/api/mcp/connections/:id', async (c) => { localOnly(c); const b = await body(c, z.object({ label: z.string().max(60).optional() })); const v = mcp().reg.update(c.req.param('id'), b); if (!v) throw new HttpError(404, st('연결이 없습니다')); return c.json(v); });
  app.delete('/api/mcp/connections/:id', async (c) => { localOnly(c); if (!(await mcp().reg.remove(c.req.param('id')))) throw new HttpError(404, st('연결이 없습니다')); return c.json({ ok: true }); });
  // 토큰은 키체인에만(응답·로그에 남기지 않음) · 맥에서만
  app.put('/api/mcp/connections/:id/secret', async (c) => { localOnly(c); const b = await body(c, z.object({ secret: z.string().max(4000).nullable() })); await mcp().reg.setSecret(c.req.param('id'), b.secret); return c.json({ ok: true }); });
  app.post('/api/mcp/connections/:id/test', async (c) => {
    localOnly(c);
    const m = mcp();
    const id = c.req.param('id');
    const conn = m.reg.get(id);
    const cfg = await m.reg.config(id);
    if (!conn || !cfg) throw new HttpError(404, st('연결이 없습니다'));
    const r = await probe(conn.service, cfg);
    m.reg.setStatus(id, r.status, r.ok ? r.server : r.note, r.ok ? r.tools : undefined, r.account);
    return c.json({ ...r, connection: m.reg.get(id) });
  });
  // 로그인(OAuth): 맥에서만 시작 · 콜백은 브라우저가 맥 로컬 주소로 돌아온다
  app.post('/api/mcp/connections/:id/login', async (c) => {
    localOnly(c);
    try { return c.json({ url: await mcp().reg.login(c.req.param('id')) }); } catch (e) { throw new HttpError(400, e instanceof Error ? e.message : String(e)); }
  });
  app.put('/api/mcp/connections/:id/app', async (c) => { localOnly(c); const b = await body(c, z.object({ client_id: z.string().min(3).max(200), client_secret: z.string().max(500).nullable() })); await mcp().reg.setAppClient(c.req.param('id'), b.client_id, b.client_secret); return c.json({ ok: true }); });
  app.get('/api/mcp/oauth/callback', async (c) => {
    localOnly(c);
    const code = c.req.query('code');
    const state = c.req.query('state');
    const err = c.req.query('error');
    const page = (ok: boolean, msg: string) => c.html(`<!doctype html><meta charset="utf-8"><title>Hivelane</title><body style="font-family:-apple-system,sans-serif;padding:40px;text-align:center"><h2>${ok ? '✓' : '✕'} ${msg.replace(/[<>&]/g, '')}</h2><p>${ok ? st('이 창을 닫고 Hivelane 으로 돌아가세요.') : ''}</p></body>`);
    if (err || !code || !state) return page(false, st('로그인을 끝내지 못했습니다: {err}', { err: err ?? 'no code' }));
    try {
      const v = await mcp().reg.loginCallback(state, code);
      // 로그인 뒤 바로 연결 시험(도구 목록·상태)
      if (v) { const cfg = await mcp().reg.config(v.id); if (cfg) { const r = await probe(v.service, cfg); mcp().reg.setStatus(v.id, r.status, r.ok ? r.server : r.note, r.ok ? r.tools : undefined, r.account); } }
      return page(true, st('「{label}」 로그인됐습니다', { label: v?.label ?? '' }));
    } catch (e) { return page(false, e instanceof Error ? e.message : String(e)); }
  });
  /* 브라우저(1-c) */
  const hub = () => { const b = mcp().browser; if (!b) throw new HttpError(409, st('외부 연결을 쓸 수 없습니다')); return b; };
  const orgParam = (c: Context<Env>) => { const id = c.req.param('org') ?? ''; if (!store.getOrg(id)) throw new HttpError(404, st('조직이 없습니다')); return id; };
  const browserZ = z.object({ enabled: z.boolean(), mode: z.enum(['dedicated', 'chrome']), headless: z.boolean(), chromeProfile: z.string().max(80).nullable(), allowed: z.array(z.string().max(200)).max(100), blocked: z.array(z.string().max(200)).max(100), po: z.boolean(), idleMin: z.number().int().min(0).max(10080), loginHoldMin: z.number().int().min(0).max(10080) }).partial();
  app.put('/api/mcp/browser/:org', async (c) => { localOnly(c); const b = await body(c, browserZ); return c.json(hub().setConfig(orgParam(c), b)); });
  // 「맥에서 로그인」: 조직 브라우저를 그 주소로 연다(사람이 직접 로그인 · 쿠키는 그 조직 프로필에만)
  app.post('/api/mcp/browser/:org/open', async (c) => {
    localOnly(c);
    const b = await body(c, z.object({ url: z.string().url().max(2000) }));
    try { await hub().open(orgParam(c), b.url); } catch (e) { throw new HttpError(400, e instanceof Error ? e.message : String(e)); }
    return c.json({ ok: true });
  });
  // 「창 열기」: 부탁받은 탭을 맥에 띄운다. 휴대폰에서 누르면 맥에 띄워만 둔다(키 입력을 가져가지 않음)
  app.post('/api/mcp/browser/:org/held/:id/show', async (c) => {
    const local = c.get('access') === 'local';
    let ok = false;
    try { ok = await hub().show(orgParam(c), c.req.param('id'), local); } catch (e) { throw new HttpError(400, e instanceof Error ? e.message : String(e)); }
    if (!ok) throw new HttpError(404, st('이미 끝났거나 없는 부탁입니다'));
    return c.json({ ok: true, local });
  });
  // 끝냄: 창을 다시 숨긴다. 총괄이 부탁한 것이면 총괄이 이어서 한다(팀 질문은 답으로 끝낸다)
  app.post('/api/mcp/browser/:org/held/:id/done', (c) => {
    const org = orgParam(c);
    const h = hub().heldOf(org).find((x) => x.id === c.req.param('id'));
    if (!h) throw new HttpError(404, st('이미 끝났거나 없는 부탁입니다'));
    if (h.holder !== 'po' && h.holder !== 'user') throw new HttpError(409, st('질문 카드에서 답해 주세요'));
    hub().release(org, h.id);
    if (h.holder === 'po') po.get(org).say(st('브라우저에서 할 일을 끝냈어요'));
    return c.json({ ok: true });
  });
  app.post('/api/mcp/browser/:org/stop', async (c) => { localOnly(c); await hub().stop(orgParam(c)); return c.json({ ok: true }); });
  app.post('/api/mcp/browser/:org/reset', async (c) => { localOnly(c); await hub().resetProfile(orgParam(c)); return c.json({ ok: true }); });
  // 「이 사이트 모두 허락」 목록: 추가·돈 관련 켜기(운영으로 보이면 confirm 이 있어야) · 되돌리기 · 묻지 않고 한 일
  app.put('/api/mcp/browser/:org/sites', async (c) => {
    localOnly(c);
    const b = await body(c, z.object({ site: z.string().max(300), money: z.boolean().default(false), confirm: z.boolean().default(false) }));
    const site = siteFromInput(b.site);
    if (!site) throw new HttpError(400, st('사이트로 등록할 수 없는 주소입니다. 이름을 정확히 적으세요(예: admin.example.com · localhost:3000). IP 주소와 * 는 받지 않습니다.'));
    if (!isDevSite(site) && !b.confirm) throw new HttpError(409, st('운영 사이트로 보입니다: {site}. 확인이 필요합니다.', { site }));
    mcp().reg.grant(orgParam(c), `site:${site}`, b.money ? 'site_money' : 'site', '사용자');
    return c.json({ site });
  });
  app.delete('/api/mcp/browser/:org/sites', async (c) => { localOnly(c); const b = await body(c, z.object({ site: z.string().max(300) })); return c.json({ ok: mcp().reg.revoke(orgParam(c), `site:${b.site}`) }); });
  app.get('/api/mcp/browser/:org/site-log', (c) => c.json(mcp().reg.siteLog(orgParam(c))));
  // 승인 카드 스크린샷(휴대폰에서도 봄)
  app.get('/api/mcp/browser/:org/shots/:file', (c) => {
    const p = hub().shotPath(orgParam(c), c.req.param('file'));
    if (!p) throw new HttpError(404, st('없습니다'));
    return c.body(new Uint8Array(readFileSync(p)), 200, { 'content-type': 'image/png', 'cache-control': 'private, max-age=3600' });
  });
  app.put('/api/mcp/orgs/:org/:conn', async (c) => { localOnly(c); const b = await body(c, z.object({ enabled: z.boolean().optional(), po_enabled: z.boolean().optional() })); if (!store.getOrg(c.req.param('org'))) throw new HttpError(404, st('조직이 없습니다')); mcp().reg.setOrg(c.req.param('org'), c.req.param('conn'), b); return c.json({ ok: true }); });
  /* claude.ai 계정 연결: AI 계정마다 목록(다시 읽기) · 조직마다 연결별 켜기·총괄도 */
  const cai = () => { const x = mcp().reg.cai; if (!x || !d.accounts) throw new HttpError(409, st('claude.ai 계정 연결을 쓸 수 없습니다')); return x; };
  app.get('/api/mcp/claudeai', (c) => {
    const x = cai();
    const ac = d.accounts!;
    const orgs = store.listOrgs();
    const poDefault = store.getSettings().poAccount;
    const orgAccounts = Object.fromEntries(orgs.map((o) => {
      const teams = [...new Set(store.listTeams().filter((t) => (t.org_id ?? 'o-default') === o.id && (t.lifetime === 'standing' || !['done', 'failed', 'archived'].includes(t.state))).map((t) => ac.current(orch.rolesOf(t.id).find((r) => r.key === 'pm')?.account).id))];
      return [o.id, { lead: ac.current(o.po_account ?? poDefault).id, teams }];
    }));
    const views = ac.views(() => []).filter((a) => a.provider === 'claude');
    const out: ClaudeAiState = {
      accounts: views.map((a) => ({ ...x.cached(a.id), name: a.name, loggedIn: a.usage?.login ? a.usage.login.loggedIn : null })),
      orgs: Object.fromEntries(orgs.map((o) => [o.id, x.org(o.id)])),
      orgAccounts,
      localCli: !!localClaudeBin(),
    };
    return c.json(out);
  });
  app.post('/api/mcp/claudeai/:account/refresh', async (c) => { localOnly(c); return c.json(await cai().refresh(c.req.param('account'))); });
  app.put('/api/mcp/claudeai/orgs/:org/:key', async (c) => {
    localOnly(c);
    const b = await body(c, z.object({ enabled: z.boolean().optional(), po: z.boolean().optional() }));
    if (!store.getOrg(c.req.param('org'))) throw new HttpError(404, st('조직이 없습니다'));
    const key = c.req.param('key');
    if (!/^[a-z0-9_-]{1,60}$/.test(key)) throw new HttpError(400, st('잘못된 연결 이름입니다'));
    cai().setOrg(c.req.param('org'), key, b);
    return c.json({ ok: true });
  });
  app.delete('/api/mcp/grants', async (c) => { localOnly(c); const b = await body(c, z.object({ org_id: z.string(), grant_key: z.string() })); return c.json({ ok: mcp().reg.revoke(b.org_id, b.grant_key) }); });
  // 총괄 터미널 실행 「이 터미널 항상 허락」 되돌리기 · 운영 서버(SSH)에도 「항상」 허용(조직별 · 기본 끔)
  const termRun = () => { if (!d.termRun) throw new HttpError(409, st('터미널 기능이 없습니다')); return d.termRun; };
  app.delete('/api/termrun/grants', async (c) => { localOnly(c); const b = await body(c, z.object({ org_id: z.string(), key: z.string().max(1000), command: z.string().max(5000) })); return c.json({ ok: termRun().revoke(b.org_id, b.key, b.command) }); });
  app.put('/api/termrun/:org/prod-always', async (c) => { localOnly(c); const b = await body(c, z.object({ on: z.boolean() })); if (!store.getOrg(c.req.param('org'))) throw new HttpError(404, st('조직이 없습니다')); termRun().setProdAlways(c.req.param('org'), b.on); return c.json({ ok: true }); });
  // 승인 답은 휴대폰에서도(사람의 결정)
  const choiceZ = z.object({ choice: z.enum(['once', 'session', 'tool', 'conn', 'site', 'deny', 'deny_tool', 'allow', 'auto']) });
  /** 팀 카드는 팀 질문으로 답한다(기록·상태 정리) · 총괄 카드는 바로 */
  const answerApproval = (id: string, choice: z.infer<typeof choiceZ>['choice']): boolean => {
    // 총괄 터미널 실행(terminal_run) 허락 카드
    if (d.termRun?.has(id)) return d.termRun.answer(id, choice === 'site' || choice === 'allow' ? 'once' : choice === 'auto' ? 'tool' : choice);
    const m = mcp();
    const v = m.approvals.get(id);
    if (!v) return false;
    notifier.seen?.(v.team_id ? { view: `team:${v.team_id}` } : { view: 'po', org: v.org_id });
    const norm = choice === 'allow' ? 'once' : choice === 'auto' ? 'tool' : choice;
    if (v.team_id) orch.answer(v.team_id, choiceText(norm === 'site' && !v.site ? 'once' : norm, v.site));
    else m.approvals.answer(v.id, norm, '사용자');
    return true;
  };
  app.post('/api/mcp/approvals/:id', async (c) => {
    const b = await body(c, choiceZ);
    if (!answerApproval(c.req.param('id'), b.choice)) throw new HttpError(404, st('이미 답했거나 없는 승인입니다'));
    return c.json({ ok: true });
  });
  // 쌓인 허락 카드 묶어서 답하기(「N건 모두 허락」)
  app.post('/api/mcp/approvals', async (c) => {
    const b = await body(c, z.object({ ids: z.array(z.string().max(40)).min(1).max(100), choice: z.enum(['once', 'session', 'deny']) }));
    let n = 0;
    // 위험한 터미널 명령 카드는 묶음에서 빼고 하나씩 묻는다
    const termDanger = new Set((d.termRun?.list() ?? []).filter((a) => a.cls === 'danger').map((a) => a.id));
    for (const id of b.ids) if (!(termDanger.has(id) && b.choice !== 'deny') && answerApproval(id, b.choice)) n++;
    return c.json({ ok: true, answered: n });
  });

  /* ---------- 조직(워크스페이스) ---------- */
  const orgZ = z.object({
    name: z.string().min(1).max(40), color: z.string().regex(/^#[0-9a-fA-F]{6}$/), icon: z.string().max(4).nullable(), weight: z.number().int().min(10).max(500),
    urgent_first: z.boolean(), guarantee: z.boolean(), po_brief: z.string().max(20000), po_model: z.enum(['opus', 'sonnet', 'haiku']).nullable(), po_account: z.string().max(60).nullable(), user_mcp: z.boolean(), po_permits: z.boolean(),
    auto_approve: z.boolean().nullable(), default_budget_usd: z.number().min(0).max(10000).nullable(), sort: z.number().int(),
  }).partial();
  app.get('/api/orgs', (c) => c.json(store.listOrgs(!!c.req.query('all'))));
  // 「총괄이 권한 요청 판단」 최근 기록(누가·근거·명령)
  app.get('/api/orgs/:id/permits', (c) => c.json(permitLogs(store, c.req.param('id'))));
  // 슈퍼 권한: 켜기·기간은 맥과 원격(주인 계정)에서, 안전 하위 옵션은 맥에서만. 켜는 쪽은 사람 화면에서 온 요청만(human.ts). 끄기는 늘 바로
  app.get('/api/orgs/:id/super', (c) => { const id = c.req.param('id'); if (!store.getOrg(id)) throw new HttpError(404, st('조직이 없습니다')); return c.json(superPlan(store, id)); });
  app.put('/api/orgs/:id/super', async (c) => {
    const id = c.req.param('id');
    if (!store.getOrg(id)) throw new HttpError(404, st('조직이 없습니다'));
    const b = await body(c, z.object({ on: z.boolean(), duration: z.enum(['1h', 'today', '7d', 'forever']).optional(), safeSecrets: z.boolean().optional(), safeDestructive: z.boolean().optional(), autoProdTerminal: z.boolean().optional(), warnSoon: z.boolean().optional(), confirm: z.boolean().optional(), endpoint: z.string().max(2000).optional() }));
    const remote = c.get('access') === 'remote';
    const dev = deviceOf(c.req.header('user-agent'));
    const from = remote ? `원격 ${dev ?? '기기'} · ${c.get('login')}` : `맥${dev && dev !== 'Mac' ? ` · ${dev}` : ''}`;
    if (!b.on) { setSuper(store, id, { on: false, by: '사용자', from }); return c.json({ on: false }); }
    if (remote && [b.safeSecrets, b.safeDestructive, b.autoProdTerminal, b.warnSoon].some((x) => x !== undefined)) throw new HttpError(403, st('슈퍼 권한의 안전 옵션은 맥에서만 바꿀 수 있습니다'));
    if (remote && !b.confirm) throw new HttpError(409, st('원격에서는 한 번 더 확인이 필요합니다'));
    const why = await human(c);
    if (why) {
      logSuper(store, id, null, 'super_denied', `슈퍼 권한 켜기 거절: ${why} · ${from}`, 'deny', '엔진');
      throw new HttpError(403, st('슈퍼 권한은 사람이 Hivelane 화면에서 직접 켤 때만 켜집니다({why})', { why: whyText(why) }));
    }
    const was = superView(store, id);
    const { confirm: _c, endpoint, ...p } = b;
    const next = setSuper(store, id, { ...p, duration: b.duration ?? (remote ? '1h' : undefined), by: '사용자', from });
    // 켜지거나 기간이 바뀌면 맥과 다른 기기에 바로(미루지 않음)
    if (!was || was.until !== next.until) {
      const until = next.until ? st('{t} 까지', { t: new Date(next.until).toLocaleString(serverLang() === 'en' ? 'en-US' : 'ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) }) : st('끌 때까지 계속');
      void notifier.send({ title: `[${store.getOrg(id)!.name}] ${was ? st('슈퍼 권한 기간을 바꿨습니다') : st('슈퍼 권한을 켰습니다')}`, body: `${until} · ${remote ? st('원격({device})에서', { device: dev ?? '-' }) : st('맥에서')}\n${st('돈이 드는 일만 묻습니다. 직접 한 것이 아니면 눌러서 끄세요.')}`, level: 'warn', url: `/?org=${id}#super-${id}`, tag: `super-${id}`, now: true, ...(endpoint ? { except: endpoint } : {}) });
    }
    return c.json(superView(store, id));
  });
  // 운영 시간: 설정·팀 예외는 맥에서만, 「지금 켜기」(이번만·몇 시까지)는 휴대폰에서도
  const hoursOf = (id: string) => { if (!store.getOrg(id) || !d.hours) throw new HttpError(404, st('조직이 없습니다')); return d.hours; };
  app.put('/api/orgs/:id/hours', async (c) => {
    localOnly(c);
    const id = c.req.param('id');
    const h = hoursOf(id);
    const b = await body(c, z.object({ on: z.boolean(), start: z.string().regex(HHMM), end: z.string().regex(HHMM), days: z.array(z.number().int().min(0).max(6)).min(1).max(7), warnMin: z.number().int().min(0).max(240), graceMin: z.number().int().min(0).max(240), procs: z.enum(['notify', 'clean']) }).partial());
    const next = { ...h.cfg(id), ...b };
    if (next.start === next.end) throw new HttpError(400, st('시작과 끝 시각이 같습니다'));
    h.setCfg(id, { ...b, ...(b.days ? { days: [...new Set(b.days)].sort() } : {}) });
    return c.json(h.view(id));
  });
  // 나누기 정책(기본 끔): 맥에서만
  app.put('/api/orgs/:id/split', async (c) => {
    localOnly(c);
    const id = c.req.param('id');
    if (!store.getOrg(id)) throw new HttpError(404, st('조직이 없습니다'));
    return c.json(setSplitCfg(store, id, await body(c, z.object({ on: z.boolean(), maxWays: z.number().int().min(SPLIT_WAYS_MIN).max(SPLIT_WAYS_MAX) }).partial())));
  });
  app.post('/api/orgs/:id/hours/override', async (c) => {
    const id = c.req.param('id');
    const h = hoursOf(id);
    const b = await body(c, z.discriminatedUnion('mode', [z.object({ mode: z.literal('once') }), z.object({ mode: z.literal('until'), until: z.string().datetime() }), z.object({ mode: z.literal('off') })]));
    try { h.setOverride(id, b.mode === 'off' ? null : b); } catch (e) { throw new HttpError(400, e instanceof Error ? e.message : String(e)); }
    return c.json(h.view(id));
  });
  app.put('/api/teams/:id/hours', async (c) => {
    localOnly(c);
    const b = await body(c, z.object({ exempt: z.boolean() }));
    const tm = team(c.req.param('id'));
    hoursOf(tm.org_id ?? DEFAULT_ORG).setExempt(tm.id, b.exempt);
    return c.json({ ok: true });
  });
  app.post('/api/orgs', async (c) => { localOnly(c); const b = await body(c, orgZ.required({ name: true })); const o = store.insertOrg({ name: b.name, color: b.color, icon: b.icon ?? null }); return c.json(store.updateOrg(o.id, { ...b, name: undefined, color: undefined, icon: undefined })); });
  app.patch('/api/orgs/:id', async (c) => { localOnly(c); const b = await body(c, orgZ); const o = store.updateOrg(c.req.param('id'), b); if (!o) throw new HttpError(404, st('조직이 없습니다')); return c.json(o); });
  app.post('/api/orgs/:id/archive', async (c) => {
    localOnly(c);
    const id = c.req.param('id');
    if (id === DEFAULT_ORG) throw new HttpError(409, st('첫 조직은 보관할 수 없습니다'));
    const n = store.listTeams("state != 'archived'", id).length + store.listProjects(id).length;
    if (n) throw new HttpError(409, st('프로젝트·팀이 남아 있는 조직은 보관할 수 없습니다. 먼저 다른 조직으로 옮기세요.'));
    store.updateOrg(id, { archived: true });
    return c.json({ ok: true });
  });
  app.post('/api/projects/:id/org', async (c) => { localOnly(c); const b = await body(c, z.object({ org_id: z.string() })); if (!store.getOrg(b.org_id)) throw new HttpError(404, st('조직이 없습니다')); store.moveProjectToOrg(c.req.param('id'), b.org_id); return c.json({ ok: true }); });
  app.post('/api/teams/:id/org', async (c) => {
    localOnly(c);
    const b = await body(c, z.object({ org_id: z.string() }));
    const t = store.getTeam(c.req.param('id'));
    if (!t) throw new HttpError(404, st('팀이 없습니다'));
    if (t.project_id) throw new HttpError(409, st('프로젝트가 있는 팀은 프로젝트를 옮기면 함께 옮겨집니다'));
    if (!store.getOrg(b.org_id)) throw new HttpError(404, st('조직이 없습니다'));
    store.moveTeamToOrg(t.id, b.org_id);
    return c.json({ ok: true });
  });
  // 이관: 초안 보기 · 초안 저장 · 백업하고 나누기 · 합치기(되돌리기)
  const planZ = z.object({
    orgs: z.array(z.object({ key: z.string().min(1).max(20), name: z.string().min(1).max(40), color: z.string().regex(/^#[0-9a-fA-F]{6}$/), po_brief: z.string().max(20000).optional(), default: z.boolean().optional() })).min(1).max(12),
    projects: z.record(z.string(), z.string()), teams: z.record(z.string(), z.string()).optional(), proposals: z.record(z.string(), z.string()).optional(), knowledge: z.record(z.string(), z.string()).optional(),
  });
  app.get('/api/orgs/migration', (c) => c.json(migrationDraft(store)));
  app.put('/api/orgs/migration', async (c) => { localOnly(c); const b = await body(c, planZ); store.setKv('org_draft', b); return c.json(migrationDraft(store)); });
  app.post('/api/orgs/migrate', async (c) => {
    localOnly(c);
    const b = await body(c, planZ);
    if (store.getKv<unknown>('orgs_migrated', null)) throw new HttpError(409, st('이미 나눴습니다. 다시 나누려면 먼저 「조직 합치기」를 하세요.'));
    const busy = busyCount(store);
    if (busy || po.busy) throw new HttpError(409, st('일하는 팀·총괄이 있어 나누지 않았습니다({n}팀). 일이 끝난 뒤 다시 누르세요.', { n: busy }));
    const backup = await backupDb(store, d.cfg, 'pre-orgs');
    // 기본 조직(지금 총괄 대화가 남는 곳) 총괄의 진행 중인 일·미결 요약 → 원본 보관 → 다음 턴은 새 세션
    const keeper = po.agent(DEFAULT_ORG);
    const summary = (await keeper.handoffSummary()) ?? `(대화 요약을 받지 못해 DB 현황으로 대신함)\n\n${keeper.dbDigest()}`;
    const raw = store.chat(200, undefined, DEFAULT_ORG).map((m) => `- ${m.created_at} ${m.role}: ${m.body}`).join('\n');
    const file = saveHandoff(store, keeper.workDir(), DEFAULT_ORG, summary, raw);
    keeper.resetSession();
    let ids: Record<string, string>;
    try { ids = applyMigration(store, b as MigratePlan); } catch (e) { throw new HttpError(400, e instanceof OrgError ? e.message : String(e)); }
    store.addChat({ role: 'event', body: st('조직을 나눴습니다 · 백업 {backup} · 이전 대화 요약 {file}', { backup, file }), tone: 'info', org_id: DEFAULT_ORG });
    return c.json({ ok: true, orgs: ids, backup, summary: file });
  });
  app.post('/api/orgs/merge', async (c) => {
    localOnly(c);
    if (busyCount(store) || po.busy) throw new HttpError(409, st('일하는 팀·총괄이 있어 합치지 않았습니다. 일이 끝난 뒤 다시 누르세요.'));
    const backup = await backupDb(store, d.cfg, 'pre-merge');
    mergeAll(store);
    return c.json({ ok: true, backup });
  });

  /* ---------- 템플릿·설정 ---------- */
  app.put('/api/templates/:id', async (c) => {
    localOnly(c);
    const b = await body(c, z.object({ name: z.string().min(1).max(40), description: z.string().max(200).default(''), roles: z.array(roleZ).min(1).max(8) }));
    const roles = b.roles as TemplateRole[];
    if (!roles.some((r) => r.key === 'pm')) roles.unshift({ key: 'pm', name: 'PM', model: 'opus', mode: 'session', tools: 'pm' });
    const cur = store.getTemplate(c.req.param('id'));
    return c.json(store.upsertTemplate({ id: c.req.param('id'), name: b.name, description: b.description, roles, builtin: cur?.builtin ?? false }));
  });
  app.delete('/api/templates/:id', (c) => { localOnly(c); store.deleteTemplate(c.req.param('id')); return c.json({ ok: true }); });

  /* ---------- 역할 목록(역할 조립의 재료 · 맥에서만 바꿈) ---------- */
  app.put('/api/roles/:key', async (c) => {
    localOnly(c);
    const key = c.req.param('key');
    if (!/^[a-z][a-z0-9_-]{0,19}$/.test(key) || /\d$/.test(key)) throw new HttpError(400, st('역할 키는 소문자로 시작하는 20자 이하(숫자로 끝나지 않게)'));
    const b = await body(c, z.object({ name: z.string().min(1).max(20), description: z.string().max(200).default(''), tools: z.enum(['pm', 'write', 'verify', 'read']), model: z.enum(['opus', 'sonnet', 'haiku']), mode: z.enum(['session', 'subagent']), prompt: z.string().max(4000).default(''), verify: z.boolean().default(false) }));
    if (key === 'pm' && b.tools !== 'pm') throw new HttpError(400, st('PM 역할의 권한은 바꿀 수 없습니다'));
    if (key !== 'pm' && b.tools === 'pm') throw new HttpError(400, st('지휘(pm) 권한은 PM 역할만 씁니다'));
    const cur = getRole(store, key);
    return c.json(upsertRole(store, { key, ...b, builtin: cur?.key === key ? cur.builtin : false }));
  });
  app.delete('/api/roles/:key', (c) => {
    localOnly(c);
    if (!deleteRole(store, c.req.param('key'))) throw new HttpError(400, st('기본 역할은 지울 수 없습니다(편집만)'));
    return c.json({ ok: true });
  });

  const settingsZ = z.object({
    engine: z.object({
      cap: z.number().int().min(1).max(20), slotsGreen: z.number().int().min(0).max(10), slotsYellow: z.number().int().min(0).max(10),
      cpuY: z.number().min(10).max(100), cpuR: z.number().min(10).max(100), memY: z.number().min(10).max(100), memR: z.number().min(10).max(100), memHard: z.number().min(10).max(100),
      sustainSec: z.number().int().min(5).max(600), resumeSec: z.number().int().min(10).max(3600), hardPauseSec: z.number().int().min(10).max(3600), pauseEverySec: z.number().int().min(5).max(3600),
      stallMin: z.number().int().min(1).max(600), beatSec: z.number().int().min(10).max(3600),
    }).partial(),
    autoApprove: z.boolean(), showCost: z.boolean(), defaultBudgetUsd: z.number().positive().max(10000).nullable(), poModel: z.enum(['opus', 'sonnet', 'haiku']), contextLimitTokens: z.number().int().min(20000).max(1_000_000),
    remindUnreadMin: z.number().int().min(0).max(1440), leadWorkTeamNotify: z.boolean(), leadNotifyFallbackMin: z.number().int().min(1).max(1440), phoneHold: z.boolean(), phoneAwayMin: z.number().int().min(1).max(60), phoneWaitMin: z.number().int().min(1).max(60), autoCleanDays: z.number().int().min(0).max(365), maxTeamMembers: z.number().int().min(1).max(MEMBER_LIMIT_MAX).optional(), ownerLogin: z.string().max(200).nullable(), slackWebhook: z.string().url().nullable().or(z.literal('').transform(() => null)),
    embedding: z.object({ provider: z.enum(['off', 'ollama', 'voyage']), model: z.string().max(100), url: z.string().max(200) }).partial(),
    defaultAccount: z.string().max(40), poAccount: z.string().max(40).nullable(), lang: z.enum(['ko', 'en']),
    accountSwitch: z.object({ mode: z.enum(['off', 'ask', 'auto']), thresholdPct: z.number().int().min(10).max(100), order: z.array(z.string().max(40)).max(20) }).partial(),
  }).partial();
  /** 원격(주인)에서도 바꿀 수 있는 설정: AI 계정 고르기·사용량 기준 전환뿐. 다른 항목이 하나라도 섞이면 통째로 거절 */
  const REMOTE_SETTINGS = new Set(['defaultAccount', 'poAccount', 'accountSwitch']);
  app.put('/api/settings', async (c) => {
    const raw: unknown = await c.req.json().catch(() => ({}));
    if (!raw || typeof raw !== 'object' || Object.keys(raw).some((k) => !REMOTE_SETTINGS.has(k))) localOnly(c);
    const b = await body(c, settingsZ);
    const before = store.getSettings().embedding;
    const saved = store.saveSettings(b as Parameters<Store['saveSettings']>[0]);
    if (before.provider !== saved.embedding.provider || before.url !== saved.embedding.url) void d.ollama?.ensure(); // Ollama 를 고르면 켜고, 끄면 우리가 띄운 것만 끈다
    return c.json(saved);
  });
  /* ---------- 벡터 검색용 Ollama(설치·켜기·모델 받기) ---------- */
  const ol = () => { if (!d.ollama) throw new HttpError(404, st('Ollama 관리를 쓸 수 없습니다')); return d.ollama; };
  const olDo = (f: () => unknown) => { try { f(); } catch (e) { throw new HttpError(409, e instanceof Error ? e.message : String(e)); } };
  app.get('/api/ollama', async (c) => c.json(await ol().status()));
  app.post('/api/ollama/install', async (c) => { localOnly(c); olDo(() => ol().install()); return c.json(await ol().status()); });
  app.post('/api/ollama/start', async (c) => { localOnly(c); try { await ol().start(); } catch (e) { throw new HttpError(409, e instanceof Error ? e.message : String(e)); } return c.json(await ol().status()); });
  app.post('/api/ollama/stop', async (c) => { localOnly(c); ol().stop(); return c.json(await ol().status()); });
  app.post('/api/ollama/pull', async (c) => { localOnly(c); const b = await body(c, z.object({ model: z.string().min(1).max(100) })); olDo(() => ol().pull(b.model)); return c.json(await ol().status()); });
  app.get('/api/remote', async (c) => c.json({ ownerLogin: store.getSettings().ownerLogin, lastRemote: store.getKv('last_remote_login', null), remotePort: d.cfg.remotePort, tailscale: await tailscaleState(d.cfg.remotePort, !!c.req.query('fresh')).catch(() => null) }));
  app.post('/api/search/reindex', async (c) => { localOnly(c); try { return c.json(await search.startReindex()); } catch (e) { throw new HttpError(409, e instanceof Error ? e.message : String(e)); } });
  app.get('/api/search/status', async (c) => c.json(await search.status()));
  app.get('/api/storage', async (c) => c.json(await storageReport(cfg, store, !!c.req.query('fresh'))));
  app.post('/api/storage/compact', (c) => { localOnly(c); return c.json(compactDb(store)); });
  app.get('/api/search', async (c) => c.json(await search.search(c.req.query('q') ?? '', { projectId: c.req.query('project') || null })));

  /* ---------- 푸시 ---------- */
  app.post('/api/push/subscribe', async (c) => {
    const b = await body(c, z.object({ endpoint: z.string().url(), keys: z.object({ p256dh: z.string(), auth: z.string() }), device: z.string().max(100).default('') }));
    store.addPushSub(b.endpoint, b.keys, b.device);
    httpLog.info(`푸시 구독 저장 · ${b.device} · ${(() => { try { return new URL(b.endpoint).host; } catch { return '?'; } })()}`);
    return c.json({ ok: true });
  });
  app.post('/api/push/test', async (c) => {
    const b = await body(c, z.object({ endpoint: z.string().url().optional() }));
    if (b.endpoint && notifier.sendTo) return c.json(await notifier.sendTo(b.endpoint, { title: st('기기 점검'), body: st('이 알림이 보이면 이 기기 푸시가 정상입니다.'), level: 'info', tag: 'push-check' }));
    await notifier.send({ title: st('알림 시험'), body: st('이 알림이 보이면 설정이 끝났습니다.'), level: 'info', now: true });
    return c.json({ ok: true });
  });
  app.post('/api/push/report', async (c) => {
    const b = await body(c, z.object({ ua: z.string().max(300), steps: z.array(z.string().max(400)).max(20) }));
    pushLog.info(`기기 점검 결과 · ${b.ua}\n  ${b.steps.join('\n  ')}`);
    return c.json({ ok: true });
  });
  app.post('/api/push/check', async (c) => {
    const b = await body(c, z.object({ endpoint: z.string().url() }));
    return c.json({ known: store.pushSubs().some((s) => s.endpoint === b.endpoint) });
  });

  // 화면 진단: 기기에서 화면이 가로로 넘치면 무엇이 넘치는지 서버 기록(logs/server.log)에 남긴다(넘칠 때만 온다)
  app.post('/api/client/layout', async (c) => {
    const b = await body(c, z.object({ ua: z.string().max(400), standalone: z.boolean(), build: z.string().max(200).nullable(), vw: z.number(), dpr: z.number(), fontPx: z.number(), doc: z.number(), main: z.number().nullable(), chat: z.number().nullable(), over: z.array(z.string().max(300)).max(15) }));
    log.info(`화면 진단 · ${b.standalone ? '설치 앱' : '브라우저'} · ${b.ua}\n  빌드 ${b.build} · 화면 ${b.vw}px · dpr ${b.dpr} · 기본 글자 ${b.fontPx}px · 문서 ${b.doc} · 본문 ${b.main} · 대화창 ${b.chat}${b.over.length ? `\n  넘침:\n  ${b.over.join('\n  ')}` : ''}`);
    return c.json({ ok: true });
  });
  // 화면과 재시작 감시자가 「새 서버가 떴나」를 본다. boot = 이 프로세스, kept = 되돌린 판이면 그 이름, ready = 팀이 이어서 일하기 시작함
  app.get('/api/health', (c) => c.json({ ok: true, version: VERSION, build: webBuild(cfg.webDist), boot: BOOT, sha: d.restart?.running.sha ?? null, kept: d.restart?.keptId ?? null, ready: !restartGate.booting, ...(d.trial ? { trial: true } : {}) }));

  /* ---------- 서버 재시작(맥·원격 주인 · 사람 화면에서만 — 공통 관문) ---------- */
  const rst = () => { if (!d.restart) throw new HttpError(404, 'no restart manager'); return d.restart; };
  const restartBy = (c: Context<Env>): RestartBy => ({ from: c.get('access') === 'remote' ? 'remote' : 'mac', device: deviceOf(c.req.header('user-agent')), login: c.get('access') === 'remote' ? c.get('login') : null });
  app.get('/api/restart', (c) => c.json(rst().view()));
  app.post('/api/restart/check', (c) => { void rst().runCheck(); return c.json(rst().view()); });
  app.post('/api/restart', async (c) => {
    const b = await body(c, z.object({ mode: z.enum(['idle', 'now']), hold: z.boolean().optional(), confirm: z.boolean().optional() }));
    if (b.mode === 'now') {
      if (!b.confirm) throw new HttpError(400, st('끊길 일을 확인한 뒤 다시 눌러 주세요'));
      rst().now(restartBy(c));
    } else rst().reserve(restartBy(c), { hold: b.hold });
    return c.json(rst().view());
  });
  app.post('/api/restart/hold', async (c) => { const b = await body(c, z.object({ on: z.boolean() })); rst().setHold(b.on); return c.json(rst().view()); });
  app.delete('/api/restart', (c) => { rst().cancel(restartBy(c)); return c.json(rst().view()); });
  /* ---------- 새 버전 ---------- */
  // 이미지 생성(Codex) 설정·사용량
  const img = () => { if (!d.imageGen) throw new HttpError(404, 'no image generator'); return d.imageGen; };
  app.get('/api/image-gen', (c) => c.json(img().view()));
  app.put('/api/image-gen', async (c) => {
    localOnly(c);
    const b = await body(c, z.object({
      enabled: z.boolean().optional(), codexPath: z.string().max(500).nullable().optional(), dailyLimit: z.number().int().min(0).max(500).optional(),
      perCallMax: z.number().int().min(1).max(8).optional(), timeoutSec: z.number().int().min(30).max(1800).optional(),
      scope: z.enum(['all', 'selected']).optional(), projectIds: z.array(z.string().max(60)).max(200).optional(), teamIds: z.array(z.string().max(60)).max(200).optional(),
    }));
    const cfgNow = img().setConfig(b);
    // 켰는데 쓸 codex 가 없으면(이 맥에 설치된 것도 없음) 공식 배포처에서 받는다 — 진행은 상태(binaries)로
    if (cfgNow.enabled && !img().codexPath()) void bins()?.ensure('codex').catch(() => undefined);
    return c.json(img().view());
  });

  // AI 실행 파일 상태·다시 받기(받기 실패 뒤 「다시 시도」)
  app.get('/api/binaries', (c) => c.json(bins()?.status() ?? null));
  app.post('/api/binaries/:name/download', (c) => {
    const name = c.req.param('name');
    if (name !== 'claude' && name !== 'codex') throw new HttpError(400, 'unknown binary');
    const b = bins();
    if (!b) throw new HttpError(404, 'no binaries');
    void b.ensure(name).catch(() => undefined);
    return c.json(b.status());
  });

  // 비용 재계산(cost_recalc) 내역·되돌리기 — 원래 값은 cost_recalc 표에 남아 있다
  app.get('/api/costs/recalc', (c) => c.json({ done: store.getKv<string | null>('cost_recalc:v1', null), rows: store.db.prepare('SELECT kind, ref, old, new, note, at FROM cost_recalc ORDER BY id').all() }));
  app.post('/api/costs/recalc/revert', (c) => {
    localOnly(c);
    const n = revertCostRecalc(store);
    return c.json({ ok: true, reverted: n, message: st('비용 재계산을 되돌렸습니다({n}건)', { n }) });
  });

  app.get('/api/update', (c) => { if (!d.updates) throw new HttpError(404, 'no update checker'); return c.json(d.updates.view()); });
  app.post('/api/update/check', async (c) => { if (!d.updates) throw new HttpError(404, 'no update checker'); return c.json(await d.updates.check()); });
  // brew 로 깐 경우 앱에서 바로 업데이트(원격은 주인 계정만 들어온다)
  app.post('/api/update/install', (c) => {
    if (!d.updates) throw new HttpError(404, 'no update checker');
    try { return c.json(d.updates.upgrade()); } catch (e) { throw new HttpError(400, e instanceof Error ? e.message : String(e)); }
  });

  /* ---------- 터미널(원격도 주인 계정이면 입력 허용 — 사람이 직접 고른 정책) ---------- */
  const term = () => { if (!d.terminals) throw new HttpError(404, st('터미널을 쓸 수 없는 서버입니다')); return d.terminals; };
  app.get('/api/terminals', (c) => c.json(term().view()));
  app.post('/api/terminal-groups', async (c) => { const b = await body(c, z.object({ name: z.string().min(1).max(60), cwd: z.string().max(1000).nullable().optional() })); return c.json(term().createGroup(b)); });
  const presetZ = z.object({ id: z.string().max(50).optional(), name: z.string().max(60), kind: z.enum(['local', 'ssh', 'tunnel']).optional(), cwd: z.string().max(1000).optional(), command: z.string().max(2000).optional(), target: z.string().max(300).optional(), identity: z.string().max(500).optional(), forward: z.string().max(200).optional() });
  app.get('/api/terminals/ssh-config', (c) => c.json(readSshConfig()));
  app.post('/api/terminals/quick', async (c) => { const b = await body(c, z.object({ target: z.string().min(1).max(300), identity: z.string().max(500).optional(), cols: z.number().int().optional(), rows: z.number().int().optional() })); return c.json(await term().quickConnect(b)); });
  /* SSH 키(PEM): ~/.ssh 에 그대로 두고 보기·가져오기·권한 고치기·에이전트에 넣기(지우기는 없음) */
  const keyUse = (path: string) => term().groups().flatMap((g) => (g.items ?? []).filter((it) => it.identity && expandKeyPath(it.identity) === path).map((it) => `${g.name} › ${it.name}`));
  const keyErr = (e: unknown) => new HttpError(400, e instanceof Error ? e.message : String(e));
  app.get('/api/ssh-keys', async (c) => c.json(await listKeys(keyUse)));
  app.post('/api/ssh-keys/import', async (c) => { const b = await body(c, z.object({ name: z.string().max(80), text: z.string().max(64 * 1024) })); try { return c.json({ path: importKey(b.name, b.text) }); } catch (e) { throw keyErr(e); } });
  app.post('/api/ssh-keys/:name/fix-perm', (c) => { try { fixKeyPerm(c.req.param('name')); } catch (e) { throw keyErr(e); } return c.json({ ok: true }); });
  app.post('/api/ssh-keys/:name/agent', async (c) => { try { return c.json(await addToAgent(c.req.param('name'))); } catch (e) { throw keyErr(e); } });
  app.put('/api/terminal-snippets', async (c) => { const b = await body(c, z.object({ items: z.array(z.object({ id: z.string().max(50).optional(), name: z.string().max(60).optional(), command: z.string().max(4000), groupId: z.string().max(40).nullable().optional(), run: z.boolean().optional(), runIn: z.enum(['panel', 'terminal']).optional() })).max(200) })); return c.json(term().saveSnippets(b.items)); });
  app.post('/api/terminals/:id/input', async (c) => { const b = await body(c, z.object({ data: z.string().max(10000), enter: z.boolean().optional() })); term().typeInto(c.req.param('id'), b.data, b.enter); return c.json({ ok: true }); });
  app.get('/api/terminals/:id/text', (c) => c.json({ text: term().readText(c.req.param('id'), Number(c.req.query('lines') ?? 500)) }));
  app.get('/api/terminals/:id/files', async (c) => c.json(await term().listRemote(c.req.param('id'), c.req.query('path') ?? '')));
  app.get('/api/terminals/:id/files/download', async (c) => {
    const path = c.req.query('path') ?? '';
    const buf = await term().readRemote(c.req.param('id'), path);
    const name = path.split('/').pop() || 'download';
    return new Response(new Uint8Array(buf), { headers: { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}` } });
  });
  app.post('/api/terminals/:id/files/upload', async (c) => {
    const b = await body(c, z.object({ dir: z.string().max(2000), name: z.string().min(1).max(255), base64: z.string().max(70 * 1024 * 1024) }));
    await term().writeRemote(c.req.param('id'), b.dir, b.name, Buffer.from(b.base64, 'base64'));
    return c.json({ ok: true });
  });
  app.put('/api/terminal-groups/:id', async (c) => { const b = await body(c, z.object({ name: z.string().min(1).max(60).optional(), cwd: z.string().max(1000).nullable().optional(), items: z.array(presetZ).max(20).optional() })); return c.json(term().updateGroup(c.req.param('id'), b)); });
  app.post('/api/terminal-groups/:id/run', async (c) => { const b = await body(c, z.object({ cols: z.number().int().optional(), rows: z.number().int().optional() })); return c.json(await term().runGroup(c.req.param('id'), b)); });
  app.post('/api/terminal-groups/:id/save-open', (c) => c.json(term().saveOpenAsItems(c.req.param('id'))));
  app.delete('/api/terminal-groups/:id', (c) => { term().deleteGroup(c.req.param('id')); return c.json({ ok: true }); });
  app.post('/api/terminal-groups/order', async (c) => { const b = await body(c, z.object({ ids: z.array(z.string().max(40)).max(200) })); term().reorderGroups(b.ids); return c.json({ ok: true }); });
  app.post('/api/terminals', async (c) => { const b = await body(c, z.object({ groupId: z.string().max(40), presetId: z.string().max(50).optional(), name: z.string().max(60).optional(), cols: z.number().int().optional(), rows: z.number().int().optional() })); return c.json(await term().create(b)); });
  app.put('/api/terminals/:id', async (c) => { const b = await body(c, z.object({ name: z.string().min(1).max(60) })); return c.json(term().rename(c.req.param('id'), b.name)); });
  app.delete('/api/terminals/:id', (c) => { term().close(c.req.param('id')); return c.json({ ok: true }); });

  /* ---------- 채팅 메시지 완전 삭제(휴대폰에서도 · 원격은 주인 계정만 — gate 가 확인) ---------- */
  const agentBusy = (agentId: string): boolean => {
    const a = store.getAgent(agentId);
    if (!a) return false;
    const org = (store.db.prepare('SELECT org_id FROM agents WHERE id = ?').get(agentId) as { org_id: string | null } | undefined)?.org_id ?? DEFAULT_ORG;
    return a.team_id ? orch.isRunning(a.team_id) : po.busyOf(org);
  };
  const purgeItemZ = z.object({ src: z.enum(['po', 'team']), id: z.number().int().positive() });
  app.post('/api/messages/purge', async (c) => {
    const b = await body(c, z.object({ items: z.array(purgeItemZ).max(500).default([]), from: purgeItemZ.optional() }));
    const items = [...b.items, ...(b.from ? expandFrom(store, b.from) : [])];
    if (!items.length) throw new HttpError(400, st('지울 메시지가 없습니다'));
    const by = c.get('access') === 'remote' ? (c.req.header('tailscale-user-login') ?? '원격') : '사용자';
    return c.json(purgeMessages(store, cfg, items, { by, busy: agentBusy }));
  });
  app.get('/api/messages/purge-log', (c) => c.json(store.getKv('purge:log', [])));

  /** 세션의 브라우저 연결: 어느 연결인지(session id)를 기억해 두고 그대로 넘긴다. 이미 읽어 둔 스크립트 결과는 바로 돌려준다 */
  const browserProxy = async (c: Context<Env>, m: NonNullable<AppDeps['mcp']>, linkId: string, reqBody: ArrayBuffer | undefined): Promise<Response> => {
    const link = m.reg.browserLink(linkId);
    if (!link || !m.browser) return c.text('not found', 404);
    const url = reqBody ? await m.browser.ensure(link.orgId).catch(() => null) : m.browser.status(link.orgId).url;
    if (!url) return c.text('not found', 404);
    if (reqBody && link.served.size) {
      const q = parseJson<{ id?: unknown; method?: string; params?: { name?: string; arguments?: unknown } } | null>(new TextDecoder().decode(reqBody), null);
      const k = q?.method === 'tools/call' && q.params?.name === 'browser_evaluate' ? argKey(q.params.arguments) : null;
      const text = k === null ? undefined : link.served.get(k);
      if (k !== null && text !== undefined) { link.served.delete(k); return c.json({ jsonrpc: '2.0', id: q!.id, result: { content: [{ type: 'text', text }] } }); }
    }
    const h = new Headers();
    for (const k of ['content-type', 'accept', 'mcp-session-id', 'mcp-protocol-version', 'last-event-id']) { const v = c.req.header(k); if (v) h.set(k, v); }
    const gone = c.req.raw.signal;
    const res = await fetch(url, { method: c.req.method, headers: h, body: reqBody, signal: gone }).catch(() => null);
    if (!res) return c.text('browser unavailable', 502);
    const asked = c.req.header('mcp-session-id');
    const given = res.headers.get('mcp-session-id');
    // 처음 인사(initialize)의 답에만 새 번호가 온다
    if (!asked && given) { link.sid = given; link.served.clear(); }
    if (asked && asked === link.sid) link.version = c.req.header('mcp-protocol-version') ?? link.version;
    if (asked && c.req.method === 'DELETE') link.streams.delete(asked);
    let stream = res.body;
    if (asked && c.req.method === 'GET' && res.ok && stream) {
      link.streams.add(asked);
      gone.addEventListener('abort', () => link.streams.delete(asked), { once: true });
      stream = stream.pipeThrough(new TransformStream({ flush: () => { link.streams.delete(asked); } }));
    }
    const out = new Headers();
    for (const k of ['content-type', 'mcp-session-id', 'cache-control']) { const v = res.headers.get(k); if (v) out.set(k, v); }
    return new Response(stream, { status: res.status, headers: out });
  };

  /* ---------- 외부 MCP 로컬 프록시 ---------- */
  // 세션 → Hivelane → MCP 서버. 요청마다 지금 토큰을 넣고(재로그인·갱신이 떠 있는 세션에도 바로 반영), 401 이면 한 번 갱신해 다시 보낸다.
  // 맥 로컬 포트에서만, 서버가 세션에 준 비밀 헤더가 있어야 쓴다(토큰은 세션에 넘기지 않는다).
  app.all('/mcp-proxy/:id', async (c) => {
    if (c.env?.incoming?.socket?.localPort === cfg.remotePort) return c.text('forbidden', 403);
    const m = d.mcp;
    if (!m || !m.reg.proxyOk(c.req.header('x-hivelane-proxy'))) return c.text('forbidden', 403);
    const stranger = cfg.testServer ? null : await (d.session ?? notSession)(c.env?.incoming);
    if (stranger) { httpLog.warn(`외부 연결 통로 거절 ${c.req.path} · ${stranger}`); return c.text('forbidden', 403); }
    const id = c.req.param('id');
    const method = c.req.method;
    const reqBody = method === 'GET' || method === 'HEAD' || method === 'DELETE' ? undefined : await c.req.arrayBuffer();
    if (id.startsWith('browser-')) return browserProxy(c, m, id.slice('browser-'.length), reqBody);
    const send = async () => {
      const up = await m.reg.upstream(id);
      if (!up) return null;
      const h = new Headers();
      for (const k of ['content-type', 'accept', 'mcp-session-id', 'mcp-protocol-version', 'last-event-id']) { const v = c.req.header(k); if (v) h.set(k, v); }
      if (up.auth) h.set('authorization', up.auth);
      return fetch(up.url, { method, headers: h, body: reqBody, signal: c.req.raw.signal });
    };
    let res = await send().catch(() => null);
    if (res && res.status === 401) {
      await res.body?.cancel().catch(() => {});
      res = (await m.reg.retryAuth(id)) ? await send().catch(() => null) : null;
    }
    if (!res) return c.json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: st('연결이 만료됐습니다. 설정 › 연결에서 다시 로그인하세요.') } }, 401);
    if (res.status === 401) m.reg.markExpired(id);
    const out = new Headers();
    for (const k of ['content-type', 'mcp-session-id', 'cache-control', 'www-authenticate']) { const v = res.headers.get(k); if (v) out.set(k, v); }
    return new Response(res.body, { status: res.status, headers: out });
  });

  /* ---------- 화면 ---------- */
  if (existsSync(cfg.webDist)) {
    // 이름에 내용 해시가 붙은 /assets 는 오래 캐시, 나머지(index.html·sw.js·manifest)는 매번 새로 확인한다.
    // 홈 화면 앱(PWA)이 예전 index.html 을 붙잡고 예전 화면을 계속 보여 주는 것을 막는다.
    app.use('/*', async (c, next) => {
      await next();
      if (c.req.path.startsWith('/api/')) return;
      c.res.headers.set('Cache-Control', c.req.path.startsWith('/assets/') && c.res.status === 200 ? 'public, max-age=31536000, immutable' : 'no-cache');
    });
    // index.html 에는 설정 언어를 심어 둔다 → 기기에 고른 화면 언어가 없으면 이 언어로 연다(web/src/i18n.ts)
    const index = join(cfg.webDist, 'index.html');
    const page = (c: Context) => c.html(withLang(readFileSync(index, 'utf8'), store.getSettings().lang ?? 'en'));
    app.get('/', page);
    app.get('/index.html', page);
    app.use('/*', serveStatic({ root: cfg.webDist, rewriteRequestPath: (p) => p }));
    app.get('*', page);
  } else {
    app.get('/', (c) => c.text(st('화면이 빌드되지 않았습니다. `npm run build` 후 다시 열거나, 개발 중이면 http://127.0.0.1:4311 을 여세요.')));
  }
  return app;
}
